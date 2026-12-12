//! Iroh/QUIC capsule transport.
//!
//! The rest of the app deals in JSON envelopes. This module is the only place
//! that encodes endpoint addresses or opens peer QUIC streams.

use anyhow::{Context, Result};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use iroh::{Endpoint, EndpointAddr, SecretKey, TransportAddr, endpoint::presets};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::time::Duration;
use tokio::time;
use zeroize::Zeroizing;

use super::media_channel::{FramePriority, MEDIA_ALPN, MediaChannel};

pub(crate) const ALPN: &[u8] = b"comms-app/capsule/1";
pub(crate) const MAX_CAPSULE_JSON_BYTES: usize = 2 * 1024 * 1024;
// Some peer acknowledgements echo the decrypted payload (media batches are
// commonly around one MiB after JSON and base64 framing), so the response
// stream window must cover a maximum-size request plus envelope metadata.
const MAX_CAPSULE_RESPONSE_JSON_BYTES: usize = MAX_CAPSULE_JSON_BYTES + 64 * 1024;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const ONLINE_TIMEOUT: Duration = Duration::from_secs(5);
// File completion includes a receiver-side streaming integrity check. The
// caller applies its per-payload deadline, so this transport ceiling only
// prevents an orphaned request from living forever.
const RESPONSE_TIMEOUT: Duration = Duration::from_secs(150);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(180);

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CapsuleSettings {
    pub(crate) endpoint_id: String,
    pub(crate) endpoint_addr: String,
    pub(crate) relay_urls: Vec<String>,
    pub(crate) direct_addr_count: usize,
    pub(crate) relay_only: bool,
}

#[derive(Clone)]
pub(crate) struct CapsuleTransport {
    endpoint: Endpoint,
    relay_only: bool,
    secret_key: SecretKey,
    media: MediaChannel,
}

impl CapsuleTransport {
    #[cfg(test)]
    pub(crate) async fn bind_local_test() -> Result<Self> {
        let secret_key = SecretKey::generate();
        let endpoint = Endpoint::builder(presets::Minimal)
            .secret_key(secret_key.clone())
            .alpns(vec![ALPN.to_vec(), MEDIA_ALPN.to_vec()])
            .bind()
            .await?;
        Ok(Self {
            media: MediaChannel::new(endpoint.clone()),
            endpoint,
            relay_only: false,
            secret_key,
        })
    }

    pub(crate) async fn bind(relay_only: bool, secret_key: Option<SecretKey>) -> Result<Self> {
        let secret_key = secret_key.unwrap_or_else(SecretKey::generate);
        let mut builder = Endpoint::builder(presets::N0)
            .secret_key(secret_key.clone())
            .alpns(vec![ALPN.to_vec(), MEDIA_ALPN.to_vec()]);
        #[cfg(target_os = "android")]
        {
            builder = builder.dns_resolver(super::android_dns::resolver());
        }
        if relay_only {
            builder = builder.clear_ip_transports();
        }
        let endpoint = builder
            .bind()
            .await
            .context("failed to bind Iroh capsule endpoint")?;
        let _ = time::timeout(ONLINE_TIMEOUT, endpoint.online()).await;
        Ok(Self {
            media: MediaChannel::new(endpoint.clone()),
            endpoint,
            relay_only,
            secret_key,
        })
    }

    pub(crate) fn endpoint(&self) -> Endpoint {
        self.endpoint.clone()
    }

    /// The dedicated media channel sharing this endpoint.
    #[cfg(test)]
    pub(crate) fn media_channel(&self) -> &MediaChannel {
        &self.media
    }

    pub(crate) async fn close(&self) {
        self.media.close().await;
        self.endpoint.close().await;
    }

    pub(crate) fn settings(&self) -> CapsuleSettings {
        let addr = self.endpoint.addr();
        let relay_addr = relay_only_endpoint_addr(&addr);
        CapsuleSettings {
            endpoint_id: self.endpoint.id().to_string(),
            endpoint_addr: encode_endpoint_addr(&relay_addr).unwrap_or_default(),
            relay_urls: addr.relay_urls().map(ToString::to_string).collect(),
            direct_addr_count: addr.ip_addrs().count(),
            relay_only: self.relay_only,
        }
    }

    pub(crate) fn secret_key_base64(&self) -> Zeroizing<String> {
        Zeroizing::new(URL_SAFE_NO_PAD.encode(self.secret_key.to_bytes()))
    }

    pub(crate) async fn send_json(
        &self,
        encoded_endpoint_addr: &str,
        value: &Value,
    ) -> Result<Value> {
        time::timeout(
            REQUEST_TIMEOUT,
            self.send_json_inner(encoded_endpoint_addr, value),
        )
        .await
        .context("timed out sending capsule request")?
    }

    /// Send one media request over the dedicated media channel. Callers fall
    /// back to [`Self::send_json`] (the normal capsule path) on failure.
    pub(crate) async fn send_media_json(
        &self,
        encoded_endpoint_addr: &str,
        value: &Value,
        priority: FramePriority,
    ) -> Result<Value> {
        self.media
            .send_request(encoded_endpoint_addr, value, priority)
            .await
    }

