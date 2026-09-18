# Comms App Alpha

Local-first, encrypted one-to-one chat, resumable file transfer, voice clips,
and experimental screen/camera/audio presentation for desktop and Android.

> [!WARNING]
>
> This is unaudited alpha software. It has no reviewed forward secrecy or
> ongoing peer-key rotation and is not suitable for production, emergency, or
> safety-critical communication.

## Quick start

One command sets up, builds, and opens the app in your default browser:

```sh
./run.sh
```

Windows uses `.\run.ps1`. Downloads, toolchains, and build output stay inside
project-owned cache paths; nothing is installed system-wide and no shell startup
files are edited. Closing the process stops the service.

To try both sides of a conversation locally: `./run.sh two` launches two
isolated peers.

## Requirements

| Need            | Version / note                                                            |
| --------------- | ------------------------------------------------------------------------- |
| Node.js + npm   | 24.18.0 or newer (pinned in `.node-version`)                              |
| Rust via rustup | 1.97.1 (pinned in `rust-toolchain.toml`; `./run.sh setup` installs it)    |
| C/C++ toolchain | GCC/Clang + make on Linux; MSVC Build Tools on Windows                    |
| Bash 4.4+, GNU  | Preinstalled on Arch, Debian, and Ubuntu (macOS needs Homebrew GNU tools) |
| Linux keyring   | An unlocked Secret Service store in the desktop session (see below)       |

Per-OS install commands:

```sh
# Arch Linux
sudo pacman -S --needed base-devel nodejs npm rustup

# Debian / Ubuntu (Node 24 via NodeSource or nvm; distro Node is too old)
sudo apt install build-essential curl
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash - \
  && sudo apt install nodejs

# Any Linux or macOS (Rust toolchain manager)
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
```

```powershell
# Windows (winget)
winget install OpenJS.NodeJS.LTS Rustlang.Rustup Microsoft.VisualStudio.2022.BuildTools
```

Linux stores its encryption keys in the desktop session's Secret Service
credential store (GNOME Keyring or KWallet with libsecret). It must be present
and unlocked in the session before the app starts; startup retries transient
disconnects with bounded backoff, but a locked store remains an explicit error.

`./run.sh desktop-doctor` verifies the desktop toolchain and reports anything
missing. Extra tooling is only needed for specific tasks:

- `verify`: ripgrep, ShellCheck, and shfmt (CI installs these automatically).
- `audit`: cargo-audit 0.22.2.
- `test:browser`: Chromium, installed into the project cache with
  `npm run browser:install` from `apps/client`. Containers whose Chromium
  sandbox cannot run set `COMMS_APP_BROWSER_NO_SANDBOX=1`.
- Android: JDK 17, Android platform 36, Build Tools/NDK, Rust Android targets,
  and an authorized device — see below.

## Android

```sh
./run.sh android-doctor   # check/prepare the host toolchain
./run.sh android-setup    # install Android requirements into local caches
./run.sh android          # clean build, install, and launch on the device
```

The app requests only what it needs, when it needs it:

- `INTERNET` for peer transport; nothing else at install time.
- `CAMERA` / `RECORD_AUDIO` are requested by the WebView only when a capture
  actually starts, and are removable in system settings.
- No storage or location permissions, ever. Exports and the save directory use
  the system folder picker (Storage Access Framework) with a user-granted,
  revocable per-directory write permission.
- Screenshots and screen recording of the app are blocked (`FLAG_SECURE`), and
  cloud backup plus device transfer of app data are disabled.

## Everyday commands

```text
./run.sh              set up, build, and launch the desktop app
./run.sh two          launch two isolated local peers
./run.sh setup        prepare toolchains and dependencies without launching
./run.sh help         every command, including cache and release tooling
```

Routine cleanup is explicit:

```sh
./run.sh cache status
./run.sh cache clean          # rebuildable output only
./run.sh cache prune 30
./run.sh clear-runtime-cache  # permanently removes this app's local profile
```

Persistent-state authentication fails closed. Restore the matching profile and
credential-store key; use `clear-runtime-cache [default|peer-a|peer-b]` only if
losing that profile is acceptable.

## Product boundary

The app retains up to 64 contacts. Peer data is sent or accepted only after the
relationship is verified locally; compare pairing verification codes over a
separate trusted channel. One selected conversation owns outbound files and live
presentation at a time. Supported: text and replies, deletion controls, voice
clips, file notes, encrypted staging, pause/resume, preview/export, and
consent-driven media capture.

Not provided: hosted accounts, telemetry, analytics, advertising, cloud
profiles, groups, iOS, or multi-device synchronization.

Partial browser uploads resume only after the exact source is reselected.
Capture uses browser media APIs; screen sharing is available only when the
runtime exposes a screen picker, and Android has no native screen-capture
fallback. Automated Chromium checks are not an accessibility or device
conformance audit.

## Trust model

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
bounded diagnostics, and fail-closed profile ownership. The app protects data
only between uncompromised endpoints; it cannot protect exported plaintext, a
compromised operating system, outside screen capture, or relay traffic analysis.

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

After committing release source and building it, run
`node scripts/create-build-evidence.mjs` to create `source.sha256` and
`bundle.sha256`. Release work also requires protected checks on the exact
revision, signed artifacts, checksums/manifests, and retained platform evidence;
the audit currently retains the Rust advisories tracked in ISSUES.md, and a
successful exit does not close those findings.

## Security reporting

Report vulnerabilities through the repository's private security-advisory
feature, or privately to the owner. Include the revision, platform, impact, and
smallest safe reproduction. Replace identities, links, keys, profiles, content,
usernames, paths, and diagnostics with test values. Never publish live secrets
or exploitable details. Maintainers should reproduce reports with an isolated
profile, coordinate disclosure, and publish affected-version evidence; this
alpha promises no response or remediation deadline.

## License

[GNU Affero General Public License v3.0 or later](LICENSE). Dependencies are
locked in `Cargo.lock` and `apps/client/package-lock.json`; frontend builds emit
`THIRD_PARTY_LICENSES.txt`.
