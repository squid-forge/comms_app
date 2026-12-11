# Release status

Secure Comms `0.2.5-alpha` is an experimental build for test identities and
non-sensitive data. See the
[security and privacy guide](docs/SECURITY_REVIEW.md) for storage behavior,
pairing links, and file offers.

## Changes since 0.2.0-alpha

Contact management now has explicit create and cancel actions for local labels.
The release queues presentation invitations, updates resizing and touch
controls, adds optional saved-session passphrases, and expands connection
diagnostics. The Contacts sidebar can create groups with a General channel. Peer
synchronization, invitations, and group messaging are still open.

## Comparison with 0.1.0-alpha

The
[0.1.0-alpha source tag](https://github.com/squid-forge/comms_app/tree/v0.1.0-alpha)
at `740a88e` is the baseline for this comparison.

| Area                | 0.1.0-alpha                          | 0.2.0-alpha                                                                                            |
| ------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| Live presentation   | App media carried over Iroh capsules | Dedicated Iroh media channel with capsule fallback and optional direct WebRTC with app-stream fallback |
| Conversation UI     | Conversation and presentation panes  | Full-screen conversation view and redesigned presentation controls                                     |
| Envelope encryption | Classical X25519 pairing             | Hybrid X25519 and ML-KEM-768 upgrade for compatible, verified pairings                                 |
| Contact setup       | Pairing links                        | Pairing links, QR exchange, and local contact labels                                                   |

## Prior release verification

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

- Exercise direct WebRTC, fallback, QR pairing, and mixed-version interop with
  `0.1.0-alpha` on real browsers and Android devices. Verify the hybrid upgrade
  across reconnects.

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
