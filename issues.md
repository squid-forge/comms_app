# Engineering issues

Last comprehensive review: 2026-08-25.

Only active risks and unmet exit conditions belong here. Resolved findings
remain in version control.

## Active issues

- **OPEN-001 · Critical · External — Release evidence.** A least-privilege,
  immutable-action workflow now verifies Linux plus the native Rust desktop
  backend on Linux, Windows, and macOS, but no protected run, signed package,
  repeatable tag run, Android package, or retained release artifact exists.
  Exit: protect required checks on the exact revision and retain signed
  packages, manifests, checksums, audit output, and platform evidence.
- **OPEN-003 · Critical · In progress — Large-file recovery.** A partial file
  resumes only after the exact browser source is reselected; upload is
  JSON/base64 and lacks native range streaming and the documented 10 GiB fault
  matrix. Exit: pass restart, outage, low-disk, corruption, pause, and
  cancellation tests with bounded native binary streaming.
- **OPEN-004 · High · Open — Protocol lifecycle.** Contact imports consume and
  replace the local invitation and local browser credentials rotate without
  extending their absolute lifetime. The peer protocol still lacks independently
  reviewed forward secrecy, ongoing peer encryption-key rotation, a durable
  clear epoch, rollback resistance, and provable erasure. Exit: review a
  versioned protocol and migration, add adversarial recovery tests, and obtain
  independent assessment.
- **OPEN-005 · High · External — Packaged platforms.** Desktop now uses a native
  Rust process plus the default browser and has a three-OS compile matrix.
  Signed desktop distributions, two-peer packaged fault tests, and physical
  Android lifecycle evidence remain unavailable. Exit: exercise signed Linux,
  macOS, Windows, and Android distributions through upgrade, permission,
  credential-store, keystore, backup, low-disk, restart, and recovery matrices.
- **OPEN-006 · Medium · In progress — Maintainability and dependencies.** Four
  large modules remain allowlisted after splitting domain state, web handlers,
  settings components, and global styles into focused owners. Receive-cache
  cryptography/manifests are now separate and the file-transfer ceiling fell
  from 1,750 to 1,200 lines; runtime security tests are also separately owned.
  Rust fuzz/coverage, TypeScript 7 support, and 18 warning-class GTK/glib
  transitive advisories in the Android Tauri dependency graph remain unresolved.
  Exit: complete the four dated split plans without raising ceilings, add Rust
  coverage/fuzz gates, and resolve or formally accept supported dependency
  constraints.
- **OPEN-007 · High · In progress — Accessibility and runtime faults.** Chromium
  covers layout, focus, themes, sizing, reduced motion, overflow, touch targets,
  and mobile drawer layering/expansion. Default browsers on each desktop OS, the
  Android WebView, screen readers, real zoom/devices, and cross-process recovery
  are not covered. Exit: pass representative assistive-technology,
  browser/WebView zoom and device, decoder, restart, loss/reorder, negotiation,
  storage, and cancellation tests.
- **OPEN-008 · Medium · In progress — API response contracts.** Some successful
  local API responses are built as untyped JSON values. Health, forget,
  messages, invitation rotation, and local file removal now use typed response
  owners; 14 dynamic peer/action response paths remain. Exit: type and
  contract-check every response or generate the runtime boundary from the
  authoritative contract.
- **OPEN-011 · Medium · External — PowerShell recovery.** Transactional setup
  and recovery are tested on Unix, not hosted PowerShell. Exit: pass setup,
  repeat, offline, stale, interruption, and recovery cases in a protected
  Windows job.
- **OPEN-013 · High · External — Android key lifecycle.** Android initializes
  the credential-store JNI context before Rust startup, but Keystore persistence
  and unsupported-lock fallback remain unverified. Exit: test reads and writes
  across activity/process recreation plus filesystem-lock fallback on a device
  or emulator.
- **OPEN-014 · Medium · In progress — Media latency.** Desktop screen, camera,
  and audio capture now consistently use the default browser. Current Linux-host
  screen sharing works in manual use, but the media path still uses recorder
  segments and no physical two-device latency matrix has run. Exit: implement or
  validate bounded-latency transport for every mode under impairment.
- **OPEN-015 · High · Open — Android screen capture.** Android uses
  standards-based capture only when its WebView supports it; no native
  MediaProjection bridge exists. Exit: implement a consent-bound
  foreground-service lifecycle with revocation, bounded frames, and device
  tests.

## Product limitations

