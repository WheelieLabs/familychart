// SPDX-License-Identifier: AGPL-3.0-only

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"
import { execFile, execFileSync } from "node:child_process"
import fs from "node:fs"
import https from "node:https"
import type { AddressInfo } from "node:net"
import os from "node:os"
import path from "node:path"
import Database from "better-sqlite3-multiple-ciphers"
import { openDatabase } from "@/lib/encryption/convert"

const REPO_ROOT = path.resolve(__dirname, "../..")
const TSX = path.join(REPO_ROOT, "node_modules/.bin/tsx")
const INTEGRITY_CHECK = path.join(REPO_ROOT, "scripts/fc-integrity-check-cli.ts")
const BACKUP = path.join(REPO_ROOT, "scripts/fc-backup-cli.ts")

const CLI_TIMEOUT_MS = 30_000

type CommandEnv = Record<string, string>

/** Runs a command with only the given environment (plus PATH) and resolves to its exit status. */
function runCommand(script: string, env: CommandEnv): Promise<number> {
  const childEnv: NodeJS.ProcessEnv = { NODE_ENV: "test", PATH: process.env.PATH ?? "", ...env }
  return new Promise((resolve) => {
    execFile(
      TSX,
      [script],
      { cwd: REPO_ROOT, env: childEnv, timeout: CLI_TIMEOUT_MS },
      (err) => {
        if (!err) return resolve(0)
        resolve(typeof err.code === "number" ? err.code : -1)
      },
    )
  })
}

const tempDirs: string[] = []

function tempDataDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fc-platform-cmd-"))
  tempDirs.push(dir)
  return dir
}

function createPlainDb(filePath: string): void {
  const db = new Database(filePath)
  db.pragma("journal_mode = WAL")
  db.exec(`
    CREATE TABLE sample (id INTEGER PRIMARY KEY, label TEXT NOT NULL);
    INSERT INTO sample (label) VALUES ('hello');
  `)
  db.close()
}

const TEST_KEY = "aa".repeat(32)
const OTHER_KEY = "bb".repeat(32)

function createEncryptedDb(filePath: string, passphrase: string): void {
  const db = openDatabase({ filePath, encrypted: true, passphrase })
  db.exec(`
    CREATE TABLE sample (id INTEGER PRIMARY KEY, label TEXT NOT NULL);
    INSERT INTO sample (label) VALUES ('secret-marker');
  `)
  db.close()
}

/** Overwrite every page after the first with junk, leaving the header page readable. */
function corruptDb(filePath: string): void {
  const pageSize = 4096
  const bytes = fs.readFileSync(filePath)
  expect(bytes.length).toBeGreaterThan(pageSize)
  for (let i = pageSize; i < bytes.length; i++) bytes[i] = (i * 31) & 0xff
  fs.writeFileSync(filePath, bytes)
}

const KS_TOKEN = "test-unwrap-token"
const KS_CUSTOMER = "test-customer"
const KS_WRAPPED = "test-wrapped-key"
const KS_UNAVAILABLE_TOKEN = "token-for-an-unavailable-server"

/**
 * A local HTTPS key server that unwraps KS_WRAPPED to TEST_KEY for KS_TOKEN,
 * answers 503 for KS_UNAVAILABLE_TOKEN, and rejects anything else with 401.
 * The certificate is generated per run.
 */
