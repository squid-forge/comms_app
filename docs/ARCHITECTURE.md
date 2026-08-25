# Architecture

This document describes the maintained runtime and source boundaries. The Rust
backend is authoritative for identity, authenticated sessions, durable state,
peer admission, encryption, history, transfers, and media authorization. The
Svelte client renders state and requests those operations through an
authenticated loopback API.

## Runtime ownership

```text
Windows / Linux / macOS              Android
native Rust launcher                 Tauri application
  ├─ loopback Rust service             ├─ embedded Rust service
  └─ default OS browser                 └─ restricted Android WebView
             │                                      │
             └──── authenticated HTTP/WebSocket ────┘
                                │
                       encrypted Iroh/QUIC
                                │
                         authenticated peer
```

Desktop does not compile or expose a Tauri IPC surface. The Rust launcher binds
an ephemeral loopback port and passes one validated, one-use bootstrap URL
directly to the operating system's browser launcher without a shell. Android is
the only Tauri target and exposes only `platform_info` and `issue_bootstrap` to
the main window on literal embedded-loopback origins.

The bootstrap grant is bound to its runtime (`browser` or `tauri-android`) and
is removed after exchange. The resulting bearer value is an HttpOnly,
SameSite=Strict cookie; mutating requests also require a per-session proof.
Credentials rotate every six hours without extending the session's fixed
30-day lifetime. WebSocket connections use short-lived, one-use tickets.

## Source boundaries

- `crates/backend/src/domain/state*.rs` owns durable state, local authorization,
  sessions, replay protection, media state, and persistence mapping.
- `crates/backend/src/web/` separates lifecycle/settings, contacts, messages,
  files, outbound transfers, and media HTTP routes.
- `crates/backend/src/applets/` owns peer transport adapters and bounded file or
  media processing. File-cache authenticated encryption and atomic manifests
  have a dedicated owner under `applets/file_transfer/`.
- `apps/client/src/components/` owns presentation. Settings are independent
  expandable groups composed by `SettingsSidebar.svelte`.
- `apps/client/src/islands/` owns stateful client workflows; `lib/` contains
  pure boundary, validation, and preference helpers.
- Client CSS is ordered as base, message/content, media, sidebars, interactions,
  and appearance tokens. Each file remains independently reviewable.
- `apps/client/src-tauri/` is Android-only. Desktop launcher workflows live in
  `scripts/run/` and call the standalone backend.

The source-size gate rejects files above 800 lines unless
`config/source-size-allowlist.json` records an owner, dated review, ceiling, and
specific extraction plan. Generated output and dependency/build directories are
excluded.

## Data and contact model

First launch requires one global display name. A contact invitation includes
that name and sensitive invitation material, so importing a contact does not
ask for another local nickname. Each successful import consumes the current
invitation and rotates the link. Multiple verified relationships are retained;
one selected relationship owns outbound files and media at a time.

Persistent state is authenticated and encrypted before atomic replacement.
Sessions are stored as keyed hashes, replay markers survive conversation clear,
and receive-cache keys rotate when conversation ownership changes. Frontend
assets are validated and snapshotted at startup, then served from that verified
in-memory set so later disk changes cannot alter the running UI. See
[SECURITY.md](../SECURITY.md) for the security boundary and
[issues.md](../issues.md) for active limitations and verification gaps.

## Verification

`./run.sh verify` is the repository gate. It checks formatting, lint and dead
code, Svelte types, frontend coverage, Rust formatting/Clippy/tests, schemas and
generated contracts, source ceilings, network/runtime policy, launcher
recovery, shell policy, and Android project policy. `npm run test:browser` adds
Chromium layout, accessibility, focus, sizing, theme, and reduced-motion checks.

Platform evidence is not inferred from compilation. Linux multi-contact use and
screen sharing have been exercised manually; the latest Android runtime and
physical Windows/macOS behavior remain open evidence items in `issues.md`.
