# Remote workspace (M4) — setup, trust model, limitations

## What it is
An SSH/SFTP workspace adapter behind the same WorkspaceAdapter contract as the
local fs: browse, open/edit/save (whole-file), conflict UX, and the journal —
per ssh connection, registered under its `wid` at connect time.

## Connection flow (M4(6) routes)
1. `POST /api/ssh/connect {wid, host, port, user, auth}` — auth is
   password | key(file) | ssh-agent.
2. Host-key verification happens during the handshake: the verifier consults
   `data/known-hosts.json` (SHA256:base64 pins, canonical `host:port` keys).
   - **first-use** → 409 + the fingerprint; the UI shows it for approval;
     approval re-posts with `approveFingerprint` (pinned, then connect proceeds).
   - **changed** → 409 hard reject with old+new fingerprints; re-pinning
     requires the CAS `expectedOld` (the pin the user SAW) — two-step confirm.
   - **match** → connect proceeds.
3. On success the connection registers its `wid → SftpWorkspaceAdapter` mapping;
   the fs routes (`?wid=` / body `wid`) route through it. Default `wid=local`.

## Trust model (planm4 §3 — read before deploying)
- The SSH connection runs with the **server's** privileges and whatever the
  logged-in SSH user may do remotely. It is NOT a sandbox.
- Credentials (passwords, key passphrases) live in the ConnectionManager's
  memory only — never logged, never persisted. The pin store is the only
  secret-derived data on disk (fingerprints, not keys).
- The known-hosts store is user-editable; deleting a pin = "forget this host".
- Non-loopback server binds: same posture as the terminal — the routes exist
  but remote hosts must be treated as trusted infrastructure.

## Save ladder (Q1 — applied verbatim)
`posix-rename@openssh.com` (probed once per connection) → plain rename (absent
target) → rename-over-existing → unlink+rename (`nonAtomic` flagged) → in-place
(`nonAtomic`). Temp files are `.wstmp-<ts>-<16hexB>` in the TARGET directory,
cleaned on every error path. Symlink targets are refused (409). Rename
replaces symlinks / breaks hard links — documented Q1 traps.

## Conflict detection
`expectedMtimeMs` (from the open/save base) vs the CURRENT remote stat —
**1-second SFTP mtime resolution**: seconds are compared, plus size. Never a
clock comparison. Drift → 409 → the standard Reload/Overwrite/Cancel UX.

## Limitations
- **Whole-file only** (≤30MB read cap; 413 above). Windowed reads deferred.
- **No live watch** — the tree is manual-refresh for ssh wids (M4b adds push).
- **No append mode** (Q1: OpenSSH ignores SSH_FXF_APPEND).
- rename may drop ACLs/xattrs/owner on some servers (Q1, documented).
- Tested against a fake SFTP (unit) — the real-OpenSSH matrix is NOT_RUN on
  hosts without a server (M4(9); run it on a box with sshd/docker).
