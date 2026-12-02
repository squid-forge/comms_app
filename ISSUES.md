# Release status

Secure Comms `0.1.0-alpha` is experimental, in active development, and intended
for test identities and non-sensitive data. See the
[security and privacy guide](docs/SECURITY_REVIEW.md) for what the app stores
and how to handle pairing links and file offers.

## Verification status

- Local Windows and Ubuntu VM packages passed native file saving, encrypted
  checkpoint recovery, and historical profile upgrades. Native macOS and
  production-signed upgrades remain open.
- The Android QA APK upgrade recovered a saved checkpoint in an emulator. Native
  folder access persisted after restart. Cancelling a relay file save left the
  offer pending, and a retry saved a file that matched the sender's checksum.
  Testing on physical ARM64 hardware remains open.
- Relay pairing, mixed-version chat, and interrupted transfer recovery have
  local coverage. Verification across physical devices remains open.
- The 1 GB per-instance ceiling applies to app memory while sending, receiving,
  caching, and loading user data. Chromium and other standalone framework
  processes are tracked separately. Cross-platform verification with this
  measurement remains open.
- Desktop signing and the Android signed APK upgrade path.
- Independent review of the encryption protocol and local state handling.
- Hosted verification and publication approval for the final source revision.

The [release procedure](docs/RELEASE.md) explains how to build desktop packages
and verify their source revision and checksums. Report security issues privately
using the [security policy](SECURITY.md).
