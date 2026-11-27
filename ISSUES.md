# Release status

Secure Comms is an unaudited alpha for test identities and non-sensitive data.
See the [security and privacy guide](docs/SECURITY_REVIEW.md) for what the app
stores and how to handle pairing links and file offers.

## What still needs verification

- Native file saving, encrypted checkpoint recovery, and updates on supported
  Windows, macOS, Linux, and Android configurations.
- Two-device pairing, relay connectivity, interrupted transfer recovery, and
  compatibility between versions.
- Memory under concurrent transfers, media playback, and saved-history use. The
  1 GB per-instance ceiling is a release criterion.
- Desktop signing and the Android signed APK upgrade path.
- Independent review of the encryption protocol and local state handling.

The [release procedure](docs/RELEASE.md) explains how to build desktop packages
and verify their source revision and checksums. Report security issues privately
using the [security policy](SECURITY.md).
