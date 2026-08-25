# Security policy

## Support status

Comms App is alpha software. No version is currently approved for production,
emergency, or safety-critical use. Known design and verification gaps are
tracked in [issues.md](issues.md).

## Reporting a vulnerability

Do not publish an exploitable report or sensitive data in a public issue. Use
the repository's private vulnerability-reporting or security-advisory feature
when available. Otherwise, contact the repository owner privately before sharing
details.

Include the affected revision, platform, impact, and the smallest safe
reproduction. Replace real identities, pairing links, keys, profile files,
message content, local usernames, and absolute paths with test values. State
whether the issue is already being exploited or requires coordinated handling.

Maintainers should acknowledge reports privately, reproduce them on an isolated
test profile, agree on disclosure timing, and publish a fix and affected-version
statement when evidence is sufficient. This project does not promise a response
or remediation deadline.

## Security boundaries

The application is designed to protect data between uncompromised endpoints. It
cannot protect plaintext after export or against a compromised operating system,
malicious accessibility software, screen capture outside the app, or traffic
analysis by a relay. The protocol does not yet provide reviewed forward secrecy,
ongoing key rotation, rollback resistance, or provable erasure.

Never use live secrets in tests or diagnostics. Run `./run.sh verify` and
`./run.sh audit` before proposing a security change, and include relevant
platform evidence without weakening or bypassing a failing gate.
