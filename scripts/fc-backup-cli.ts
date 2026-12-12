// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Backup command for the hosting platform (installed as /app/fc-backup).
 * Writes a consistent copy of the database at DB_PATH into `.backup-staging`
 * beside it while the app keeps running. The copy keeps the live database's
 * encryption. Exit 0 means the staged copy is complete; any other exit means
 * the backup failed and the staging folder holds no copy.
 */

import { backupDatabaseToStaging, resolveDbPath } from "../lib/encryption/platform-commands"

async function main() {
  await backupDatabaseToStaging(resolveDbPath())
  console.log(JSON.stringify({ ok: true }))
}

main().catch(err => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})
