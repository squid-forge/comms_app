# Security and privacy

Use test identities and non-sensitive data while Secure Comms is an alpha.
Independent review of the encryption protocol and local state handling is open.

## Pairing and relays

The app pairs devices without accounts and encrypts content between peers. Share
each one-use pairing link only with the intended contact. Compare the full,
case-sensitive identity code over a separate trusted channel before verifying
the contact. Relays can observe connection metadata such as IP addresses and
timing.

## Temporary sessions

The app starts a temporary session with a fresh identity by default. In
**Settings → Saved session**, choose **End session** to shut down the local
service and clear app-managed temporary session data. Opening an older profile
restores that profile's automatic-save behavior.

Temporary mode covers storage controlled by the app. OS swap, crash dumps,
browser storage, backups, and exported files have their own retention rules. A
forced shutdown can leave encrypted cache files. Anyone with access to an
unlocked device can see content available to that device.

## Receiving a file

The receiver sees the offer before the sender transmits the file body.

| Choice                    | Result                                                                                  |
| ------------------------- | --------------------------------------------------------------------------------------- |
| **Open for this session** | Holds completed files of up to 8 MiB each in RAM until removal or session end.          |
| **Keep encrypted in app** | Stores the file in the encrypted session cache.                                         |
| **Save to a file…**       | Lets you choose a destination before approval. The app verifies the file before saving. |
| **Decline**               | Rejects the offer before receiving file bytes.                                          |

Choosing a destination before approval requires a temporary session and either
the Android app or a browser with a Save As picker. Update both apps if an older
peer cannot receive a file offer. You can still save the original when its
format lacks an inline preview. After export, the destination's storage and
backup rules apply to that copy.

## Saving history

**Settings → Saved session** encrypts the identity, contact list, and selected
text history in a device-bound checkpoint. The settings panel can display saved
history for the current identity. To view a checkpoint from a new identity,
restore it at startup. Restoring creates fresh session credentials and requires
pairing and verifying contacts again.

Each conversation retains up to 100 entries and at most 512 KiB of estimated
history. The app removes the oldest entries when either limit is exceeded. A
dismissible notice offers a save action as the window fills.

## Release limitations

See the [release status](../ISSUES.md) for platform test coverage and open
security work. Follow the [security policy](../SECURITY.md) to report a
vulnerability privately.
