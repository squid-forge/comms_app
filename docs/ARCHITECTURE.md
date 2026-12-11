# Architecture

This guide describes the desktop and Android runtimes, how data moves through
the app, and the rules that keep those flows consistent. Use the
[source map](#source-map) to locate code and [release status](../ISSUES.md) to
check platform coverage.

## Product requirements

The maintained application must:

1. create a local identity from one first-run display name;
2. create sensitive one-use contact invitations, retain verified relationships,
   consume an invitation after import, rotate its replacement, and share or scan
   those invitations as QR codes rendered and decoded by the local Rust backend;
3. accept chat from retained verified contacts while one selected conversation
   owns outbound files and presentation;
4. support text, replies, voice clips, deletion controls, resumable files,
   previews, user-authorized export, consent-driven media capture, and an
   optional direct WebRTC screen stream with automatic app-stream fallback;
5. preserve encrypted relationships, history, completed staging, sessions, and
   acknowledgements across normal restart when a persistent profile is used;
6. report credential, state, identity, storage, permission, and integrity
   failures while preserving existing state for recovery; and
7. expose bounded redacted diagnostics and reproducible verification commands.

Group conversations, iOS, hosted accounts, cloud profiles, telemetry, public
discovery, and multi-device synchronization are outside the current scope.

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

Desktop passes a validated one-use bootstrap URL directly to the browser
launcher without a shell. The browser uses authenticated loopback HTTP and
WebSocket endpoints. On Android, the bundled startup page in the main WebView
can call `platform_info`, `issue_bootstrap`, and `start_session`. The main
WebView on the embedded `127.0.0.1` origin can call `platform_info` and
`issue_bootstrap`. A separate main-frame message bridge binds to the validated
backend origin and allowlists directory selection, file export, app settings,
sensitive clipboard operations, and explicit background-messaging controls.
Background changes require a visible activity and on-demand notification
consent. WebView permission policy denies unrelated and unknown capabilities;
only the bound main backend page retains OS capture consent. CSP blocks child
frames. Permission requests expire after 60 seconds and deferred results recheck
the trusted backend origin. Disabling background messaging or clearing a
directory cancels pending consent; launcher failures clear request state. A
cancelled OS dialog is consumed before another request can start. Directory
selection requires a visible activity. The private foreground service has an
ongoing notification with an immutable Close action, never starts at boot, and
never enables camera or microphone capture. It uses a documented `specialUse`
subtype for continuous peer connectivity; distribution policy approval and
device lifecycle evidence remain pending.

The Android service retains the existing Rust process backend when the activity
is hidden or destroyed. Its narrow JNI exports toggle background ownership and
invoke the controller's bounded shutdown. A full notification close waits for
successful shutdown before finishing the task; unresolved ownership stays
visible for retry. Rust unsafe operations remain denied, with exceptions limited
to the JNI symbol export declarations. Android native and visibility events
release capture, including microphone grants that arrive after cancellation. The
native content container reserves system bars, cutouts, and IME insets so the
WebView receives the usable viewport.

A one-use bootstrap grant is bound to its browser or Android runtime. Exchange
creates an HttpOnly SameSite=Strict cookie and a per-session request proof.
Credentials rotate every six hours without extending the fixed 30-day absolute
session lifetime. WebSockets use short-lived one-use tickets. The server sends a
fresh Ping every 30 seconds, closes sockets whose matching Pong is absent at the
next tick, and flushes client Ping replies without waiting for UI events.

The Svelte client renders state and submits user actions. The Rust backend owns
identity, authorization, peer admission, durable state, quotas, cryptographic
validation, and deletion.

Attachment selection prepares a cleaned copy and records removed metadata
categories and byte counts in the user-visible Software events log. Original
metadata values and filenames are excluded from that entry. Preparation is
cached per file and privacy preference; sending rechecks the preference after
any asynchronous confirmation. Unsupported embedded formats still require the
existing send-time warning. All settings sections start collapsed on each open.

## Design boundaries

Rust owns domain and cryptographic policy. Loopback HTTP and WebSocket routes,
peer transport, credential storage, browser launch, and Android IPC implement
the boundaries around that policy.

```text
App.svelte → AppRuntime → composed workflow controllers
                         ↓
        components → shared policy → platform/API adapters
```

- `AppRuntime` coordinates snapshots and transient view state. Rust returns the
  authoritative state for durable changes.
- Components own rendering and short-lived resources created by user actions.
- Reusable policy lives in `lib/`, stateful workflows in `islands/`, platform
  capability code in `platform/`, and network access in the local API adapter.
- Async work captures pairing scope and object identity; late results are
  discarded after either changes.
- Renderer diagnostics are bounded, content-free, local-only observations.
- Failures are explicit, resources are bounded, and their allocating layer owns
  cleanup.

`AppRuntime` directly owns reactive state and context transitions. Composed
contacts, messages, transfers, presentation, platform, media-actions and
state-sync controllers use that one owner. The sync controller owns socket/event
reconciliation and mount/destroy cleanup. Transfers own bounded upload,
preview/export and recovery scheduling. Contact changes and teardown cancel
browser sender work, invalidate outstanding snapshots, and discard late
message/preview responses. Rust remains the durable authority.

## Core flows

### Identity, contacts, and messages

A versioned one-use invitation carries endpoint, key, and display-name data.
Strict import creates an unverified relationship, consumes the invitation, and
rotates its replacement without changing retained relationship keys. Users
verify the case-sensitive code over a separate trusted channel. Pairing links
also travel as QR codes: the Rust backend encodes them into module geometry and
decodes downscaled grayscale camera frames, so no QR codec library lives in the
web client.

Messages carry stable client intent, relationship scope, and authenticated
encryption. The receiver validates transport identity, envelope, replay state,
bounds, and relationship before committing history; the sender marks delivery
only after peer acceptance.

### Protocol compatibility

The wire protocol negotiates per relationship. Capability tokens are the payload
kinds and named field additions such as `fileResumeDirection`. Version 6 pairing
profiles advertise the supported set. The relationship stores their
intersection. Profiles from version 5 and earlier use the previous generation's
payload kinds and omit new fields until a peer reports what it supports. When a
receiver rejects an unknown kind, it can return its supported set. The sender
records that set or rules out the rejected kind. Learning is idempotent,
persists across restart, and survives re-importing the same legacy link; a fresh
pairing with a newer advertisement replaces what was learned. Emission is gated
on the negotiated set: `file_status_query` is skipped for peers that cannot
answer it (recovery falls back to redelivery, push, and visible-tab polling),
and `FileResumeEntry.direction` is serialized only for peers that negotiated
`fileResumeDirection`, because older parsers reject unknown fields. The
supported-kind registry is tested against the inbound dispatch table so the two
cannot drift.

Verified peers that advertise `pq_offer` can exchange an ML-KEM-768 shared
secret and combine it with the X25519 pairing secret. App envelopes use version
3 after the sender confirms the peer has the hybrid key. Classical version 2
remains supported for legacy peers and traffic in flight during the upgrade.

### Files

Rust reserves bounded transfer/cache capacity before staging. The browser sends
sequential `File.slice()` bodies through authenticated
`PUT /api/client/files/transfers/{transfer_id}/chunks/{index}` requests. Each
octet-stream body contains at most two 512 KiB protocol chunks (1 MiB), with
backpressure from awaiting staging and delivery before the next upload. Rust
derives metadata from the allocation, validates session/relationship ownership,
exact chunk lengths, verified peer state, and the existing in-flight lease.
Binary and legacy JSON local uploads share encrypted staging and commitment
checks. The binary handler buffers one bounded request body. The peer transport
still sends negotiated JSON/base64 payloads. Chunks use strict identifiers,
pairing-scoped authenticated encryption, atomic manifests, and a final SHA-256
commitment. Receiver acknowledgement updates spool and history under the
durable-mutation/cache lock order. When a batch completes a transfer the
receiver additionally attempts a `file_transfer_status` push so the sender can
record completion even if its own delivery response was lost. Resending an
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
owns one message bubble even when allocation and refresh responses race.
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

Backend completion recovery runs independently of visible tabs and peer
activity. On restart the sender asks the receiver about each incomplete,
already-offered transfer with a pairing-scoped `file_status_query`; the receiver
answers from its durable receive cache or, after cache eviction, from the
completion mirrored into the retained inbound offer, and the sender applies a
validated completion through the same path as a pushed `file_transfer_status`
report. Recovery is bounded (three attempts with backoff) and fails closed:
unknown transfers, commitment mismatches, and peers that cannot answer the query
— known through negotiation or learned from one rejection — skip the query and
fall back to the existing redelivery, push, and visible-tab polling paths. A
local status-query endpoint lets a visible tab trigger the same recovery
mid-session. `file_transfer` events carry an explicit `direction` and the
renderer reconciles by direction plus transfer id, so incoming and outgoing
state may share one id.

### Live presentation

Capture capabilities come from browser media APIs. There is no native screen
capture sender or capture IPC command. Independent peer JPEG frames remain
supported by a bounded renderer that owns its image and object URLs.

Live media batches ride a dedicated Iroh media channel (`comms-app/media/1`) on
a persistent peer connection: one bidirectional stream per batch, with complete
frames ranked above progressive refinements in QUIC's send buffer. Peers that do
not negotiate the media ALPN, and channels that fail mid-session, fall back to
the normal capsule request/response path automatically; a failed channel cools
down before it is retried, so a legacy peer never pays a second handshake per
batch. Both transports share one envelope handler, so admission, byte quotas,
dispatch, and acknowledgements are identical.

Presentations may also negotiate a direct WebRTC stream. Offers, answers, and
ICE candidates travel as `signal` events on the same media control channel while
the browser encrypts audio and video peer to peer. The app configures no STUN or
TURN servers. The publisher falls back to the app stream if the direct path
fails or degrades and the app stream ranks higher.

The send queue is viewing oriented. A queued complete picture (a standalone clip
or a canvas-resetting frame) supersedes older queued frames and refinements
because it redraws everything they would paint; refinements are dropped instead
of being belatedly painted over newer content. Continuous WebM slices are the
exception: they are one loss-intolerant byte stream and keep strict FIFO order,
with overflow restarting the epoch for fresh initialization data. Complete
frames travel with the standalone wire flag so a receiver can jump straight to
them, and a full receive window heals from its newest queued complete picture
instead of demanding a resync.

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

### Contact management and shared-group prototype

Contact management organizes contacts with per-contact labels stored in the
encrypted backend state. The UI applies a new label only on Create or Enter and
reuses an existing label when the normalized names match without regard to case.
Existing contacts with a saved `group` field retain that value as their label.

The repository contains testable role, channel, and archive-access rules in
`crates/backend/src/domain/groups.rs` and `apps/client/src/lib/groups.ts`. The
`group_*` schema definitions describe proposed payloads outside the active peer
payload union. Group state synchronization, admission, archive transfer, and a
shared conversation UI remain future work. Conversations in this release are
one-to-one.

### Persistence and deletion

Persistent state is AES-256-GCM authenticated/encrypted with a key protected by
the platform credential store, written privately, synchronized, and atomically
replaced with a direct platform rename. A missing state file accompanied by a
legacy Windows replacement backup fails closed, preserving that backup until the
matching profile/key is restored. Secret buffers are zeroized and profile
ownership fails closed. Transient credential-store disconnects retry with
bounded backoff and rebuild the connection. Locked stores, malformed keys, and
authentication failures remain errors; credential recovery must not replace an
existing profile's key.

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

## Source map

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

Edit the schemas and regenerate the client declarations with
`npm --prefix apps/client run contracts:generate`.

Desktop launch logic lives in `scripts/run/desktop.sh` on Unix and
`scripts/run/windows-desktop.ps1` on Windows. The platform entry points handle
setup and command dispatch.

On Android, Tao 0.37.3 initializes and retains the process application context
before starting Rust. The keyring and Iroh consume that shared context;
MainActivity delegates startup without calling a second NDK context initializer.
The credential-context gate requires an ownership review when the locked runtime
changes, because duplicate initialization aborts the native process.

`App.svelte` uses Svelte 5 runes so reads from the runtime's reactive controller
fields remain tracked across component boundaries. Startup authentication has a
15-second abort deadline. Recovery notices occupy a separate grid row above the
conversation and leave toolbar actions accessible during connection failures.

Appearance preferences are device-local. Custom palettes derive surface and
foreground colors from the selected base and adjust accents for readable text.
Hex colors are validated before persistence and application. Preserve existing
theme identifiers so upgrades retain saved preferences.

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
- Compose a focused controller when a workflow needs state or lifecycle
  ownership.
- Do not infer platform/device/accessibility evidence from compilation.

## Code quality checklist

- Keep each source file focused on one responsibility. Aim for 500 lines or
  fewer when creating a module. At 700 lines or 30 KiB, review whether a piece
  of the file has its own responsibility and can be tested in isolation.
- The source policy enforces an 800-line ceiling for maintained client, Rust,
  Kotlin, Gradle, PowerShell, and shell source. Generated declarations, Gradle
  build output, dependencies, and binary assets are outside that limit.
- Share logic when callers have the same contract. Check success, retry,
  cancellation, and cleanup for each caller before consolidating.
- Review consent, storage, and peer transport changes for scope checks, lock
  order, persistence failures, and compatibility with existing profiles.
- Run the repository checks and browser tests. Check packaged desktop startup
  when changing bundling, and compile the Android APK when changing native code
  or its build inputs. Use the release workload for sustained transfer checks.
