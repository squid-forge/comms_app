# Architecture

This is the canonical product, runtime, and source-ownership reference for Comms
App Alpha. [SECURITY.md](../SECURITY.md) defines disclosure/support boundaries;
[issues.md](../issues.md) records unresolved risks and evidence gaps.

## Product requirements

The maintained application must:

1. create a local identity from one first-run display name;
2. create sensitive one-use contact invitations, retain verified relationships,
   consume an invitation after import, and rotate its replacement;
3. accept chat from retained verified contacts while one selected conversation
   owns outbound files and presentation;
4. support text, replies, voice clips, deletion controls, resumable files,
   previews, user-authorized export, and consent-driven media capture;
5. preserve encrypted relationships, history, completed staging, sessions, and
   acknowledgements across normal restart;
6. fail clearly and without replacement when credentials, state, peer identity,
   storage, permissions, or integrity evidence do not match; and
7. expose bounded redacted diagnostics and reproducible verification commands.

Groups, iOS, hosted accounts, cloud profiles, telemetry, public discovery, and
multi-device synchronization are outside the current scope.

## Runtime ownership

```text
Windows / Linux / macOS              Android
native Rust launcher                 Tauri application
  ├─ loopback Rust service             ├─ embedded Rust service
  └─ default OS browser                 └─ restricted WebView
             │                                      │
             └──── authenticated HTTP/WebSocket ────┘
                                │
                       encrypted Iroh/QUIC
                                │
                         authenticated peer
```

Desktop passes one validated bootstrap URL directly to the OS browser launcher
without a shell and exposes no native IPC. Android exposes only `platform_info`
and `issue_bootstrap` to the main window on literal embedded-loopback origins.

A one-use bootstrap grant is bound to its browser or Android runtime. Exchange
creates an HttpOnly SameSite=Strict cookie and a per-session request proof.
Credentials rotate every six hours without extending the fixed 30-day absolute
session lifetime. WebSockets use short-lived one-use tickets.

The Svelte/browser process may render state and submit user gestures. It is not
trusted for identity, authorization, peer admission, durable truth, quotas,
cryptographic acceptance, or deletion semantics; those remain Rust decisions.

## Core flows

### Identity, contacts, and messages

The local identity generates a versioned invitation containing endpoint and key
material plus the display name. Import applies strict parsing and creates an
unverified relationship. Users compare the case-sensitive verification code over
a separate trusted channel before marking it verified. Successful import
consumes and rotates the current local invitation without changing previously
retained relationship keys.

Outbound messages are validated locally, wrapped in a versioned relationship
scope, authenticated/encrypted, and sent over Iroh/QUIC. The receiver validates
the transport peer, envelope, replay state, payload bounds, and relationship
before committing history. The sender records delivery only after peer
acceptance.

### Files

Rust reserves bounded transfer/cache capacity before staging. Chunks use strict
identifiers, pairing-scoped authenticated encryption, atomic manifests, and a
final SHA-256 commitment. Receiver acknowledgement updates spool and history
under the durable-mutation/cache lock order. Completed staging survives restart;
a partial browser upload still requires exact source reselection. Export is an
explicit local action and exported plaintext leaves the app's protection.

### Live presentation

Capture begins only from a direct user action. Screen-only/no-audio mode draws a
bounded full-resolution output canvas and samples an 80×45 change signature.
Visible changed cells map to 32-pixel tiles. An integral-area count recursively
partitions selected cells into exact non-overlapping sectors: dense movement
stays grouped and sparse movement becomes smaller leaves. Sector IDs derive from
bounds, so unchanged geometry keeps its identity.

Before encoding, coverage validation proves every selected cell appears exactly
once and no unselected cell is included. JPEG atlases carry complete 1:1 pixels
for each sector plus hidden edge context. Final descriptor-wrapped size is
measured against a headroom target; oversized sectors split along their longest
axis until each complete child fits one transport packet. The first packet
resets the canvas and its ordered same-generation packets complete coverage.

The receiver bounds chunk assembly and decode backlog, validates atlas/patch
geometry, preserves unchanged canvas pixels, crops edge context, and disables
interpolation for exact-size patches. Missing packet sequences or decode failure
request a new full generation. No grid overlay is rendered.

Camera/audio/combined modes use recorder segments because they must preserve
continuous motion or sound. Stop, permission revocation, peer change, session
change, and errors tear down affected capture and playback state.

### Persistence and deletion

Persistent state is AES-256-GCM authenticated/encrypted with a key protected by
the platform credential store, written privately, synchronized, and atomically
replaced. Secret buffers are zeroized and profile ownership fails closed.

All durable mutations share `persistent_mutation_lock`. Operations touching
transfer caches acquire locks in this order:

```text
persistent mutation → inbound cache → outbound spool → durable commit
```

No network wait may occur while holding that chain. Local deletion removes only
local records/caches. Two-sided deletion requires an online peer and cannot
recall data already exported outside the app.

## Source ownership

| Path                            | Owner                                                       |
| ------------------------------- | ----------------------------------------------------------- |
| `crates/backend/src/domain/`    | identity, sessions, durable state, persistence, replay      |
| `crates/backend/src/server/`    | startup, browser launch, diagnostics, HTTP runtime          |
| `crates/backend/src/web/`       | authenticated local routes and response contracts           |
| `crates/backend/src/transport/` | peer admission, envelopes, Iroh transport, payload dispatch |
| `crates/backend/src/applets/`   | chat, crypto, bounded file/media operations                 |
| `apps/client/src/components/`   | presentational Svelte components                            |
| `apps/client/src/islands/`      | stateful workflows, capture, packet assembly, playback      |
| `apps/client/src/lib/`          | pure parsing, validation, contracts, preferences            |
| `apps/client/src-tauri/`        | Android-only shell and allowlisted bridge                   |
| `schemas/`                      | checked HTTP and peer contract baselines                    |
| `scripts/`                      | setup, policy, recovery, evidence, and runner helpers       |

Generated declarations come from the contract script and are not hand-edited.
The source-size gate rejects every maintained source file above 800 lines.
Modules must be split along ownership boundaries before they can merge.

## Change invariants

- Validate at the Rust boundary even when the client already validates.
- Never use loopback location alone as authentication.
- Never log content, filenames, pairing links, credentials, or full identifiers.
- Never weaken envelope, state, cache-AAD, invitation, or deletion rules without
  an explicit version and migration plan.
- Keep content-free UI preferences separate from sensitive Rust-owned state.
- Do not infer platform/device/accessibility evidence from compilation.

`./run.sh verify` is the local repository gate: formatting, lint/dead code,
Svelte types, coverage, Clippy/tests, contracts/schemas, source ceilings,
runtime-network and release policy, launch/recovery workflows, and Android
project policy. UI work additionally runs `npm run test:browser`; dependency or
release work runs `./run.sh audit`.
