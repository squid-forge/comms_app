# Comms App Alpha

Local-first, encrypted one-to-one chat, resumable file transfer, voice clips,
and experimental screen/camera/audio presentation for desktop and Android.

> [!WARNING]
>
> This is unaudited alpha software. It has no reviewed forward secrecy or
> ongoing peer-key rotation and is not suitable for production, emergency, or
> safety-critical communication.

## Run

The pinned baseline is Node.js 24.18.0 and Rust 1.97.1 with Clippy and rustfmt.
The runner checks host requirements and keeps downloads/build output inside
project-owned cache paths.

```sh
./run.sh              # build the Rust service and open the default browser
./run.sh two          # launch two isolated local peers
./run.sh verify       # full local quality gate
./run.sh audit        # locked npm and Rust advisory checks
./run.sh help         # all setup, cache, desktop, and Android commands
```

Use `./run.ps1` on Windows. Desktop runs a standalone Rust process, binds an
ephemeral `127.0.0.1` port, and opens one bootstrap URL in the operating
system's default browser. Closing the process stops the service.

Android uses the Tauri shell and additionally needs JDK 17, Android platform 36,
compatible Build Tools/NDK, Rust Android targets, and an authorized device.
`./run.sh android` performs a clean install and clears the installed app's data.
Run `./run.sh android-doctor` first when setting up a host.

Routine cleanup is explicit:

```sh
./run.sh cache status
./run.sh cache clean          # rebuildable output only
./run.sh cache prune 30
./run.sh clear-runtime-cache  # permanently removes this app's local profile
```

Persistent-state authentication fails closed. Restore the matching profile and
credential-store key; use `clear-runtime-cache [default|peer-a|peer-b]` only if
losing that profile is acceptable. Current profiles survive project moves via a
key-account sidecar. A legacy profile moved before gaining that sidecar must be
opened once at its original location or removed.

## Product boundary

The app retains up to 64 contacts. Peer data is sent or accepted only after the
relationship is verified locally. One selected conversation owns outbound files
and live presentation at a time. The app supports text and replies, deletion
controls, voice clips, file notes, encrypted staging, pause/resume,
preview/export, and consent-driven media capture.

It does not provide hosted accounts, telemetry, analytics, advertising, cloud
profiles, groups, iOS, or multi-device synchronization. Pairing links are
temporary secrets; exchange them privately and compare verification codes over a
separate trusted channel.

One selected conversation owns file and media work. Partial browser uploads
resume only after the exact source is reselected. Mixed camera/audio modes use
recorder segments; Android has no native screen-capture fallback. Automated
Chromium checks are not an accessibility or device conformance audit.

## Runtime

```text
Svelte UI in system browser (desktop) or restricted WebView (Android)
                            │
              authenticated loopback HTTP/WebSocket
                            │
 Rust identity, authorization, persistence, quotas, files, and media policy
                            │
             authenticated encrypted Iroh/QUIC envelopes
                            │
                     verified peer
```

The browser is a presentation client, not an authority. Rust owns identity,
sessions, peer admission, durable state, replay checks, cryptographic
acceptance, history, transfer quotas, and media authorization. Desktop exposes
no Tauri IPC; Android exposes only two allowlisted bootstrap/platform commands
to the main loopback window.

Security controls include one-use runtime-bound bootstrap grants, HttpOnly
SameSite=Strict cookies, per-session request proofs, one-use WebSocket tickets,
strict Host/Origin/body checks, encrypted atomic state, encrypted file staging,
bounded replay windows and quotas, verified in-memory UI assets, redacted
bounded diagnostics, and fail-closed profile ownership.

## Development

```text
crates/backend/src/       authoritative Rust core, peer protocol, and local API
apps/client/src/          Svelte UI, pure helpers, and stateful workflows
apps/client/src-tauri/    Android-only shell and native bridge
schemas/                  checked local and peer contracts
scripts/                  setup, policy, recovery, and verification tooling
```

[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) is the sole design, ownership,
invariant, and unresolved-risk reference.

Run the relevant gates before review:

```sh
./run.sh verify
(cd apps/client && npm run test:browser) # required for UI changes
./run.sh audit                          # required for dependency/release work
```

Release work also requires protected checks on the exact revision, signed
artifacts, checksums/manifests, and retained platform evidence.

## Security reporting

Report vulnerabilities through the repository's private security-advisory
feature, or privately to the owner. Include the revision, platform, impact, and
smallest safe reproduction. Replace identities, links, keys, profiles, content,
usernames, paths, and diagnostics with test values. Never publish live secrets
or exploitable details.

The app protects data only between uncompromised endpoints. It cannot protect
exported plaintext, a compromised operating system, outside screen capture, or
relay traffic analysis. Maintainers should reproduce reports with an isolated
profile, coordinate disclosure, and publish affected-version evidence; this
alpha promises no response or remediation deadline.

## License

[GNU Affero General Public License v3.0 or later](LICENSE). Dependencies are
locked in `Cargo.lock` and `apps/client/package-lock.json`; frontend builds emit
`THIRD_PARTY_LICENSES.txt`.
