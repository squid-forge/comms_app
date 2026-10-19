# Secure Comms

Local-first encrypted one-to-one chat, resumable files, voice clips, and
experimental screen/camera/audio presentation for desktop and Android.

> Unaudited alpha. Forward secrecy and ongoing peer-key rotation are not
> independently reviewed. Do not use for production or safety-critical
> communication.

## Run

Open a terminal in the project folder and run the command for your computer:

| Computer       | Command     |
| -------------- | ----------- |
| Linux or macOS | `./run.sh`  |
| Windows        | `.\run.ps1` |

The app checks your desktop requirements, prepares its dependencies, builds, and
opens in your default browser. First launch may take a few minutes. Use the same
command every time; no separate setup command is needed. Keep the terminal open
while using the app and press Ctrl+C to stop it. Your contacts, keys, and
history are retained between launches.

If the app will not start, use `./run.sh doctor` or `.\run.ps1 doctor` to check
requirements. `help` shows common commands; `help --advanced` lists setup,
maintenance, and developer options. `two` opens two separate local profiles for
testing.

### Requirements

- **Linux:** C/C++ build tools, Node/npm, rustup, and an unlocked GNOME Keyring
  or Secret Service-enabled KWallet.
- **macOS:** Xcode command-line tools, Node/npm, rustup, and Homebrew Bash,
  coreutils, and findutils (`brew install bash coreutils findutils`).
- **Windows:** PowerShell 5.1+, Node/npm, rustup, and Visual Studio C++ Build
  Tools.

Node 24.21.0 or newer is required. The runner installs the pinned Rust toolchain
and locked npm dependencies in project-owned caches. It detects standard
Homebrew paths and leaves shell profiles unchanged. Desktop launch does not
require or inspect Android tools. Missing desktop requirements are reported
before dependencies are downloaded.

### Android

Connect an Android device with USB debugging enabled and approve its ADB prompt.
On Linux or macOS, run:

```sh
./run.sh android
```

This builds, installs or updates, and opens the app. Existing app data is
retained. To build an APK without installing it, use `./run.sh android-apk` or,
on Windows, `.\run.ps1 android-apk`. The default target is ARM64; `--target`
also accepts `armv7`, `i686`, or `x86_64`. APKs are written under
`apps/client/src-tauri/gen/android/app/build/outputs/apk/`.

Android builds require JDK 17, SDK platform 36, Build Tools 36.0.0, and NDK
28.2.13676358. Install them through Android Studio's SDK Manager, then set
`JAVA_HOME` and `ANDROID_HOME`. `./run.sh android-doctor` checks the setup;
advanced help lists tool-path overrides. Automatic system-package installation
is available only on Arch Linux.

Debug APKs are for local testing. Release distribution requires signed artifacts
and release checks. Advanced Android reset options (`--clean` and
`--clear-app-data`) erase keys and local history.

Background messaging is available in Settings → Service and storage. It requires
notification permission, does not start at boot, and does not enable background
capture. Delivery under device power restrictions remains unverified. Camera and
microphone permissions are requested when capture starts. File exports use the
system folder picker. Screenshots and Android backups are disabled.

## Features and appearance

Compare pairing identity codes over a separate trusted channel before verifying
a contact. The app supports up to 64 contacts, text/replies, deletion controls,
voice clips, encrypted file staging, pause/resume, preview/export, and
consent-driven presentation. One selected conversation owns outbound files and
live presentation. Partial browser uploads require the exact source to resume.

Appearance includes nine themes, including Rose, a System option, nine accent
presets, custom base and accent color pickers, high contrast, and a 75–200% size
slider. Custom accent shades adjust for readable text. Select a theme or accent
preset to replace its custom color, or use Reset to restore all defaults.
Preferences stay on this device.

No hosted accounts, telemetry, advertising, cloud profiles, groups, iOS, or
multi-device sync. Screen sharing depends on the browser's picker; Android has
no native MediaProjection fallback.

## Development and verification

Rust owns identity, authorization, encrypted persistence, replay protection,
quotas, files, and media policy. Svelte owns presentation. Desktop uses
HTTP/WebSocket in the system browser; Android retains a restricted Tauri/WebView
shell.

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
hand.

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
