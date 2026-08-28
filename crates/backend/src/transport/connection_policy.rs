use crate::transport::capsule;
use std::net::{IpAddr, SocketAddr};

#[derive(Debug, Clone)]
pub(crate) struct ConnectionPolicy {
    pub(crate) local_api_loopback_only: bool,
    pub(crate) capsule_relay_only: bool,
}

impl Default for ConnectionPolicy {
    fn default() -> Self {
        Self {
            local_api_loopback_only: true,
            capsule_relay_only: true,
        }
    }
}

impl ConnectionPolicy {
    pub(crate) fn local_api_bind_addr(&self, host: &str, port: u16) -> Result<SocketAddr, String> {
        let host = host.trim();
        let host = host
            .strip_prefix('[')
            .and_then(|value| value.strip_suffix(']'))
            .unwrap_or(host);
        let ip = host
            .parse::<IpAddr>()
            .map_err(|_| "local API host must be an explicit IP address".to_string())?;
        if self.local_api_loopback_only && !ip.is_loopback() {
            return Err("local API host must be a loopback address (127.0.0.1 or ::1)".to_string());
        }
        Ok(SocketAddr::new(ip, port))
    }

    pub(crate) fn allows_local_api_remote(&self, remote_addr: &SocketAddr) -> bool {
        !self.local_api_loopback_only || remote_addr.ip().is_loopback()
    }

    pub(crate) fn allows_capsule_remote(
        &self,
        configured_peer_addr: &str,
        remote_id: &iroh::EndpointId,
    ) -> bool {
        capsule::decode_endpoint_addr(configured_peer_addr)
            .map(|address| address.id == *remote_id)
            .unwrap_or(false)
    }

    pub(crate) fn validate_peer_capsule_addr(&self, encoded: &str) -> Result<(), String> {
        let endpoint = capsule::decode_endpoint_addr(encoded)
            .map_err(|error| format!("invalid peer capsule address: {error}"))?;
        if self.capsule_relay_only && endpoint.ip_addrs().next().is_some() {
            return Err(
                "peer capsule direct addresses are disabled by connection policy; use relay-only links"
                    .to_string(),
            );
        }
        if self.capsule_relay_only && endpoint.addrs.iter().any(iroh::TransportAddr::is_custom) {
            return Err(
                "peer capsule custom transports are disabled by connection policy; use relay-only links"
                    .to_string(),
            );
        }
        if self.capsule_relay_only && endpoint.relay_urls().next().is_none() {
            return Err("peer capsule relay address is required by connection policy".to_string());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::ConnectionPolicy;
    use crate::transport::capsule::encode_endpoint_addr;
    use iroh::{EndpointAddr, SecretKey, TransportAddr};
    use serde_json::json;

    #[test]
    fn local_api_bind_is_explicitly_loopback_only() {
        let policy = ConnectionPolicy::default();
        assert_eq!(
            policy
                .local_api_bind_addr("127.0.0.1", 9311)
                .expect("IPv4 loopback should bind")
                .to_string(),
            "127.0.0.1:9311"
        );
        assert_eq!(
            policy
                .local_api_bind_addr("[::1]", 9311)
                .expect("IPv6 loopback should bind")
                .to_string(),
            "[::1]:9311"
        );
        assert!(policy.local_api_bind_addr("0.0.0.0", 9311).is_err());
        assert!(policy.local_api_bind_addr("192.168.1.20", 9311).is_err());
        assert!(policy.local_api_bind_addr("localhost", 9311).is_err());
    }

    #[test]
    fn capsule_remote_must_match_the_configured_authenticated_endpoint() {
        let policy = ConnectionPolicy::default();
        let expected = SecretKey::generate().public();
        let other = SecretKey::generate().public();
        let encoded = encode_endpoint_addr(&EndpointAddr::new(expected))
            .expect("endpoint address should encode");

        assert!(policy.allows_capsule_remote(&encoded, &expected));
        assert!(!policy.allows_capsule_remote(&encoded, &other));
        assert!(!policy.allows_capsule_remote("", &expected));
    }

    #[test]
    fn relay_only_policy_rejects_unused_custom_transport_addresses() {
        let endpoint = EndpointAddr::from_parts(
            SecretKey::generate().public(),
            [TransportAddr::Relay(
                "https://relay.example.com".parse().unwrap(),
            )],
        );
        // CustomAddr is intentionally not exported by iroh, but it remains an
        // accepted EndpointAddr wire variant. Build an untrusted decoded value
        // exactly as an imported invitation would provide it.
        let mut endpoint_json = serde_json::to_value(endpoint).unwrap();
        endpoint_json["addrs"]
            .as_array_mut()
            .unwrap()
            .push(json!({ "Custom": { "id": 0x544f52_u64, "data": [1, 2, 3] } }));
        let endpoint: EndpointAddr = serde_json::from_value(endpoint_json).unwrap();
        let encoded = encode_endpoint_addr(&endpoint).unwrap();

        assert!(
            ConnectionPolicy::default()
                .validate_peer_capsule_addr(&encoded)
                .unwrap_err()
                .contains("custom transports are disabled")
        );
    }
}
