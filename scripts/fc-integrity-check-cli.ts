// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Integrity-check command for the hosting platform (installed as /app/fc-integrity-check).
 * Opens the database at DB_PATH with the app's own key handling and runs
 * PRAGMA integrity_check. Exit 0 means it passed; any other exit means it failed.
 * The platform reads only the exit status.
 */

import { databasePassesIntegrityCheck, resolveDbPath } from "../lib/encryption/platform-commands"

async function main() {
  const ok = await databasePassesIntegrityCheck(resolveDbPath())
  if (!ok) {
    console.error("integrity_check failed")
    process.exit(1)
  }
  console.log(JSON.stringify({ ok: true }))
}

main().catch(err => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})
