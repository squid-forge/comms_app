# Release procedure

Secure Comms `0.1.0-alpha` is experimental. Use test identities and
non-sensitive data while the [release requirements](../ISSUES.md) are open.
Source publication and download publication are separate decisions.

Pushing a matching `v` tag starts the
[verification workflow](../.github/workflows/verification.yml). Repository
checks and native backend tests gate desktop packaging. The workflow attaches
the archives, `SHA256SUMS`, and `BUILD-REVISION` to a draft prerelease.

## Before making the repository public

1. Review the candidate's branches, tags, commit metadata, tracked files, and
   documentation links. Keep private release logs, profiles, pairing links,
   signing material, and local build output outside Git history and release
   assets.
2. Review the destination's branches, tags, issues, pull requests, Actions
   history and artifacts, releases, and visibility settings. A fresh repository
   populated from the sanitized bundle avoids exposing the existing private
   repository's history and Actions logs. If the public repository URL changes,
   update the README, packaged install instructions, and security-reporting URL
   before publication. For a source-only opening, remove or let the build
   artifacts expire in Actions, even if the release is still a draft. Retain a
   private copy of the verified packages.
   [GitHub visibility guidance](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/managing-repository-settings/setting-repository-visibility)
3. Run hosted verification on the exact commit and review its logs. Require
   verification on `main` and protect release tags. Where the private plan
   limits repository settings, apply those protections and enable private
   vulnerability reporting when the repository becomes public.
   [GitHub vulnerability reporting guidance](https://docs.github.com/en/code-security/how-tos/report-and-fix-vulnerabilities/configure-vulnerability-reporting/configure-for-a-repository)
4. Decide separately whether to publish source and whether to publish
   downloadable packages. Confirm the intended visibility change and release
   publication separately. Keep the experimental status and known gaps visible.

## Prepare a tag

1. Set the same app version in the Cargo workspace, client package, npm
   lockfile, and Tauri configuration. Refresh the Rust lockfile and increment
   Android's `versionCode` for each new APK release.
2. Review the [release status](../ISSUES.md) and run `./run.sh audit` with
   cargo-audit installed. Verification also runs the Rust and npm audits and
   scans Git history with redacted Gitleaks output. Review advisory warnings and
   record the disposition for each shipped platform.
3. Tag the verified commit with the version prefixed by `v` and push the tag.
4. Download and [verify each draft archive](#verify-a-download). Check temporary
   startup and explicit legacy-profile access on desktop. For an APK, verify
   installation and an upgrade from the previous APK signed by the same key.
   Review the archives for unintended content and retain the device results.
5. Verify the final draft assets and obtain publication approval. The workflow
   produces desktop archives without operating-system publisher signatures.
   Finish the platform signing and test requirements in
   [release status](../ISSUES.md) before distribution.

## Verify a download

Download the platform archive and `SHA256SUMS` from the same release. On
Windows, run the example in Git Bash. On macOS, use `shasum -a 256 -c` in place
of `sha256sum -c`. Set `package` to the exact filename you downloaded.

```sh
package=secure-comms-0.1.0-alpha-windows-x64.zip
entry=$(awk -v name="$package" '$2 == name {print; count++} END {if (count != 1) exit 1}' SHA256SUMS) &&
  printf '%s\n' "$entry" | sha256sum -c
```

### Verify a project signature

If the release includes a project signature, obtain the public key fingerprint
through a trusted project channel. Compare it with the first command's result,
then verify the manifest with the second command.

```sh
openssl pkey -pubin -in RELEASE-SIGNING-PUBLIC-KEY.pem -outform DER |
  openssl dgst -sha256
openssl dgst -sha256 -verify RELEASE-SIGNING-PUBLIC-KEY.pem \
  -signature RELEASE-MANIFEST.sig RELEASE-MANIFEST.txt
```

Run the archive check using `RELEASE-MANIFEST.txt` in place of `SHA256SUMS` and
confirm `BUILD-REVISION` matches the release tag. The manifest signature covers
archive bytes. Windows Authenticode and macOS Developer ID signatures establish
publisher identity at the operating-system level. A rebuild requires a fresh
manifest signature covering the replacement assets.

## Android signing

The application ID is `app.securecomms.client`. For a repository release, use a
dedicated production key controlled by the project's release owner. An APK
signature identifies a certificate. Its association with this repository comes
from the tagged source, protected signing environment, and release metadata.

Set the repository variable `RELEASE_ANDROID` to `true` to include a signed
ARM64 APK. Configure the protected `android-release` GitHub environment with
`ANDROID_KEYSTORE_BASE64`, `ANDROID_STORE_PASSWORD`, `ANDROID_KEY_ALIAS`, and
`ANDROID_KEY_PASSWORD`. Set its `ANDROID_SIGNER_SHA256` variable to the approved
production certificate's SHA-256 fingerprint as 64 hex characters. The workflow
checks that fingerprint and ZIP alignment, and attaches `ANDROID-SIGNER-SHA256`
to the draft alongside the APK, `SHA256SUMS`, and `BUILD-REVISION`.

Keep a protected offline backup of the production key. Keep the application ID
and signing identity stable for updates, increase `versionCode`, and verify a
data-retaining upgrade from the previous production-signed APK on a physical
device. The QA APKs use a disposable test certificate. Use the production key
for the first public APK and retain it for later updates.

To verify a released APK, download it and the metadata from the same GitHub
Release. Verify the file checksum, confirm `BUILD-REVISION` against the tag, and
compare the signing certificate digest against `ANDROID-SIGNER-SHA256`. Use the
[download check](#verify-a-download) with the APK filename.

```sh
apksigner verify --print-certs secure-comms-0.1.0-alpha-android-arm64.apk
```

## Build a desktop archive locally

On the target operating system, run these commands at the repository root.

```text
npm --prefix apps/client ci
npm --prefix apps/client run build:web
cargo build --locked --release -p secure-comms-backend --features desktop-release
node scripts/package-desktop.mjs
```

Archives are written to `.cache/release/`. The packager verifies that the
executable matches the application version and locates the built UI from outside
the package directory. CI remaps the workspace and Cargo cache paths in each
executable and rejects packages containing either build directory. The Windows
CI build statically links the C runtime with `-C target-feature=+crt-static`.

## Open a legacy desktop profile

Release builds choose a loopback port at startup and open a temporary session by
default. Launch with `--open-previous-profile` to reopen the default legacy
profile for your platform.

| Platform | Default legacy profile                                                                                                                    |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Windows  | `%LOCALAPPDATA%\CommsApp\profiles\desktop-default`                                                                                        |
| macOS    | `~/Library/Application Support/CommsApp/profiles/desktop-default`                                                                         |
| Linux    | `$XDG_STATE_HOME/comms-app/profiles/desktop-default`, or `~/.local/state/comms-app/profiles/desktop-default` if `XDG_STATE_HOME` is unset |

For a legacy profile at a different path, run the release executable with
`--state-dir` pointing to the original profile directory. Continue using the
same OS user account so the credential store retains access. A legacy profile
continues to save changes as it runs. Opening an older profile applies the
current history window of 100 entries and 512 KiB of estimated memory per
conversation. Export any history you want to retain before upgrading the
profile.

## Measure Windows startup memory

Use an unpacked release archive, the repository Rust toolchain, and a dedicated
Chromium executable. The browser installer puts it under `.cache/playwright`.

```powershell
npm --prefix apps/client ci
npm --prefix apps/client run browser:install
.\scripts\measure-desktop-memory.ps1 -PackageDirectory "path\to\unpacked-package" `
  -ChromiumExecutable "path\to\chrome.exe" -Report .cache/windows-startup.json
```

The harness starts the default temporary session and passes the one-use URL to
isolated Chromium through private process streams. It samples the packaged Rust
backend and Chromium through startup and 15 seconds of idle. Add
`-Tabs 4 -SampleSeconds 20` for authenticated settings, timeline and file-index
reads. The harness ends the session and checks that the backend exits and
removes its cache. Keep the JSON with the release evidence. This startup and
read workload is one check toward the 1 GB per-instance app memory ceiling.

For the full memory gate, sample concurrent sends and receives, playback, and
loaded history. Add the packaged backend's sampled working-set peak to the app
pages' sampled peak of JavaScript and DOM heap, array buffer and external string
backing storage, and active Blob URL sizes. The separate peaks give a
conservative sum for the counters sampled. Record whole Chromium process memory
and on-disk cache sizes separately. Other standalone framework process overhead
stays outside the ceiling. Record any app-held buffers the counters miss before
calling a workload verified.

## Verify a sustained transfer

Run the optimized 64 MiB loopback workload to check recipient consent, encrypted
staging, and the downloaded digest.

```text
cargo test --locked --release -p secure-comms-backend --features desktop-release --lib sustained_selected_destination_transfer_64_mib -- --ignored
```

On Windows, build the library tests with `--no-run` and pass the executable path
printed by Cargo to
`scripts/measure-transfer-backend.ps1 -TestExecutable <path> -Report <json>`.
This captures the combined working set of two Rust peers in one process. Keep it
with the packaged Chromium traces as separate evidence.
