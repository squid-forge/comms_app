# Engineering issues

Last maintained review: 2026-09-01.

Only unresolved risks, product limitations, evidence gaps, and their observable
exit conditions live here. Resolved findings and historical verification output
remain in version control and CI artifacts.

## Active issues

- **OPEN-001 · Critical · External — Release evidence.** No protected exact-tag
  run, signed package, repeatable release, or retained artifact set exists.
  Exit: protect required checks and retain signed packages, checksums,
  manifests, audit output, and platform evidence for one reviewed revision.
- **OPEN-003 · Critical · In progress — Large-file recovery.** Partial upload
  resumes only after exact browser source reselection; transport is JSON/base64
  rather than native range streaming. Exit: bounded binary streaming plus the
  documented restart, outage, low-disk, corruption, pause, and cancel matrix.
- **OPEN-004 · High · Open — Protocol lifecycle.** Invitations and browser
  credentials rotate, but the peer protocol lacks independently reviewed forward
  secrecy, ongoing peer-key rotation, durable clear epochs, rollback resistance,
  and provable erasure. Exit: reviewed versioned design, migration, and
  adversarial recovery tests.
- **OPEN-005 · High · External — Packaged platforms.** Desktop compile coverage
  exists for three operating systems, but signed desktop packages and physical
  two-peer lifecycle/fault evidence do not. Exit: signed Linux/macOS/Windows and
  Android upgrade, permission, credential-store, low-disk, restart, and recovery
  runs.
- **OPEN-006 · Medium · In progress — Maintainability/dependencies.**
  Source-size exceptions are eliminated and every maintained source file passes
  the 800-line ceiling. The client runtime still uses a four-level shared-state
  inheritance chain; Rust fuzz/coverage, TypeScript 7 support, and 18
  warning-class GTK/glib transitive advisories remain. Exit: migrate new and
  touched workflows toward composed controllers without another inheritance
  layer, add Rust coverage/fuzz gates, and resolve or formally accept supported
  dependency constraints.
- **OPEN-007 · High · In progress — Accessibility/runtime faults.** Automated
  Chromium covers layout, focus, themes, sizing, reduced motion, overflow, touch
  targets, and common Android WebView widths (360/393/412 plus short landscape).
  Default desktop browsers, Android WebView hardware, screen readers, real
  zoom/devices, cross-process restart, decoder failure, loss, and reorder
  remain. Exit: representative assistive-technology, device, and impairment
  evidence.
- **OPEN-011 · Medium · External — PowerShell recovery.** Transactional setup
  and recovery are tested on Unix, not hosted PowerShell. Exit: protected
  Windows setup/repeat/offline/stale/interruption/recovery runs.
- **OPEN-013 · High · External — Android key lifecycle.** JNI credential context
  initializes before Rust, but Keystore persistence and unsupported-lock
  fallback are not device-proven. Exit: read/write across activity and process
  recreation plus filesystem-lock fallback on a device or emulator.
- **OPEN-014 · Medium · In progress — Media latency.** Screen-only/no-audio mode
  sends exact change-driven full-canvas sectors with packet headroom; combined
  camera/audio modes remain recorder segments. Exit: bounded two-device latency
  and loss/reorder recovery for every mode.
- **OPEN-015 · High · Open — Android screen capture.** Android depends on
  WebView display-capture support and has no MediaProjection bridge. Exit: a
  consent-bound foreground-service lifecycle with revocation, bounded frames,
  and device tests.
- **OPEN-016 · Medium · In progress — Undefined-style drift.** Two shipped
  component styles referenced custom properties that no stylesheet declared
  (`var(--surface)` on the composer attachment thumbnail and `var(--error)` on
  connection-health indicators), silently degrading to transparent/unstyled
  output while every existing gate stayed green. A corpus-wide `check:css-vars`
  baseline now fails the verify chain on undeclared references, but it cannot
  resolve cascade scope, inline `style=`/`style:` declarations, or
  runtime-constructed names. Exit: extend the check to per-component scoped
  resolution (or adopt a typed design-token source of truth) and cover
  inline/dynamic declarations.
- **OPEN-017 · Medium · Open — Identical concurrent file sends.** The timeline
  links a live outgoing transfer to its persisted offer only when file name,
  size, MIME type, and caption uniquely match. Two simultaneous sends of the
  same file (same name, size, type, and caption) are ambiguous and can render
  duplicate or mislinked attachment bubbles until delivery completes. Exit:
  carry the client-generated transfer identity through the allocation response
  or the offer payload so linking never depends on metadata uniqueness.
- **OPEN-018 · Medium · In progress — Pre-sidecar profile relocation.** The
  credential-store key account is now pinned beside each encrypted profile, so
  relocated project directories keep working. Profiles created before that
  sidecar exists and already moved before their next open cannot be re-linked
  automatically; they must be opened once from their original location or be
  removed per profile (`./run.sh clear-runtime-cache peer-a`). Exit: every
  maintained runner-managed profile has recorded its account sidecar, and the
  documented recovery path is exercised once per affected host.

## Product limitations

- Alpha only; not production, emergency, or safety-critical software.
- One selected contact owns outbound files and media; switching conversations
  interrupts active presentation/transfer work.
- No reviewed forward secrecy, peer-key rotation, rollback protection, or full
  cryptographic lifecycle; later endpoint/key compromise may expose retained
  history.
- Pairing links are sensitive until consumed and identities require separate
  verification.
- Partial browser uploads require exact source reselection and use base64 JSON.
- Sending the same file twice with identical metadata at the same time can show
  ambiguous attachment bubbles until delivery finishes.
- Two-sided clear requires an online peer and cannot recall exported plaintext.
- Screen-only/no-audio sharing is change-driven; mixed media uses continuous
  recorder segments. Android has no native screen-capture fallback.
- Automated Chromium checks are not an accessibility conformance audit.
- Endpoint compromise, OS capture, relay traffic analysis, and exported
  plaintext are outside the protection boundary.
- Android hardware backing, StrongBox, and per-use authentication are not
  required or device-proven.
- Content-free appearance/privacy/sidebar/scroll preferences remain in local Web
  storage. Plaintext-state migration requires exact-digest authorization.

## Verification gaps

- **GAP-004 · External:** Android controller ownership, Keystore recreation,
  commit interruption, and unsupported-lock device tests.
- **GAP-005 · Open:** deterministic two-process loss/reorder, negotiation,
  storage-fault, and restart harness.
- **GAP-006 · Partial:** default desktop browsers, Android WebView, media
  decoders, screen readers, real 200%/400% zoom, and physical touch.
- **GAP-007 · External:** successful required Windows and macOS jobs on the
  proposed release revision.
- **GAP-008 · External:** independent cryptographic, security/privacy,
  accessibility, process, and applicable legal review.
- **GAP-010 · Partial:** explicit X11, Wayland, macOS, and Windows capture plus
  sustained bandwidth/latency evidence. Linux multi-contact use and screen
  sharing work on the exercised host; persistent profile confirmation after a
  container restart remains.
- **GAP-011 · Partial:** renderer "lag" reports have no attributed profile.
  Interface latency is observable in practice on transfer-heavy sessions, but no
  retained trace ties it to a specific cause (main-thread scheduling, per-batch
  HTTP round trips, transfer-list re-rendering, or encoder work). Exit: a
  repeatable two-peer latency trace with main-thread and per-stage timings
  retained alongside the existing infrastructure metrics.
