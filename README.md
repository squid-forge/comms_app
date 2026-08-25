# Comms App Alpha

Local-first, encrypted one-to-one messaging, file transfer, and experimental
screen/camera/audio presentation for desktop and Android.

> [!WARNING]
>
> This is unaudited alpha software. It has no forward secrecy and is not ready
> for production, emergency, or safety-critical communication.

Report vulnerabilities privately using [SECURITY.md](SECURITY.md); do not put
secrets, pairing links, profile data, or unredacted diagnostics in an issue.

## Start

Install a compatible Node.js release and Rust through `rustup`; native platform
libraries remain host-managed. The runner reports missing requirements and
performs project-local setup without silently changing system packages.

```sh
./run.sh                 # build Rust and open localhost in your default browser
./run.sh two             # two isolated localhost/browser peers
./run.sh android         # clean, install, reset, and launch on Android
./run.sh help            # prerequisites, overrides, and advanced commands
```

On Windows use the `./run.ps1` equivalents. Desktop launch builds the native
Rust backend, binds it to an ephemeral `127.0.0.1` port, and passes a generated
one-use bootstrap URL as one literal argument to the operating system's default
browser. Keep the launching terminal open; closing the process stops the local
service. Desktop no longer builds or opens a Tauri/WebView shell.

Screen, camera, and microphone capture on Windows, Linux, and macOS therefore
use the default browser's standard permission UI and `getDisplayMedia` /
`getUserMedia` support. The app asks only from a direct user action. Available
sources, system-audio support, and encoding still depend on the selected browser
and operating system. `./run.sh desktop-doctor` checks Rust, Node.js, the
browser launcher, and the desktop credential service; WebKitGTK, GStreamer, and
desktop-portal build dependencies are no longer required by the desktop
launcher.

Android continues to use the Tauri shell. It requires an authorized device plus
JDK 17, SDK, NDK, Build Tools, and `adb`. Screen sharing works only when the
Android WebView exposes standards-based display capture; a native
MediaProjection fallback remains open. Release signing secrets are read only
from the documented `COMMS_APP_ANDROID_*` environment variables; never place
them in source or command arguments. iOS is not supported.

Settings use compact expandable groups for identity, service/storage,
appearance, privacy/data, diagnostics, and product information. Appearance
offers system matching plus seven palettes—including Aurora and Sunrise—six
accent colors, standard/high contrast, and a 75%–200% size slider while
retaining minimum touch targets at larger sizes.

Useful maintenance commands:

```sh
./run.sh desktop-doctor
./run.sh android-doctor
./run.sh cache status
./run.sh cache clean      # removes rebuildable output, not app data/dependencies
./run.sh cache prune 30
./run.sh clear-runtime-cache   # removes this app's local profile/state
```

Cache cleanup is restricted to validated app-owned build/cache paths. Runtime
state is preserved unless `clear-runtime-cache` is explicitly requested. The
Unix runner uses `$XDG_STATE_HOME/comms-app/profiles` when `XDG_STATE_HOME` is
set; the Windows two-peer runner uses `%LOCALAPPDATA%\CommsApp\profiles`.
Platforms without those state locations fall back to this checkout's
`.cache/state`. The Podman launcher always mounts and selects a stable
persistent profile directory.

If startup reports `persistent state authentication failed`, the encrypted
profile no longer matches the credential-store key available at that exact path
(or the file is damaged). The app deliberately will not overwrite it. Restore
the matching profile and credential-store key if the data matters. If a clean
identity is acceptable, run `./run.sh clear-runtime-cache` knowingly; this
permanently removes this app's runner-managed state, messages, and staged files
before the next launch.

## Scope and architecture

```text
Svelte UI
   │ authenticated loopback HTTP/WebSocket
Rust backend: identity, sessions, persistence, crypto, history, quotas
   │ authenticated encrypted Iroh/QUIC envelopes
verified peer
```

On desktop, the standalone Rust process owns the local API and opens the Svelte
UI in the system browser. On Android, Tauri packages the UI, starts the same
backend in-process, and exposes a narrow allowlisted platform bridge. Both paths
exchange a one-use runtime-bound bootstrap grant for an HttpOnly session,
per-tab request proof, and one-use WebSocket tickets. The bearer cookie is
SameSite=Strict. Browser credentials rotate every six hours while preserving the
logical session and its fixed 30-day absolute lifetime.

The product retains multiple encrypted peer relationships and accepts inbound
chat from every verified contact. One selected conversation owns outbound
actions, files, and presentation at a time. It also supports messages/replies,
voice clips, notes, deletion controls, and resumable files. There are no hosted
accounts, telemetry, analytics, advertising, cloud profiles, or application
message server. iOS, groups, and multi-device synchronization are not supported.