function fakeKeyserverForSuite(): { envFor: (dbPath: string) => CommandEnv } {
  let server: https.Server
  let dir = ""
  let certPath = ""
  let url = ""

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "fc-fake-ks-"))
    const keyPath = path.join(dir, "key.pem")
    certPath = path.join(dir, "cert.pem")
    execFileSync("openssl", [
      "req", "-x509", "-nodes", "-days", "1",
      "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
      "-keyout", keyPath, "-out", certPath,
      "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost",
    ], { stdio: "ignore" })

    server = https.createServer(
      { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) },
      (req, res) => {
        let body = ""
        req.on("data", (chunk: Buffer) => (body += chunk.toString()))
        req.on("end", () => {
          const parsed = JSON.parse(body || "{}") as { customer_id?: string; wrapped_key?: string }
          const authorised =
            req.method === "POST" &&
            req.url === "/unwrap" &&
            req.headers.authorization === `Bearer ${KS_TOKEN}` &&
            parsed.customer_id === KS_CUSTOMER &&
            parsed.wrapped_key === KS_WRAPPED
          if (req.headers.authorization === `Bearer ${KS_UNAVAILABLE_TOKEN}`) {
            res.writeHead(503).end()
            return
          }
          res.writeHead(authorised ? 200 : 401, { "Content-Type": "application/json" })
          res.end(authorised ? JSON.stringify({ passphrase: TEST_KEY }) : "{}")
        })
      },
    )
    await new Promise<void>((resolve) => server.listen(0, resolve))
    url = `https://localhost:${(server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    fs.rmSync(dir, { recursive: true, force: true })
  })

  return {
    envFor: (dbPath) => ({
      DB_PATH: dbPath,
      FC_ENCRYPTION_MODE: "keyserver",
      DB_KEY_SERVER_URL: url,
      DB_KS_TOKEN: KS_TOKEN,
      DB_KS_CUSTOMER_ID: KS_CUSTOMER,
      DB_WRAPPED_KEY: KS_WRAPPED,
      NODE_EXTRA_CA_CERTS: certPath,
    }),
  }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe("integrity-check command", () => {
  it(
    "exits 0 for a good plaintext database in none mode",
    async () => {
      const dbPath = path.join(tempDataDir(), "familychart.db")
      createPlainDb(dbPath)

      const code = await runCommand(INTEGRITY_CHECK, { DB_PATH: dbPath, FC_ENCRYPTION_MODE: "none" })

      expect(code).toBe(0)
    },
    CLI_TIMEOUT_MS,
  )

  it(
    "exits non-zero for a deliberately corrupted plaintext database",
    async () => {
      const dbPath = path.join(tempDataDir(), "familychart.db")
      createPlainDb(dbPath)
      corruptDb(dbPath)

      const code = await runCommand(INTEGRITY_CHECK, { DB_PATH: dbPath, FC_ENCRYPTION_MODE: "none" })

      expect(code).not.toBe(0)
    },
    CLI_TIMEOUT_MS,
  )

  describe("env mode", () => {
    const envFor = (dbPath: string, key: string): CommandEnv => ({
      DB_PATH: dbPath,
      FC_ENCRYPTION_MODE: "env",
      FC_DB_KEY: key,
    })

    it(
      "exits 0 for a good encrypted database",
      async () => {
        const dbPath = path.join(tempDataDir(), "familychart.db")
        createEncryptedDb(dbPath, TEST_KEY)

        expect(await runCommand(INTEGRITY_CHECK, envFor(dbPath, TEST_KEY))).toBe(0)
      },
      CLI_TIMEOUT_MS,
    )

    it(
      "exits non-zero when FC_DB_KEY does not open the database",
      async () => {
        const dbPath = path.join(tempDataDir(), "familychart.db")
        createEncryptedDb(dbPath, TEST_KEY)

        expect(await runCommand(INTEGRITY_CHECK, envFor(dbPath, OTHER_KEY))).not.toBe(0)
      },
      CLI_TIMEOUT_MS,
    )

    it(
      "exits non-zero for a deliberately corrupted encrypted database",
      async () => {
        const dbPath = path.join(tempDataDir(), "familychart.db")
        createEncryptedDb(dbPath, TEST_KEY)
        corruptDb(dbPath)

        expect(await runCommand(INTEGRITY_CHECK, envFor(dbPath, TEST_KEY))).not.toBe(0)
      },
      CLI_TIMEOUT_MS,
    )
  })

  describe("keyserver mode", () => {
    const keyserver = fakeKeyserverForSuite()

    it(
      "exits 0 for a good encrypted database unwrapped through the key server",
      async () => {
        const dbPath = path.join(tempDataDir(), "familychart.db")
        createEncryptedDb(dbPath, TEST_KEY)

        expect(await runCommand(INTEGRITY_CHECK, keyserver.envFor(dbPath))).toBe(0)
      },
      CLI_TIMEOUT_MS,
    )

    it(
      "exits non-zero when the key server rejects the unwrap",
      async () => {
        const dbPath = path.join(tempDataDir(), "familychart.db")
        createEncryptedDb(dbPath, TEST_KEY)

        const env = { ...keyserver.envFor(dbPath), DB_KS_TOKEN: "wrong-token" }
        expect(await runCommand(INTEGRITY_CHECK, env)).not.toBe(0)
      },
      CLI_TIMEOUT_MS,
    )

    it(
      "gives up and exits 1 when the key server stays unavailable, rather than waiting forever",
      async () => {
        const dbPath = path.join(tempDataDir(), "familychart.db")
        createEncryptedDb(dbPath, TEST_KEY)

        const env = { ...keyserver.envFor(dbPath), DB_KS_TOKEN: KS_UNAVAILABLE_TOKEN }
        expect(await runCommand(INTEGRITY_CHECK, env)).toBe(1)
      },
      CLI_TIMEOUT_MS + 5_000,
    )
  })
})

function readLabels(filePath: string, passphrase: string | null): string[] {
  const db = openDatabase({ filePath, encrypted: passphrase !== null, passphrase, readonly: true })
  try {
    return (db.prepare("SELECT label FROM sample ORDER BY id").all() as { label: string }[]).map(
      (r) => r.label,
    )
  } finally {
    db.close()
  }
}

describe("backup command", () => {
  const keyserver = fakeKeyserverForSuite()

  it(
    "stages a copy of a plaintext database that passes the integrity check",
    async () => {
      const dataDir = tempDataDir()
      const dbPath = path.join(dataDir, "familychart.db")
      createPlainDb(dbPath)

      expect(await runCommand(BACKUP, { DB_PATH: dbPath, FC_ENCRYPTION_MODE: "none" })).toBe(0)

      const staged = path.join(dataDir, ".backup-staging", "familychart.db")
      expect(
        await runCommand(INTEGRITY_CHECK, { DB_PATH: staged, FC_ENCRYPTION_MODE: "none" }),
      ).toBe(0)
      expect(readLabels(staged, null)).toEqual(["hello"])
    },
    CLI_TIMEOUT_MS,
  )

  it(
    "copies the committed snapshot while the app holds the database open mid-write",
    async () => {
      const dataDir = tempDataDir()
      const dbPath = path.join(dataDir, "familychart.db")
      createEncryptedDb(dbPath, TEST_KEY)
      const app = openDatabase({ filePath: dbPath, encrypted: true, passphrase: TEST_KEY })
      try {
        app.prepare("INSERT INTO sample (label) VALUES ('committed')").run()
        app.exec("BEGIN IMMEDIATE")
        app.prepare("INSERT INTO sample (label) VALUES ('in-flight')").run()

        const env = { DB_PATH: dbPath, FC_ENCRYPTION_MODE: "env", FC_DB_KEY: TEST_KEY }
        expect(await runCommand(BACKUP, env)).toBe(0)

        app.exec("COMMIT")
      } finally {
        app.close()
      }

      const staged = path.join(dataDir, ".backup-staging", "familychart.db")
      expect(readLabels(staged, TEST_KEY)).toEqual(["secret-marker", "committed"])
      expect(readLabels(dbPath, TEST_KEY)).toEqual(["secret-marker", "committed", "in-flight"])
    },
    CLI_TIMEOUT_MS,
  )

  describe.each([
    { mode: "env", envFor: (dbPath: string): CommandEnv => ({ DB_PATH: dbPath, FC_ENCRYPTION_MODE: "env", FC_DB_KEY: TEST_KEY }) },
    { mode: "keyserver", envFor: (dbPath: string) => keyserver.envFor(dbPath) },
  ])("$mode mode", ({ envFor }) => {
    it(
      "stages a copy that stays encrypted and passes the integrity check",
      async () => {
        const dataDir = tempDataDir()
        const dbPath = path.join(dataDir, "familychart.db")
        createEncryptedDb(dbPath, TEST_KEY)

        expect(await runCommand(BACKUP, envFor(dbPath))).toBe(0)

        const staged = path.join(dataDir, ".backup-staging", "familychart.db")
        expect(fs.readFileSync(staged).includes("secret-marker")).toBe(false)
        expect(await runCommand(INTEGRITY_CHECK, envFor(staged))).toBe(0)
        expect(readLabels(staged, TEST_KEY)).toEqual(["secret-marker"])
      },
      CLI_TIMEOUT_MS,
    )
  })

  describe("failure", () => {
    function stagePreviousCopy(dataDir: string): string {
      const stagingDir = path.join(dataDir, ".backup-staging")
      fs.mkdirSync(stagingDir)
      const previous = path.join(stagingDir, "familychart.db")
      createPlainDb(previous)
      return stagingDir
    }

    it(
      "exits non-zero and leaves no staged copy when the database is missing",
      async () => {
        const dataDir = tempDataDir()
        const stagingDir = stagePreviousCopy(dataDir)

        const env = { DB_PATH: path.join(dataDir, "familychart.db"), FC_ENCRYPTION_MODE: "none" }
        expect(await runCommand(BACKUP, env)).not.toBe(0)

        expect(fs.readdirSync(stagingDir)).toEqual([])
        expect(fs.existsSync(path.join(dataDir, "familychart.db"))).toBe(false)
      },
      CLI_TIMEOUT_MS,
    )

    it(
      "exits non-zero and leaves no staged copy when the key does not open the database",
      async () => {
        const dataDir = tempDataDir()
        const dbPath = path.join(dataDir, "familychart.db")
        createEncryptedDb(dbPath, TEST_KEY)
        const stagingDir = stagePreviousCopy(dataDir)

        const env = { DB_PATH: dbPath, FC_ENCRYPTION_MODE: "env", FC_DB_KEY: OTHER_KEY }
        expect(await runCommand(BACKUP, env)).not.toBe(0)

        expect(fs.readdirSync(stagingDir)).toEqual([])
      },
      CLI_TIMEOUT_MS,
    )
  })
})
