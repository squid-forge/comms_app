# Security and privacy

Secure Comms is an unaudited alpha. Use test identities and non-sensitive data.
The app pairs devices without accounts and encrypts peer content end to end.
Compare the full identity code over a trusted channel before sending anything.
Share pairing links only with the intended contact. Peer connections can use
relays, which can observe connection metadata such as IP addresses and timing.

## Temporary sessions

The app starts a temporary session with a fresh identity by default. **Settings
→ Saved session → End session** closes the local service and clears temporary
session data during normal shutdown. Opening an older saved profile is an
explicit choice and restores that profile's automatic-save behavior.

Temporary mode covers storage controlled by the app. OS swap, crash dumps,
browser storage, backups, and exported files have their own retention rules. A
forced shutdown can leave encrypted cache files. Anyone with access to an
unlocked device can see content available to that device.

## Receiving a file

The receiver sees the offer before the sender transmits the file body.

| Choice                    | Result                                                                                                         |
| ------------------------- | -------------------------------------------------------------------------------------------------------------- |
| **Open for this session** | Keeps up to 8 MiB per file in RAM until removal or session end.                                                |
| **Keep encrypted in app** | Stores the file in the encrypted session cache.                                                                |
| **Save to a file**        | Chooses a destination before approval where the platform supports it. The app verifies the file before saving. |
| **Decline**               | Rejects the offer before receiving file bytes.                                                                 |

Update both apps if an older peer cannot receive a file offer. The original file
remains available for saving when an inline preview is unsupported.

## Saving history

**Settings → Saved session** encrypts the identity and selected text history in
a device-bound checkpoint. To view that history, restore the checkpoint into an
authenticated local session. Restoring creates fresh session credentials and
requires pairing and verifying contacts again.

Each conversation retains up to 100 entries or 512 KiB of estimated history. A
dismissible notice offers a save action as the window fills. Save before earlier
messages are cleared if you need to keep them.

## Release limitations

The encryption protocol and local state handling still need independent review.
The 1 GB per-instance ceiling covers app memory used while sending, receiving,
caching, and loading user data. Standalone browser and framework process
overhead is reported separately. Native platform verification remains a release
criterion. See the [release status](../ISSUES.md). Follow the
[security policy](../SECURITY.md) to report a vulnerability privately.
