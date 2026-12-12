// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Database side of the hosting platform's backup and integrity-check commands.
 * Each runs as its own process beside the live app, so the key comes from the
 * container environment through the same acquisition the app uses at boot.
 */

import type Database from "better-sqlite3-multiple-ciphers"
import fs from "node:fs"
import path from "node:path"
import { acquireDbKey, getDbKey } from "./db-key"
import { openDatabase } from "./convert"
import { encryptionActive, getEncryptionMode } from "./mode"

export function resolveDbPath(): string {
  return process.env.DB_PATH || path.join(process.cwd(), "data", "familychart.db")
}

/**
 * App boot waits for the key server indefinitely. A one-shot command must exit
 * instead, so the platform sees a failure rather than a hung backup or restore.
 * Two retries wait about three seconds.
 */
const KEYSERVER_MAX_RETRIES = 2

/** Read-only, so these commands never create, migrate or write the live database. */
async function openLiveDatabase(dbPath: string): Promise<Database.Database> {
  await acquireDbKey({ maxRetries: KEYSERVER_MAX_RETRIES })
  const encrypted = encryptionActive(getEncryptionMode())
  return openDatabase({
    filePath: dbPath,
    encrypted,
    passphrase: encrypted ? getDbKey() : null,
    readonly: true,
  })
}

/** The platform archives whatever is here; it sits beside the database on the data mount. */
export function backupStagingDir(dbPath: string): string {
  return path.join(path.dirname(dbPath), ".backup-staging")
}

function emptyDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true })
  for (const entry of fs.readdirSync(dir)) {
    fs.rmSync(path.join(dir, entry), { recursive: true, force: true })
  }
}

/**
 * Write a consistent copy of the live database into the staging folder and
 * return its path. The staging folder is emptied first, so a failed run leaves
 * it empty rather than holding an older copy.
 *
 * `VACUUM INTO` runs inside one read transaction on a second connection, so the
 * copy is a single committed snapshot while the app keeps writing. The online
 * backup API is not usable here: SQLite3 Multiple Ciphers refuses it when the
 * target has no key, and the driver opens the target itself. `VACUUM INTO`
 * writes the copy under the source's cipher and key.
 */
export async function backupDatabaseToStaging(dbPath: string): Promise<string> {
  const stagingDir = backupStagingDir(dbPath)
  emptyDir(stagingDir)

  const target = path.join(stagingDir, path.basename(dbPath))
  const partial = `${target}.partial`
  const db = await openLiveDatabase(dbPath)
  try {
    db.prepare("VACUUM INTO ?").run(partial)
  } catch (err) {
    fs.rmSync(partial, { force: true })
    throw err
  } finally {
    db.close()
  }
  fs.renameSync(partial, target)
  return target
}

/** True only when `PRAGMA integrity_check` reports ok. Throws when the database cannot be read. */
export async function databasePassesIntegrityCheck(dbPath: string): Promise<boolean> {
  const db = await openLiveDatabase(dbPath)
  try {
    const rows = db.pragma("integrity_check", { simple: false }) as { integrity_check: string }[]
    return rows.length === 1 && rows[0]!.integrity_check === "ok"
  } finally {
    db.close()
  }
}
