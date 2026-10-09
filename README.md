# Secure Comms

Also known as **Comms App**.

Local-first encrypted one-to-one chat, resumable files, voice clips, and
experimental screen/camera/audio presentation for desktop and Android.

> Unaudited alpha. Forward secrecy and ongoing peer-key rotation are not
> independently reviewed. Do not use for production or safety-critical
> communication.

## Run

| Platform | Command     | Prerequisites                                                                       |
| -------- | ----------- | ----------------------------------------------------------------------------------- |
| Linux    | `./run.sh`  | C/C++ build tools, Node/npm, rustup, unlocked Secret Service keyring                |
| macOS    | `./run.sh`  | Xcode command-line tools, Node/npm, rustup; `brew install bash coreutils findutils` |
| Windows  | `.\run.ps1` | PowerShell 5.1+, Node/npm, rustup, MSVC C++ Build Tools                             |

Desktop opens the system browser. Setup installs the pinned Rust toolchain and
locked npm dependencies into project-owned caches; it does not edit shell
profiles. Standard Homebrew paths are detected automatically. Node must be
24.21.0 or newer; Rust 1.99.0 is pinned in `rust-toolchain.toml`.

```sh
./run.sh two              # two isolated local peers
./run.sh setup            # prepare dependencies without launching
./run.sh desktop-doctor   # diagnose desktop prerequisites
./run.sh help             # all commands and environment overrides
```

Windows equivalents are `.\run.ps1 two`, `setup`, `doctor`, and `help`. Linux
requires an unlocked GNOME Keyring or Secret Service-enabled KWallet. Credential
or state authentication failures remain explicit; restore the matching profile
and key instead of replacing either.

## Android APK

Install JDK 17, SDK platform 36, Build Tools 36.0.0, and NDK 28.2.13676358
through Android Studio's SDK Manager. Set `JAVA_HOME` and `ANDROID_HOME` to
those installations. Linux/macOS can also use the runner's `COMMS_APP_JAVA_HOME`
and `COMMS_APP_ANDROID_HOME` overrides.

```sh
./run.sh android-doctor
./run.sh android-setup --no-sudo          # check host tools; install Rust targets
./run.sh android-apk --target aarch64     # build without a connected device
./run.sh android                         # update/install and launch; retains data
```

```powershell
.\run.ps1 android-apk --target aarch64
```

Targets: `aarch64`, `armv7`, `i686`, `x86_64`. Build scripts verify the debug
signature and 16 KB ZIP alignment. APKs appear under
`apps/client/src-tauri/gen/android/app/build/outputs/apk/`. Debug APKs are for
local testing; release distribution requires signed artifacts and release gates.

Android installation requires an authorized ADB device. Data removal is
explicit: `./run.sh android --clean` uninstalls the previous app;
`--clear-app-data` resets its profile. Both lose keys and local history.
Automatic system-package installation is supported only on Arch Linux; other
hosts need their build tools installed first. Containers need the complete
JDK/SDK/NDK mounted or configured, and USB access for installation.

Settings → Service and storage → Enable background messaging opts into a private
foreground notification with Open and Close actions. Notifications must be
allowed. It never starts at boot or enables background capture. Delivery under
Doze/vendor power restrictions and device lifecycle behavior remain unverified.

Camera and microphone permissions are requested when capture starts. Exports use
the system folder picker; no broad storage/location permissions are needed. App
screenshots are blocked and Android backups/device transfer are disabled.

## Features and appearance

Compare pairing identity codes over a separate trusted channel before verifying
a contact. The app supports up to 64 contacts, text/replies, deletion controls,
voice clips, encrypted file staging, pause/resume, preview/export, and
consent-driven presentation. One selected conversation owns outbound files and
live presentation. Partial browser uploads require the exact source to resume.

Nine fixed themes plus System, nine accent colors, high contrast, and a keyboard
and touch accessible size slider (75–200%) are available in Appearance. Saved
choices stay on this device and existing preference identifiers remain valid.

No hosted accounts, telemetry, advertising, cloud profiles, groups, iOS, or
multi-device sync. Screen sharing depends on the browser's picker; Android has
no native MediaProjection fallback.

## Maintenance

```sh
./run.sh cache status
./run.sh cache clean       # rebuildable artifacts; preserves profiles/dependencies
./run.sh cache prune 30
```

`clear-runtime-cache [default|peer-a|peer-b]` permanently removes that local
profile. It is an explicit recovery action, never an authentication fallback.

## Development and verification

Rust owns identity, authorization, encrypted persistence, replay protection,
quotas, files, and media policy. Svelte owns presentation. Desktop uses
HTTP/WebSocket in the system browser; Android retains a restricted Tauri/WebView
shell pending a verified native replacement.

```sh
./run.sh install-deps
(cd apps/client && npm run browser:install)  # first setup or browser update
./run.sh verify
(cd apps/client && npm run test:browser)
./run.sh audit
```

Verification additionally requires ripgrep, ShellCheck, and shfmt; audit
requires cargo-audit 0.22.2. Containers without a working Chromium sandbox may
explicitly set `COMMS_APP_BROWSER_NO_SANDBOX=1`. Low-disk Rust verification can
use `CARGO_PROFILE_DEV_DEBUG=0 CARGO_PROFILE_TEST_DEBUG=0 CARGO_INCREMENTAL=0`.

[Architecture](docs/ARCHITECTURE.md) documents ownership and security
invariants. [Issues](ISSUES.md) records unresolved risks and actual
verification. Frontend checks use TypeScript 7's native checker; TypeScript 6
remains for tooling APIs. Contracts are generated from `schemas/`, not edited by
hand. No profile or peer protocol migration is part of the
appearance/launcher/security cleanup.

After committing release source and building it,
`node scripts/create-build-evidence.mjs` emits source/bundle hashes. Release
work also requires protected exact-revision checks, signed artifacts, and
retained platform/device evidence. Existing allowed Rust advisory warnings are
unresolved even when the audit command succeeds.

## Security and license

Report vulnerabilities privately through repository security advisories or to
the owner. Include revision, platform, impact, and a minimal reproduction using
test identities. Never publish credentials, live profiles, or exploitable
details.

[AGPL-3.0-or-later](LICENSE). Dependencies are locked; frontend builds emit
`THIRD_PARTY_LICENSES.txt`.
