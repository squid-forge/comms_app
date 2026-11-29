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
  folder access persisted after restart. Saving a relay payload and testing on
  physical ARM64 hardware remain open.
- Relay pairing, mixed-version chat, and interrupted transfer recovery have
  local coverage. Verification across physical devices remains open.
- Memory under concurrent transfers, media playback, and saved-history use. The
  1 GB per-instance ceiling is a release criterion.
- Desktop signing and the Android signed APK upgrade path.
- Independent review of the encryption protocol and local state handling.
- Hosted verification and publication approval for the final source revision.

The [release procedure](docs/RELEASE.md) explains how to build desktop packages
and verify their source revision and checksums. Report security issues privately
using the [security policy](SECURITY.md).
