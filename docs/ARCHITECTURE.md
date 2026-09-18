# Architecture

This is the canonical design, ownership, invariant, and risk reference for Comms
App Alpha.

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
without a shell and exposes no native IPC. Android's Tauri commands are limited
to `platform_info` and `issue_bootstrap` for the main window on literal
embedded-loopback origins. A separate main-frame WebView message bridge binds to
the validated backend origin and allowlists directory selection, file export,
app settings, and sensitive clipboard operations.

A one-use bootstrap grant is bound to its browser or Android runtime. Exchange
creates an HttpOnly SameSite=Strict cookie and a per-session request proof.
Credentials rotate every six hours without extending the fixed 30-day absolute
session lifetime. WebSockets use short-lived one-use tickets.

The Svelte/browser process may render state and submit user gestures. It is not
trusted for identity, authorization, peer admission, durable truth, quotas,
cryptographic acceptance, or deletion semantics; those remain Rust decisions.

## Design boundaries

Dependencies point toward Rust-owned domain and cryptographic policy. Loopback
HTTP/WebSocket, peer transport, credential stores, browser launch, and Android
IPC are bounded adapters, never alternate authorities.

```text
App.svelte → AppRuntime → composed workflow controllers
                         ↓
        components → shared policy → platform/API adapters
```

- `AppRuntime` coordinates snapshots and transient view state; durable truth
  always comes back from Rust.
- Components own rendering and short-lived user-gesture resources, not identity,
  authorization, history, quotas, or peer acceptance.
- Reusable policy lives in `lib/`, stateful workflows in `islands/`, platform
  capability code in `platform/`, and network access in the local API adapter.
- Async work captures pairing scope and object identity; late results are
  discarded after either changes.
- Renderer diagnostics are bounded, content-free, local-only observations.
- Failures are explicit, resources are bounded, and their allocating layer owns
  cleanup.

The remaining `AppState` → `AppContacts` → `AppInteractions` → `AppSync`
inheritance chain is a migration boundary. Add composed controllers, not another
layer; split touched near-limit modules by ownership before extending them.

## Core flows

### Identity, contacts, and messages

A versioned one-use invitation carries endpoint, key, and display-name data.
Strict import creates an unverified relationship, consumes the invitation, and
rotates its replacement without changing retained relationship keys. Users
verify the case-sensitive code over a separate trusted channel.

Messages carry stable client intent, relationship scope, and authenticated
encryption. The receiver validates transport identity, envelope, replay state,
bounds, and relationship before committing history; the sender marks delivery
only after peer acceptance.

### Protocol compatibility

The wire protocol negotiates per relationship. Capability tokens are the payload
kinds themselves plus named field additions (`fileResumeDirection`). The
handshake profile (v6) advertises each side's supported set at pairing; the
relationship stores the intersection. Profiles v5 and older advertise nothing:
those relationships keep the legacy assumptions (every payload kind of the
previous generation, no field additions) until feedback arrives. A receiver that
rejects an unknown payload kind answers with its own supported set, and a sender
that receives such a rejection — advertised or deduced from the kind it just
tried — records the pruned set on the relationship. Learning is idempotent,
persists across restart, and survives re-importing the same legacy link; a fresh
pairing with a newer advertisement replaces what was learned. Emission is gated
on the negotiated set: `file_status_query` is skipped for peers that cannot
answer it (recovery falls back to redelivery, push, and visible-tab polling),
and `FileResumeEntry.direction` is serialized only for peers that negotiated
`fileResumeDirection`, because older parsers reject unknown fields. The
supported-kind registry is tested against the inbound dispatch table so the two
cannot drift.

### Files

Rust reserves bounded transfer/cache capacity before staging. Chunks use strict
identifiers, pairing-scoped authenticated encryption, atomic manifests, and a
final SHA-256 commitment. Receiver acknowledgement updates spool and history
under the durable-mutation/cache lock order. When a batch completes a transfer
the receiver additionally attempts a `file_transfer_status` push so the sender
can record completion even if its own delivery response was lost. Resending an
already-complete batch in a new envelope attempts another push; duplicate
envelopes return their cached acknowledgement. These best-effort reports must
assert completion and acknowledge the bounded full chunk count before
authorizing spool cleanup. Sender-local and peer-requested pauses persist
independently in outbound staging. Both sides mirror completion into offer
history so removing local bytes does not undo delivery status. Completed staging
survives restart; a partial browser upload still requires exact source
reselection. Export is an explicit local action and exported plaintext leaves
the app's protection.

