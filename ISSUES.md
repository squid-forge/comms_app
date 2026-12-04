# Release status

Secure Comms `0.1.0-alpha` is an experimental build for test identities and
non-sensitive data. See the
[security and privacy guide](docs/SECURITY_REVIEW.md) for storage behavior,
pairing links, and file offers.

## Verified behavior

- Hosted CI passed the Rust backend suite on Windows, Ubuntu, and macOS, along
  with repository and browser checks. The draft tag passed desktop packaging for
  Windows x64, Linux x64, and macOS on Apple silicon and Intel.
- Local Windows and Ubuntu VM tests covered file saving, encrypted checkpoint
  recovery, and legacy profile upgrades.
- An Android emulator recovered a saved checkpoint after a QA APK upgrade and
  retained folder access after restart. Cancelling a relay file save left the
  offer pending. A retry saved a file that matched the sender's checksum.
- Local tests covered relay pairing, mixed-version chat, and interrupted
  transfer recovery.

## Open release requirements

- Commission an independent review of the encryption protocol and local state
  handling.
- Verify native macOS profiles and upgrades with publisher-signed builds.
- Run production-signed Android installation and upgrade tests on physical ARM64
  hardware. Confirm relay and mixed-version behavior across devices.
- Complete Windows and macOS publisher signing and review native dependency
  notices alongside the source and web notices in the archives.
- The 1 GB per-instance ceiling applies to app memory while sending, receiving,
  caching, and loading user data. Chromium and other standalone framework
  processes are measured separately. Verify the ceiling across platforms under
  the [release workload](docs/RELEASE.md#measure-windows-startup-memory).
- Recheck hosted verification for the exact source being published and approve
  repository visibility and the binary release separately.

The [release procedure](docs/RELEASE.md) explains how to build desktop packages
and verify their source revision and checksums. Report security issues privately
using the [security policy](SECURITY.md).
