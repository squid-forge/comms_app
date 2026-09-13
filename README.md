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
project-owned cache paths. Install Node.js/npm, rustup, and a C/C++ build
toolchain first. Linux also needs a working, unlocked Secret Service credential
store in the user's desktop session. `./run.sh setup` prepares the pinned Rust
toolchain and locked frontend dependencies without launching the app.

The Bash runner requires Bash 4.4+, GNU coreutils/findutils, and ripgrep. On
macOS, use Homebrew Bash and put the GNU tools' `gnubin` directories on PATH.
Verification also requires ShellCheck and shfmt; dependency audits require
cargo-audit 0.22.2 on PATH. Use `./run.sh desktop-doctor` to inspect host
requirements.

```sh
./run.sh              # build the Rust service and open the default browser
./run.sh two          # launch two isolated local peers
./run.sh verify       # full local quality gate
./run.sh audit        # locked npm and Rust advisory checks
./run.sh help         # all setup, cache, desktop, and Android commands
```

On Windows, use `.\run.ps1` to launch, `.\run.ps1 two` for two peers, and
`.\run.ps1 doctor` to check prerequisites. The PowerShell runner also supports
`setup`, `cache`, and `help`; the `verify`, `audit`, and Android commands shown
here belong to the Bash runner.

Desktop runs a standalone Rust process, binds an ephemeral `127.0.0.1` port, and
opens one bootstrap URL in the operating system's default browser. Closing the
process stops the service.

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

Partial browser uploads resume only after the exact source is reselected.
Capture uses browser media APIs; screen sharing is available only when the
runtime exposes a screen picker. Mixed camera/audio modes use recorder segments;
Android has no native screen-capture fallback. Automated Chromium checks are not
an accessibility or device conformance audit.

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
no Tauri IPC. Android exposes two allowlisted Tauri bootstrap/platform commands
to the main loopback window and an origin-bound WebView bridge for directory
selection, file export, app settings, and sensitive clipboard operations.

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

[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) defines design and ownership
invariants. [ISSUES.md](ISSUES.md) tracks open follow-ups and current
verification results.

Run the relevant gates before review:

```sh
./run.sh install-deps
(cd apps/client && npm run browser:install) # first setup or Playwright update
./run.sh verify
(cd apps/client && npm run test:browser) # required for UI changes
./run.sh audit                          # required for dependency/release work
```

Linux hosts may also need Chromium system libraries; CI installs them with
`node scripts/run-playwright.mjs install --with-deps chromium` from
`apps/client`. The browser suite is separate from `verify`. Keep the browser
build matched to the lockfile when updating Playwright.

If startup reports a transient credential-service disconnect, the backend
retries with bounded backoff. If it still fails, restore the desktop
session/keyring and restart the app. Locked stores, malformed keys, and state
authentication failures remain explicit errors; deleting a profile is not a
routine repair.

File progress counts chunks acknowledged by the receiver; preparing the local
encrypted copy is a separate step. If a file shows “Source needed”, reselect the
exact original source. Fully staged files can resume from encrypted staging.
Sender and receiver pauses are separate; resuming locally does not override a
peer pause. File state refreshes while a visible tab has unfinished work.
Restart recovery also queries the receiver directly for incomplete
already-offered transfers, so a completion whose response was lost heals without
a browser tab; remaining mixed-version and device-evidence gaps are recorded in
ISSUES.md.

After committing the release source and building it, run
`node scripts/create-build-evidence.mjs` to create `source.sha256` and
`bundle.sha256`. Source checksums cover Git-tracked files; include all new
source files in the commit. The script requires a release desktop executable
plus built web assets, or an Android package, and refuses to overwrite existing
manifests. It uses `.cache/target` by default and honors the same
`COMMS_APP_CACHE_ROOT` and `COMMS_APP_CARGO_TARGET_DIR` overrides as the runner.

Release work also requires protected checks on the exact revision, signed
artifacts, checksums/manifests, and retained platform evidence. The audit
currently reports Rust maintenance/unsoundness warnings tracked in ISSUES.md; a
successful command exit does not close those findings.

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
