# Secure Comms

Secure Comms is a local-first messenger for one-to-one text, voice clips, and
resumable file transfers. Screen, camera, and audio presentation are
experimental.

> **Experimental alpha (`0.1.0-alpha`) · Work in progress.** Secure Comms has
> not completed independent security review or release verification. Use test
> identities and non-sensitive data. See
> [security and privacy](docs/SECURITY_REVIEW.md) and the
> [release status](ISSUES.md).

## Get started

When an experimental build is published, download the package for your device
from this project's
[GitHub Releases](https://github.com/squid-forge/comms_app/releases). Release
packages include the compiled app and its web interface. If no build is
available for your platform, follow the development instructions below.

| Platform                        | Download and run                                                      |
| ------------------------------- | --------------------------------------------------------------------- |
| Windows 10/11 (x64)             | Extract the ZIP and open `Secure Comms.exe`.                          |
| Linux (x64, Ubuntu 24.04 build) | Extract the archive and run `./secure-comms` in that folder.          |
| macOS (Apple silicon or Intel)  | Extract the matching archive and run `./secure-comms` in that folder. |
| Android 7.0+ (ARM64)            | Install the signed APK when one is attached to the release.           |

Desktop builds are unsigned. Verify the package against `SHA256SUMS` on the
release page. Keep the executable next to the extracted `web` folder. The app
opens in your default browser. On Linux, have `xdg-open` or `gio` available. Use
`--browser-executable` with the absolute path to a trusted browser launcher to
open the app in a different browser. The launcher receives the one-use local
startup URL as its only argument. Leave the terminal open while using the app.
Choose **Settings → Saved session → End session** to close a temporary session,
or press Ctrl+C in the terminal.

Desktop starts a temporary session with a fresh identity each time. To reopen an
earlier desktop profile, launch with `--open-previous-profile` or provide its
directory with `--state-dir`. Android updates signed with the same key preserve
existing app data.

Use **Settings → Saved session** to keep your identity and selected text history
in a device-bound encrypted checkpoint. Launch with `--restore-session` on
desktop or choose **Restore saved session** at Android startup. Pair and verify
contacts again after restoring. Restore the saved session to view its history
from a new session.

## Pair with a contact

1. Both people open the app and choose a display name.
2. Open **Add contact** on both devices. Privately exchange the pairing links
   shown there. Enter a name for your contact, paste their link, and choose
   **Pair contact**. The app creates a new invitation for the next contact.
3. Compare the complete, case-sensitive identity code over a separate trusted
   channel. If the codes match, both people can verify the contact and start
   messaging.

Pairing links are sensitive. Share each link only with the intended contact.

A file offer shows its size before any file bytes are sent. The recipient can
open files up to 8 MiB for the current session, keep a file in the encrypted app
cache, or decline. In a temporary session, **Save to a file** lets the recipient
pick a destination before approval on browsers with a Save As picker and on
Android. The app verifies the file in its temporary encrypted cache before
saving it.

Profiles and keys are stored locally. The app has no hosted accounts, telemetry,
groups, or multi-device sync. Peer traffic uses encrypted Iroh connections
through relays by default, so messaging requires relay connectivity. On desktop,
keep the local service running to receive messages.

## Android

Android starts temporary sessions. If the app finds earlier saved data, startup
offers **Start temporary session**, **Restore saved session**, or **Open
previous profile** as applicable. Opening a previous profile uses its existing
automatic-save behavior.

The Android application ID is `app.securecomms.client`. For a published APK,
verify the file checksum and signer fingerprint using the metadata attached to
the same GitHub Release. See [Android signing](docs/RELEASE.md#android-signing).

Background messaging is opt-in under **Settings → Service and storage** and
requires notification permission. Device power restrictions can interrupt
delivery. File exports use the Android folder picker. Screen capture depends on
WebView support, and Android has no native screen-sharing fallback.

## Development

For source builds, install the Node.js version in `.node-version` and rustup.
Use `./run.sh` on Linux or macOS, or `.\run.ps1` on Windows. These launchers
prepare dependencies, build the app, and open the browser. Add `doctor` to check
prerequisites or `two` to run two isolated test profiles on one computer. macOS
builds need Xcode Command Line Tools and Homebrew Bash, coreutils, and
findutils. Windows builds need Visual Studio C++ Build Tools.

Use the [architecture guide](docs/ARCHITECTURE.md) to find the code responsible
for a feature and [release status](ISSUES.md) to see what has been verified.
Edit the contracts in [schemas/](schemas/) and regenerate frontend declarations
with `npm run contracts:generate` from `apps/client`.

On Linux or macOS, install ripgrep, ShellCheck, and shfmt. From a fresh
checkout, run the following commands from the repository root:

```sh
./run.sh setup
./run.sh verify
(cd apps/client && npm run browser:install && npm run test:browser)
```

For a headless verification environment, use the setup in
[verification.yml](.github/workflows/verification.yml). On Windows, run the
launcher setup and test the native backend with the same toolchain cache:

```powershell
.\run.ps1 setup
$env:RUSTUP_HOME = Join-Path $PWD ".cache\rustup-home"
$env:CARGO_HOME = Join-Path $PWD ".cache\cargo-home"
cargo test --locked -p secure-comms-backend
powershell -NoProfile -File scripts/run/windows-runner.test.ps1
```

For Android development, use JDK 17 and install SDK platform 36, Build Tools
36.0.0, NDK 28.2.13676358, and Platform Tools. Set `JAVA_HOME` and
`ANDROID_HOME`. Use `./run.sh android` on Linux or macOS to build and install on
a connected device. To build a local debug APK, use `./run.sh android-apk` or
`.\run.ps1 android-apk`. The `--clean` and `--clear-app-data` options on the
device installer erase the installed profile.

See the [release procedure](docs/RELEASE.md) to build and publish packages.

## Security and license

Use the [security policy](SECURITY.md) for private vulnerability reports and the
[issue tracker](https://github.com/squid-forge/comms_app/issues) for other bugs.

Secure Comms is licensed under [AGPL-3.0-or-later](LICENSE). The frontend build
includes dependency notices in `THIRD_PARTY_LICENSES.txt`.
