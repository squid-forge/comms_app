use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

use futures_util::future::BoxFuture;
use iroh::dns::{BoxIter, DNS_TIMEOUT, DnsError, DnsResolver, Resolver, TxtRecordData};
use n0_error::{AnyError, e};

pub(super) fn resolver() -> DnsResolver {
    DnsResolver::custom(AndroidResolver(DnsResolver::new()))
}

#[derive(Debug)]
struct AndroidResolver(DnsResolver);

impl Resolver for AndroidResolver {
    fn lookup_ipv4(&self, host: String) -> BoxFuture<'static, Result<BoxIter<Ipv4Addr>, DnsError>> {
        lookup_host(host, |ip| match ip {
            IpAddr::V4(ip) => Some(ip),
            IpAddr::V6(_) => None,
        })
    }

    fn lookup_ipv6(&self, host: String) -> BoxFuture<'static, Result<BoxIter<Ipv6Addr>, DnsError>> {
        lookup_host(host, |ip| match ip {
            IpAddr::V6(ip) => Some(ip),
            IpAddr::V4(_) => None,
        })
    }

    fn lookup_txt(
        &self,
        host: String,
    ) -> BoxFuture<'static, Result<BoxIter<TxtRecordData>, DnsError>> {
        // Android's hostname resolver provides addresses. Iroh's TXT lookups
        // retain their existing resolver and HTTPS address discovery fallback.
        let resolver = self.0.clone();
        Box::pin(async move {
            let records = resolver.lookup_txt(host, DNS_TIMEOUT).await?;
            Ok(Box::new(records.collect::<Vec<_>>().into_iter()) as BoxIter<_>)
        })
    }

    fn clear_cache(&self) {
        self.0.clear_cache();
    }

    fn reset(&self) -> Box<dyn Resolver> {
        Box::new(Self(DnsResolver::new()))
    }
}

fn lookup_host<T: Send + 'static>(
    host: String,
    family: fn(IpAddr) -> Option<T>,
) -> BoxFuture<'static, Result<BoxIter<T>, DnsError>> {
    // Use Android's active network and Private DNS policy through getaddrinfo.
    // Raw DNS sockets can time out even with working system name resolution.
    Box::pin(async move {
        let addresses = tokio::net::lookup_host((host, 0))
            .await
            .map_err(|error| e!(DnsError::Resolve, AnyError::from_std(error)))?;
        Ok(Box::new(addresses.map(|address| address.ip()).filter_map(family)) as BoxIter<_>)
    })
}