    async fn send_json_inner(&self, encoded_endpoint_addr: &str, value: &Value) -> Result<Value> {
        let body = serde_json::to_vec(value).context("failed to serialize capsule request")?;
        if body.len() > MAX_CAPSULE_JSON_BYTES {
            anyhow::bail!("capsule request is too large");
        }
        let endpoint_addr = decode_endpoint_addr(encoded_endpoint_addr)?;
        let connection = time::timeout(CONNECT_TIMEOUT, self.endpoint.connect(endpoint_addr, ALPN))
            .await
            .context("timed out connecting to peer capsule endpoint")?
            .context("failed to connect to peer capsule endpoint")?;
        let (mut send, mut recv) = connection
            .open_bi()
            .await
            .context("failed to open capsule stream")?;
        send.write_all(&body)
            .await
            .context("failed to write capsule request")?;
        send.finish()
            .context("failed to finish capsule request stream")?;
        // Read the application acknowledgement directly. QUIC's `stopped()`
        // acknowledgement may be delayed even after the peer has read the
        // request, so awaiting it here stalls latency-sensitive media batches.
        // A parsed response is the stronger proof that the request was read.
        let response = time::timeout(
            RESPONSE_TIMEOUT,
            recv.read_to_end(MAX_CAPSULE_RESPONSE_JSON_BYTES),
        )
        .await
        .context("timed out waiting for capsule response")?
        .context("failed to read capsule response")?;
        serde_json::from_slice(&response).context("failed to parse capsule response")
    }
}

pub(crate) fn decode_secret_key(encoded: &str) -> Result<SecretKey> {
    let bytes = Zeroizing::new(
        URL_SAFE_NO_PAD
            .decode(encoded.trim().as_bytes())
            .context("capsule secret key is not valid base64url")?,
    );
    let bytes = Zeroizing::new(
        <[u8; 32]>::try_from(bytes.as_slice())
            .map_err(|_| anyhow::anyhow!("capsule secret key must be 32 bytes"))?,
    );
    Ok(SecretKey::from_bytes(&bytes))
}

fn relay_only_endpoint_addr(addr: &EndpointAddr) -> EndpointAddr {
    EndpointAddr::from_parts(
        addr.id,
        addr.relay_urls().cloned().map(TransportAddr::Relay),
    )
}

pub(crate) fn encode_endpoint_addr(addr: &EndpointAddr) -> Result<String> {
    let json = serde_json::to_vec(addr).context("failed to serialize endpoint address")?;
    Ok(URL_SAFE_NO_PAD.encode(json))
}

pub(crate) fn decode_endpoint_addr(encoded: &str) -> Result<EndpointAddr> {
    let bytes = URL_SAFE_NO_PAD
        .decode(encoded.trim().as_bytes())
        .context("capsule endpoint address is not valid base64url")?;
    serde_json::from_slice(&bytes).context("capsule endpoint address is not valid JSON")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn reads_the_application_response_without_a_delivery_ack_barrier() -> Result<()> {
        let server = Endpoint::builder(presets::Minimal)
            .alpns(vec![ALPN.to_vec()])
            .bind()
            .await
            .context("failed to bind test capsule server")?;
        let client_secret = SecretKey::generate();
        let client_endpoint = Endpoint::builder(presets::Minimal)
            .secret_key(client_secret.clone())
            .bind()
            .await
            .context("failed to bind test capsule client")?;
        let client = CapsuleTransport {
            media: MediaChannel::new(client_endpoint.clone()),
            endpoint: client_endpoint,
            relay_only: false,
            secret_key: client_secret,
        };
        let server_addr = encode_endpoint_addr(&server.addr())?;
        let responder = tokio::spawn(async move {
            let incoming = server
                .accept()
                .await
                .context("test capsule server stopped accepting")?;
            let connection = incoming.await.context("test capsule connection failed")?;
            let (mut send, mut recv) = connection
                .accept_bi()
                .await
                .context("test capsule stream was not opened")?;
            let request = recv
                .read_to_end(MAX_CAPSULE_JSON_BYTES)
                .await
                .context("test capsule request was not readable")?;
            let response = serde_json::to_vec(&json!({
                "accepted": true,
                "requestBytes": request.len(),
                // Echo enough payload to exceed the historical 64 KiB
                // response window that broke large media acknowledgements.
                "echo": "r".repeat(96 * 1024),
            }))?;
            send.write_all(&response).await?;
            send.finish()?;
            send.stopped().await?;
            server.close().await;
            Ok::<_, anyhow::Error>(())
        });

        // Recorder packet batches are commonly around one MiB after JSON and
        // base64 framing, so exercise QUIC flow control as well as ordering.
        let request = json!({ "media": "m".repeat(1024 * 1024) });
        let request_bytes = serde_json::to_vec(&request)?.len();
        let response = time::timeout(
            Duration::from_secs(5),
            client.send_json(&server_addr, &request),
        )
        .await
        .context("test capsule response timed out")??;
        assert_eq!(response["accepted"], json!(true));
        assert_eq!(response["requestBytes"], json!(request_bytes));
        assert_eq!(response["echo"].as_str().map(str::len), Some(96 * 1024));
        client.close().await;
        responder
            .await
            .context("test capsule responder panicked")??;
        Ok(())
    }
}