## Security and privacy

- Persistent state is AES-256-GCM encrypted with a key protected by the native
  credential store. Writes are private and atomic; secret material is zeroized.
- Profile ownership fails closed. Android uses an app-private process fallback
  only when filesystem locking is explicitly unsupported.
- Bootstrap grants, request proofs, tickets, Host/Origin markers, CSP, route and
  body bounds, replay windows, quotas, and peer admission are enforced before
  expensive work.
- UI assets are integrity-checked and snapshotted at service startup. Requests
  use the verified in-memory copy rather than reopening mutable files.
- Desktop has no native IPC surface; the Rust launcher validates the exact
  loopback bootstrap shape and starts the OS browser without invoking a shell.
- Android Tauri remote IPC is limited to `127.0.0.1`, the main window, exact
  generated app permissions, and a runtime navigation guard.
- Transfers use strict identifiers, quotas, encrypted pairing-scoped staging,
  SHA-256 commitments, authenticated delivery, and user-authorized export.
- Metadata cleaning defaults on for JPEG, PNG, and WebP. Unsupported formats
  require confirmation. Filenames and metadata values are excluded from logs.
- UI diagnostics keep at most 200 sanitized entries and copy an allowlisted
  report. Native logs are capped at 8 MiB with at most 10 validated run folders.
- Android blocks screenshots/insecure displays, excludes private data from
  backup, uses scoped storage, guards clipboard access, and requests media
  permissions only when needed.

Pairing links contain sensitive invitation material. Exchange them privately and
compare the case-sensitive verification code over a separate trusted channel. A
successful contact import durably consumes the current local link and
immediately generates a different link for the next contact; retained
relationships keep their own encrypted key material.

The first run requires one global display name. That name is included in each
one-time contact link, so adding a contact no longer asks the receiving user to
invent a separate contact name. Use Share when the browser exposes the system
share sheet, or Copy as a fallback.

Legacy plaintext-state migration is disabled by default and requires explicit
authorization for the exact file digest. Never share a profile, key, pairing
link, bootstrap grant, session proof, or migration digest in diagnostics.

## Data behavior and limitations

- Complete staged files, pause state, and acknowledgements survive restart.
  Partial browser staging requires reselecting the exact committed source;
  upload remains JSON/base64 rather than a native binary stream.
- Two-sided clear requires an online peer and cannot recall exported plaintext.
- Presentation uses recorder segments and can have multi-second latency.
- Local browser credentials rotate, but there is no reviewed forward secrecy,
  ongoing peer encryption-key rotation, durable clear epoch, rollback
  resistance, or provable erasure.
- Endpoint/OS compromise, relay traffic analysis, and exported plaintext are
  outside the confidentiality boundary.
- Android hardware backing/StrongBox and user-authenticated key use are not
  required or device-proven.
- Theme, sizing, privacy, sidebar, and bounded scroll preferences are
  content-free metadata in origin-local Web storage.

All active defects, limitations, platform gaps, and observable exit criteria are
in [issues.md](issues.md).

## Development and verification

```text
crates/backend/src/       authoritative Rust core and local API
apps/client/src/          Svelte UI and browser/platform adapters
apps/client/src-tauri/    Android Tauri shell and platform bridge
schemas/                  HTTP and peer payload baselines
scripts/                  setup, policy, evidence, and recovery checks
```

The focused module boundaries and runtime ownership rules are documented in
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Source files over 800 lines are
blocked unless they have a named owner, a temporary ceiling, a concrete split
plan, and a review date.

```sh
./run.sh verify
./run.sh audit
cd apps/client && npm run test:browser
```

Verification includes formatting, lint/dead-code checks, Svelte diagnostics,
coverage, browser layout/accessibility, Rust Clippy/tests, contracts/schemas,
runtime egress, browser-launch and Android Tauri ACL policy, Android project
policy, source ceilings, dependency-use checks, and launcher recovery tests.
Required checks fail closed when tools or release inputs are absent; skipped
platform evidence is not a pass.

A release requires a reviewed exact revision, protected checks, reproducible
version/tag/package metadata, signed packages, dependency audit, package
manifests, and retained evidence. Signing secrets stay in protected runner
stores. Current release blockers are listed in `issues.md`.

## License

[GNU Affero General Public License v3.0 or later](LICENSE). Dependencies are
locked in `Cargo.lock` and `apps/client/package-lock.json`; frontend builds emit
`THIRD_PARTY_LICENSES.txt`.