The renderer coalesces live uploads, durable resume snapshots, and file-offer
history by direction plus transfer ID before rendering. A transfer therefore
owns one canonical bubble even when allocation and refresh responses race.
Reconciliation uses direction-scoped indexes, retains incoming and outgoing
object identity for pending actions, and preserves monotonic acknowledgement,
completion, and live pause reasons. Local pause sequences belong to each
transfer; peer controls own separate reasons. Completed or removed transfers
ignore late peer controls. The renderer creates the reactive outgoing transfer
before the send loop captures it; sender callbacks and the bubble share that
same object. Preview eviction clears only preview fields and retains transfer
identity. Sender callbacks also preserve newer durable acknowledgements and
terminal status; local staging is labeled separately from peer delivery.
Restored delivery discards responses after cancellation and requires explicit
backend completion. Visible tabs poll while incoming or outgoing work is
unfinished; hidden tabs skip requests.

Backend-only completion recovery no longer needs a visible tab or new peer
activity. On restart the sender asks the receiver about each incomplete,
already-offered transfer with a pairing-scoped `file_status_query`; the receiver
answers from its durable receive cache or, after cache eviction, from the
completion mirrored into the retained inbound offer, and the sender applies a
validated completion through the same path as a pushed `file_transfer_status`
report. Recovery is bounded (three attempts with backoff) and fails closed:
unknown transfers, commitment mismatches, and peers that cannot answer the query
— known through negotiation or learned from one rejection — skip the query and
fall back to the existing redelivery, push, and visible-tab polling paths. A
local status-query endpoint lets a visible tab trigger the same healing
mid-session. `file_transfer` events carry an explicit `direction` and the
renderer reconciles by direction plus transfer id, so incoming and outgoing
state may share one id.

### Live presentation

Capture capabilities come from browser media APIs. There is no native screen
capture sender or capture IPC command. Independent peer JPEG frames remain
supported by a bounded renderer that owns its image and object URLs.

Capture starts only from a direct user action. Screen-only/no-audio mode samples
change, partitions changed cells into exact non-overlapping sectors, verifies
coverage, and splits encoded atlases to the packet bound. Each tile also has a
two-second refresh deadline, staggered by row after a reset. Changes elsewhere
cannot postpone that deadline, so static or below-threshold pieces are refreshed
too. The deadline selects work on the next available capture tick; encoding and
network backpressure can extend arrival time. Recovery requests received during
atlas delivery remain pending until a subsequent reset is sent.

The receiver bounds assembly and decode queues, validates geometry, and requests
a full generation after loss or decode failure. A missing sequence has a
two-second recovery deadline even when subsequent traffic cannot fill the
receive queue; later packets do not postpone it. Closing the stream or filling
the gap cancels the deadline. Camera/audio modes use recorder segments for
continuity. Stop, revocation, scope changes, and faults release all owned
capture and playback resources. Permission grants retain their capture
generation; obsolete grants stop their own tracks immediately. Start/stop
responses and failed quality updates may affect only the generation/epoch that
initiated them, so they cannot tear down replacement captures. Stop updates
local controls immediately, and hangup clears local session and playback state
before awaiting peer notification. Deferred session restoration cannot overwrite
newer UI state. Late packet, restart, and receiver-recovery errors from retired
work are discarded. Packet and receiver-recovery failures that arrive before the
browser's stop/hangup event check Rust session state for at most 500 ms;
confirmed closure ends cleanly while genuine failures remain visible. A
confirmed remote stop preserves any local publisher.

### Persistence and deletion

Persistent state is AES-256-GCM authenticated/encrypted with a key protected by
the platform credential store, written privately, synchronized, and atomically
replaced. Secret buffers are zeroized and profile ownership fails closed.
Transient credential-store disconnects retry with bounded backoff and rebuild
the connection. Locked stores, malformed keys, and authentication failures
remain errors; credential recovery must not replace an existing profile's key.

All durable mutations share `persistent_mutation_lock`. Whole-state settings
commits re-adopt live session and media-session state so concurrent writes under
their own locks cannot be rolled back by a candidate snapshot. The replay window
is global but fails open only past an eviction floor: when saturated, a
tombstone older than two hours is evicted to admit a new envelope, so one
flooding relationship cannot close every relationship's admissions for a full
freshness window at the cost of degrading the oldest entries' replay protection
toward that floor. Operations touching transfer caches acquire locks in this
order:

```text
persistent mutation → inbound cache → outbound spool → durable commit
```

No network wait may occur while holding that chain. Local deletion removes only
local records/caches. Two-sided deletion requires an online peer and cannot
recall data already exported outside the app.

## Media views

The file viewer supports image/video zoom through toolbar controls, keyboard,
Ctrl/Command-wheel, double-click, and two-pointer pinch (midpoint-anchored, with
native single-finger axis scrolling reserved via `touch-action`), plus
drag-to-pan and persisted panel size. Device-specific accessibility/decoder
behavior remains open in `ISSUES.md`. Live presentation has separate source and
quality controls, a centered idle placeholder, and local preview/fullscreen
support. Legacy peer caption events remain parseable for compatibility; the UI
has no manual live caption control.

