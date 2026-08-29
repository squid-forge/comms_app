# Engineering issues

Last maintained review: 2026-08-29.

Active risks, product limitations, and observable exit conditions live here. The
current implementation review also retains the findings resolved in this pass so
its finding-to-evidence trail is explicit; older resolved findings and
historical verification logs remain in version control and CI artifacts.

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
  Chromium covers layout, focus, themes, sizing, reduced motion, overflow, and
  touch targets. Default desktop browsers, Android WebView, screen readers, real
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

## Current implementation review

The 2026-08-29 architecture and responsive-UI review found and resolved the
following repository-actionable defects.

- **REVIEW-016 · High · Resolved — Small-screen composition efficiency.** At a
  320 CSS-pixel viewport, five fixed-width utility controls share the composer
  row with the message field, leaving room for only a few typed characters. The
  conversation header also wraps into a tall second action row, especially in
  landscape and at the supported 200% interface scale. Resolution: workspace
  navigation now lives in a compact conversation header and the composer keeps
  only attachment, voice, text, and send actions. Chromium asserts a practical
  text width, compact header, and usable timeline at 320 pixels, maximum scale,
  and short landscape.
- **REVIEW-017 · Medium · Resolved — Keyboard and timeline semantics.** The
  mobile drawer focus loop does not include native `summary` controls, so
  forward Tab can leave Settings. Message option disclosures are not
  consistently closed or viewport-positioned, and the updating conversation has
  no explicit log semantics. Resolution: drawers and dialogs share one
  visible-focus policy that includes disclosures, text and file menus use the
  same bounded popover behavior and restore focus after actions, and the
  labelled timeline is a polite live log. Component and browser tests cover
  these paths.
- **REVIEW-018 · Medium · Resolved — Trust and activity accuracy.** Verification
  is styled as an online-presence signal, saved contacts are described as
  connected, and a locally updated selection timestamp is labelled “Last
  active.” The UI has no authoritative peer-presence signal for those claims.
  Resolution: the header presents an identity-verification state, and contacts
  now say selected/saved, last opened, and verified/unverified. Browser
  accessible-name assertions guard the corrected vocabulary.
- **REVIEW-019 · Medium · Resolved — Preference recovery and client
  boundaries.** A malformed sidebar JSON value throws from its parser, and
  conversation-header navigation is coupled to the already near-ceiling
  composer/conversation components. Resolution: bounded malformed preferences
  fail closed with unit coverage, workspace actions moved to
  `ConversationHeader`, focus behavior is shared, and the architecture document
  now defines allowed transient component state and prohibits extending the
  runtime inheritance chain.

Final evidence: `./run.sh verify` passes 166 Rust tests, 180 client policy/unit
tests, 74 workflow/component tests, formatting, lint/dead-code, type checks,
contracts, theme contrast, source-size, network/release policy, recovery checks,
and the production build. The separate Chromium UI suite passes all 9 responsive
and interaction scenarios.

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
