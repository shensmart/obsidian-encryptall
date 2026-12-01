# 0.0.2 — Encryption integrity and recovery

- Introduce authenticated `ENCRYPTED:2:` archives (AES-256-GCM and PBKDF2-HMAC-SHA256 with explicit parameters).
- Bundle Markdown and exact attachment bytes in one archive; retain verified, fsynced encrypted recovery points before commits.
- Fix Buffer slicing, PKCS#7 byte lengths, attachment dimensions/aliases, ordinary and frontmatter links, duplicate references and path conflicts.
- Reject shared/missing attachments and embedded notes; serialize operations and detect concurrent edits.
- Isolate attachments before removal, verify the isolated bytes, and preserve unexpected updates for recovery.
- Keep temporary unlocks in memory; encrypt edits before saving and locking. Preserve drafts when sync conflicts or reference-context changes prevent committing.
- Recover v1 files into a separate directory without overwriting original ciphertext; support explicit SHA-256 and historical SHA-1 attachment derivation.
- Mark the plugin desktop-only, require Obsidian 1.5.0+, confirm new passwords, and make build/release artifacts consistent.

Plugin version 0.0.2 uses encryption format v2; these version numbers are independent. New ciphertext cannot be opened by the legacy plugin. Already damaged format-v1 attachments may need manual recovery from original ciphertext, trash or historical backups. Read README.md before migrating. Validate in a separate test vault before using important data.