- **Release:** unreviewed alpha; not suitable for production, emergency, or
  safety-critical use.
- **Relationships:** multiple verified contacts can remain connected for chat,
  but one selected contact owns files and media. Switching conversations
  interrupts active presentation and transfer work.
- **Cryptography:** local browser credentials rotate, but there is no reviewed
  forward secrecy, peer encryption-key rotation, rollback protection, or full
  protocol lifecycle. Later key or endpoint compromise may expose retained
  history.
- **Pairing:** one global first-run name is carried in each shareable
  invitation; a successful import consumes that invitation and creates a new
  one. Links remain sensitive until exchange completes and identities need
  separate verification.
- **Files:** partial uploads require exact source reselection and use base64
  JSON, slowing large-transfer recovery.
- **Clear/delete:** two-sided clear needs an online peer and cannot recall
  exported plaintext.
- **Media:** desktop capture uses the system browser's standard capture picker
  and codecs. Android lacks a native screen-capture fallback. Physical browser,
  codec, and packaged-device behavior remains unverified.
- **Accessibility:** automated Chromium checks are not a conformance audit;
  screen readers, packaged zoom, and physical touch need testing.
- **Endpoint security:** compromised endpoints, OS-level capture, relay traffic
  analysis, and exported plaintext are outside the protection boundary.
- **Android keys:** hardware backing, StrongBox, and per-use authentication are
  not required or device-proven.
- **Local metadata:** content-free appearance, privacy, sidebar, and bounded
  scroll preferences persist in origin-local storage.
- **Legacy state:** plaintext migration is disabled unless the exact file digest
  is explicitly authorized.

## Verification gaps

- **GAP-004 · External:** Android controller ownership, Keystore recreation,
  commit interruption, and unsupported-lock device tests.
- **GAP-005 · Open:** deterministic two-process loss/reorder, negotiation,
  storage-fault, and restart harness.
- **GAP-006 · Partial:** desktop system browsers, the packaged Android WebView,
  media decoders, screen readers, real 200%/400% zoom, and physical touch.
- **GAP-007 · External:** successful required Windows and macOS jobs on the
  proposed revision.
- **GAP-008 · External:** independent cryptographic, security/privacy,
  accessibility, process, and applicable legal review.
- **GAP-010 · Partial:** the desktop launcher removes the embedded Linux capture
  stack and delegates the permission picker to the default browser. Screen
  sharing works on the currently exercised Linux host; explicit X11, Wayland,
  macOS, and Windows coverage plus sustained bandwidth/latency remain external.
- **GAP-011 · Partial:** temporary profiles start as isolated browser peers with
  separate encrypted backend state. Multiple contacts and one-use link exchange
  work on the currently exercised Linux host; persistent profile confirmation
  after container restart remains.

## Review record

The 2026-08-25 review replaced the desktop Tauri/WebView launch path with a
shell-free Rust/default-browser launcher while retaining Tauri on Android. It
also added first-run global identity setup, one-use link sharing, expandable
settings with seven explicit palettes and a size slider, and durable rolling
browser-session credentials. Domain state, web routes, settings UI, and global
styles were split into focused modules; obsolete desktop Tauri code and policy
files were removed. Policy and launcher tests now enforce the new platform
boundary.

Fresh npm and RustSec scans reported zero known vulnerabilities and 18 allowed
warning-class unmaintained/unsound transitive advisories tracked by OPEN-006.
The desktop launcher no longer compiles that shell, but target-specific Tauri
dependencies remain in the Android package lock.

The maintenance pass updated ESLint and typescript-eslint patch releases plus
ten compatible Rust transitive packages. TypeScript 7 remains deferred because
the current typescript-eslint and svelte-check peers require TypeScript 6. It
also made loopback cookies SameSite=Strict, added process isolation response
headers, changed UI assets from per-request disk rehashing to verified startup
snapshots, typed five common response paths, and refreshed the settings header
and collapsed appearance summary. Every active issue was re-reviewed; external
release, platform, device, protocol-review, and physical impairment exit
conditions remain open rather than being inferred from local tests.

Local gates passed 158 Rust tests, 174 frontend library tests, 62
workflow/component tests, and 7 Chromium tests, plus formatting, Clippy,
lint/dead-code, coverage, web build, schema/contract, policy, ShellCheck, shfmt,
launcher, shell, and Android project checks. Android compilation and
physical-device tests could not run because this environment has no JDK or
Android SDK/NDK.