## Source ownership

| Path                            | Owner                                                                            |
| ------------------------------- | -------------------------------------------------------------------------------- |
| `crates/backend/src/domain/`    | identity, sessions, durable state, persistence, replay                           |
| `crates/backend/src/server/`    | startup, browser launch, diagnostics, HTTP runtime                               |
| `crates/backend/src/web/`       | authenticated local routes and response contracts                                |
| `crates/backend/src/transport/` | peer admission, envelopes, Iroh transport, payload dispatch, completion recovery |
| `crates/backend/src/applets/`   | chat, crypto, bounded file/media operations                                      |
| `apps/client/src/components/`   | rendering, accessibility, bounded transient interaction                          |
| `apps/client/src/islands/`      | stateful workflows, capture, packet assembly, playback                           |
| `apps/client/src/lib/`          | shared policies, contracts, local API/browser primitives                         |
| `apps/client/src/platform/`     | runtime capability detection and allowlisted native bridge                       |
| `apps/client/src-tauri/`        | Android-only shell and allowlisted bridge                                        |
| `schemas/`                      | checked HTTP and peer contract baselines                                         |
| `scripts/`                      | setup, policy, recovery, evidence, and runner helpers                            |

Generated declarations come from the contract script and are not hand-edited.
The source-policy gate rejects extra prose documents, editor residue, and source
files above 800 lines. Maintained prose is explicitly limited to `README.md`,
this file, and `ISSUES.md` (open follow-ups and current verification). All three
are formatted by the client gate. Modules must be split along ownership
boundaries before they can merge.

## Unresolved risks

Reviewed 2026-09-07. Actionable `REVIEW:<id>` markers and current verification
are maintained in `ISSUES.md`. These are claims the repository cannot yet make:

- **Release and platform evidence:** there is no protected exact-tag run,
  repeatable signed package set, or retained Linux/macOS/Windows/Android fault
  matrix. Exit requires signed artifacts, checksums, manifests, audits,
  upgrades, restarts, low-disk recovery, and independent review on the release
  revision.
- **Protocol lifecycle:** the peer protocol has no independently reviewed
  forward secrecy, ongoing peer-key rotation, rollback resistance, durable clear
  epochs, or provable erasure. Capability negotiation exists (see Core flows)
  but mixed-version pairings are verified by unit-level simulation only, not by
  two-device runs of old sender/new receiver and the reverse. Exit requires a
  versioned key-rotation design, migration, and adversarial recovery tests.
- **Large files:** completed local staging resumes after restart, but a partial
  browser upload requires exact source reselection and file chunks still use
  JSON/base64 rather than bounded binary streaming. Exit requires native range
  streaming plus restart, outage, disk-full, corruption, pause, and cancel
  tests.
- **Maintainability:** the client still has a four-level shared-state
  inheritance chain; Rust fuzz/coverage gates, TypeScript 7 support, and
  resolution or formal acceptance of GTK/glib advisory constraints remain.
- **Runtime and accessibility:** Chromium automation covers common layouts,
  focus, themes, motion, and touch bounds, not default desktop browsers, Android
  WebView hardware, screen readers, real zoom, decoders, or cross-process
  faults.
- **Media:** mixed camera/audio modes retain recorder-segment latency; Android
  has no consent-bound MediaProjection foreground-service bridge. Exit requires
  bounded two-device latency/loss evidence and native capture lifecycle tests.
- **Credentials and recovery:** Android Keystore recreation/fallback and hosted
  PowerShell recovery are not device-proven. A legacy profile moved before its
  account sidecar cannot be relinked automatically.
- **Performance attribution:** local metrics and cooperative large-file hashing
  reduce blind spots, but no retained two-peer trace isolates renderer,
  encoding, local HTTP, peer round trips, loss, and decode time.

## Change invariants

- Validate at the Rust boundary even when the client already validates.
- Never use loopback location alone as authentication.
- Never log content, filenames, pairing links, credentials, or full identifiers.
- Never weaken envelope, state, cache-AAD, invitation, or deletion rules without
  an explicit version and migration plan.
- New payload kinds or wire fields ship as capability tokens; gate emission on
  the negotiated set so an older peer never has to parse what it cannot know.
- Keep content-free UI preferences separate from sensitive Rust-owned state.
- Revalidate pairing scope and object identity after every asynchronous boundary
  that can outlive a contact switch.
- Do not add another `AppRuntime` inheritance layer; compose a focused
  controller when a workflow needs state or lifecycle ownership.
- Do not infer platform/device/accessibility evidence from compilation.
