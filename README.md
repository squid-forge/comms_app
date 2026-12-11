# Secure Comms

Secure Comms is a local-first messenger for one-to-one text conversations, voice
clips, and resumable file transfers. Live presentation can share a screen,
camera, or audio and is experimental.

Developed by Squid Forge with AI assistance.

> **Experimental alpha (`0.2.5-alpha`).** Independent security review and device
> verification are still open. Use test identities and non-sensitive data. See
> the [security and privacy guide](docs/SECURITY_REVIEW.md) and
> [release status](ISSUES.md).

## What's new in 0.2.5-alpha

- Organize contacts with labels in contact management. Names that match an
  existing label ignore case and reuse it.
- Resize the desktop presentation window or use touch gestures to change the
  video view. The conversation and settings controls are more compact.
- Keep incoming presentation invitations visible while another call is active,
  and choose which one to answer when the presentation is available.
- Add an optional passphrase to the identity and text history in a saved
  session. The checkpoint still belongs to the device that created it.
- Connection diagnostics track streaming quality and recent path changes.

Create groups from the Contacts sidebar. Each group starts with a General
channel. Groups are saved with the profile or a saved session. Group invitations
and messaging are still in development.

## Changes introduced in 0.2.0-alpha

- The updated interface adds a full-screen conversation view and redesigned
  presentation controls.
- Live presentation can use optional direct WebRTC with automatic fallback to
  the app stream.
- Verified pairings between compatible peers can upgrade message envelopes with
  hybrid X25519 and ML-KEM-768 key material.
- Pairing links can be exchanged by QR code, and contacts can be organized with
  local labels from contact management.

See the [comparison with 0.1.0-alpha](ISSUES.md#comparison-with-010-alpha) for
compatibility and verification status.

## Get started

Find published builds on
[GitHub Releases](https://github.com/squid-forge/comms_app/releases). Choose the
archive for your platform and
[verify the download](docs/RELEASE.md#verify-a-download) before opening it. If
an archive is unavailable, [build from source](#development).

| Platform                        | Download and run                                                      |
| ------------------------------- | --------------------------------------------------------------------- |
| Windows 10/11 (x64)             | Extract the ZIP and open `Secure Comms.exe`.                          |
| Linux (x64, Ubuntu 24.04 build) | Extract the archive and run `./secure-comms` in that folder.          |
| macOS (Apple silicon or Intel)  | Extract the matching archive and run `./secure-comms` in that folder. |
| Android 7.0+ (ARM64)            | Install the signed APK when one is attached to the release.           |

Extract the entire desktop archive and keep the executable beside the `web`
folder. The current desktop builds lack operating-system publisher signatures.
The app opens in your default browser. On Linux, install `xdg-open` or `gio`.
Use `--browser-executable` with the absolute path to a trusted browser launcher
to open the app in a different browser. The launcher receives the one-use local
startup URL as its only argument. Leave the terminal open while using the app.
Choose **Settings → Saved session → End session** to close a temporary session,
or press Ctrl+C in the terminal.

### Choose how to keep a session

Desktop starts in temporary mode with a fresh identity by default. To reopen an
older profile, launch with `--open-previous-profile` or pass its directory to
`--state-dir`. The
[legacy profile guide](docs/RELEASE.md#open-a-legacy-desktop-profile) lists the
default directories and upgrade behavior.

Use **Settings → Saved session** to keep your identity and selected text history
in a device-bound encrypted checkpoint. Launch with `--restore-session` on
desktop or choose **Restore saved session** at Android startup. Pair and verify
contacts again after restoring. For a protected checkpoint, enter the passphrase
at Android startup or supply it in the desktop backend's process environment as
`COMMS_APP_RESTORE_PASSPHRASE`.

## Pair with a contact

1. Both people open the app and choose a display name.
2. Open **Add contact** on both devices. Privately exchange the pairing links
   shown there. Enter a name for your contact, paste their link, and choose
   **Pair contact**. You can also choose **Show QR** to display your link as a
   scannable code — expand it into a large view when the other device is far
   away — or **Scan QR** to read your contact's link with the camera or from a
   saved image. The scan size control resizes the area that gets scanned. The
   app creates a new invitation for the next contact.
3. Compare the complete, case-sensitive identity code over a separate trusted
   channel. If the codes match, choose **Verify contact** on both devices.

Pairing links are sensitive. Share each link only with the intended contact.

File offers show the size before any file bytes are sent. The recipient chooses
whether to open, keep, save, or decline the file. The
[file consent guide](docs/SECURITY_REVIEW.md#receiving-a-file) explains where
each option stores the file.

Profiles and keys are stored locally. The app has no hosted accounts, telemetry,
group chats, or multi-device sync. Contact management labels never leave the
device. Peer traffic uses encrypted Iroh connections through relays by default,
so messaging requires relay connectivity. Screen sharing can optionally stream
directly over WebRTC, which can reveal network addresses to the other
participant. It returns to the app stream automatically when a direct path is
unavailable. On desktop, keep the local service running to receive messages.

## Android

Android starts in temporary mode by default. If the app finds earlier saved
data, startup offers **Start temporary session**, **Restore saved session**, or
**Open previous profile** as applicable. Opening a previous profile uses its
existing automatic-save behavior.

The Android application ID is `app.securecomms.client`. Use the
[Android release instructions](docs/RELEASE.md#android-signing) to verify a
published APK. An update signed with the same key can preserve app data.

Background messaging is opt-in under **Settings → Service and storage** and
requires notification permission. Device power restrictions can interrupt
delivery. File exports use the Android folder picker. Screen capture depends on
WebView support, and Android has no native screen-sharing fallback.

## Development

For source builds, install the Node.js version in `.node-version` and rustup.
Use `./run.sh` on Linux or macOS, or `.\run.ps1` on Windows. These launchers
prepare dependencies, build the app, and open the browser. Add `doctor` to check
prerequisites or `two` to run two isolated temporary sessions on one computer.
Set `COMMS_APP_STATE_ROOT` to a profile root to opt into legacy autosaving with
the source launchers. Use `./run.sh restore` or `.\run.ps1 restore` to load a
saved session. macOS builds need Xcode Command Line Tools and Homebrew Bash,
coreutils, and findutils. Windows builds need Visual Studio C++ Build Tools.

Use the [source map](docs/ARCHITECTURE.md#source-map) to find the code
responsible for a feature. Edit contracts in [schemas/](schemas/) and regenerate
frontend declarations with `npm --prefix apps/client run contracts:generate`.

Use a commit subject that names the change. In the commit body or pull request,
explain why it matters and record the checks you ran.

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

## Documentation

| Guide                                           | What it covers                                             |
| ----------------------------------------------- | ---------------------------------------------------------- |
| [Desktop installation](docs/INSTALL.txt)        | Quick instructions included in every desktop archive       |
| [Architecture](docs/ARCHITECTURE.md)            | Runtime boundaries, protocol behavior, and the source map  |
| [Security and privacy](docs/SECURITY_REVIEW.md) | Pairing, session storage, file consent, and data retention |
| [Release status](ISSUES.md)                     | Verified behavior and open release requirements            |
| [Release procedure](docs/RELEASE.md)            | Publication, packaging, signing, and release checks        |
| [Security policy](SECURITY.md)                  | How to report a vulnerability privately                    |

## Security and license

Use the [security policy](SECURITY.md) for private vulnerability reports and the
[issue tracker](https://github.com/squid-forge/comms_app/issues) for other bugs.

Secure Comms is licensed under [AGPL-3.0-or-later](LICENSE). The frontend build
includes dependency notices in `THIRD_PARTY_LICENSES.txt`.
