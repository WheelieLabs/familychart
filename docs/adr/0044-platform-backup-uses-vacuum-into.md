# ADR-0044: The platform backup command copies the database with `VACUUM INTO`

**Status:** Accepted (decided 2026-11-23)

## Context

The hosting platform backs up an Instance by running the app's backup command inside the running container and archiving whatever it leaves in `<data mount>/.backup-staging`. The platform does not stop the container and does not copy the live database or its WAL files. The command must therefore produce a consistent copy while the app keeps writing, in every encryption mode ([ADR-0003](0003-database-encryption-modes.md)), and a failure must not look like a success.

The command runs as a separate process, so it cannot reuse the app's in-memory key. It sees the same container environment the app booted from.

SQLite's online backup API was the first choice. Through `better-sqlite3-multiple-ciphers` it does not work for an encrypted database: `db.backup()` opens the target itself, so no key can be set on it, and SQLite3 Multiple Ciphers refuses a backup between a keyed source and an unkeyed target ("backup is not supported with incompatible source and target databases"). Passing the key in a URI filename does not help: URI filenames are not enabled, so the driver creates a file literally named after the URI, key included.

## Decision

- `/app/fc-backup` opens the live database read-only on its own connection, acquiring the key with the same code the app uses at boot (`acquireDbKey`: `none`, `env` from `FC_DB_KEY`, `keyserver` by unwrapping `DB_WRAPPED_KEY`). It then runs `VACUUM INTO` to write a partial file in the staging folder. `VACUUM INTO` reads inside one read transaction, so the copy is a single committed snapshot; in WAL mode it neither blocks nor is blocked by the app's writer. SQLite3 Multiple Ciphers writes the copy under the source's cipher and key, so an encrypted database stays encrypted.
- The staging folder is `path.join(dirname(DB_PATH), ".backup-staging")`. It is `/app/data/.backup-staging` in the image, and a `DB_PATH` override still stages beside the database. The copy keeps the database's file name.
- Each run empties the staging folder first. The copy is written as `<name>.partial` and renamed only after `VACUUM INTO` succeeds. A failed run exits non-zero and leaves the folder empty, which the platform also treats as a failed backup.
- `/app/fc-integrity-check` opens the database the same way and exits 0 only when `PRAGMA integrity_check` returns a single `ok`. A database that cannot be opened or read (missing file, wrong key, corrupted pages) exits non-zero.
- In `keyserver` mode the commands retry an unreachable key server twice (about three seconds) and then exit non-zero. App boot waits for the key server indefinitely, but a one-shot command that hung would stall the platform's backup or restore. A rejected unwrap fails at once, as it does at boot.
- Both commands are esbuild bundles with a `#!/usr/bin/env node` banner, installed executable at those paths, because the platform's argv cannot start with `node`. They print a one-line result and never print the key; the platform reads only the exit status.
- The command copies the database only. Uploads are outside the backup command's contract.

## Considered options

- **Online backup API through the driver.** Rejected: refused for encrypted databases, as above.
- **A hot copy of the database, `-wal` and `-shm` files.** Rejected: not consistent while the app writes, and the platform contract rules it out.
- **Export-and-copy as `fc-db-convert` does (schema plus rows).** Rejected: slower, re-creates rather than copies the database, and drops anything the copy routine does not know about.
- **Stopping the app or asking it to back itself up over HTTP.** Rejected: the platform must not stop the container, and an HTTP route would be new request handling for an operator task.

## Consequences

- A backup is a vacuumed copy: free pages are dropped, so it can be smaller than the live file. The content and the encryption are the same.
- The copy needs free space on the data mount roughly the size of the live database.
- If a later driver build supports keyed backup targets, the online backup API could replace `VACUUM INTO` without changing the command's contract.
