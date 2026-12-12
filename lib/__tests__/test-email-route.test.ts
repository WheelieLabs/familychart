// SPDX-License-Identifier: AGPL-3.0-only

import Database from "better-sqlite3-multiple-ciphers"
import { mkdtempSync, rmSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { POST } from "@/app/api/app-settings/test-email/route"

vi.mock("@/lib/auth/auth-helpers", () => ({
  requireAdmin: vi.fn(async () => ({
    session: { user: { email: "admin@example.com" } },
    groups: ["local:admin"],
  })),
}))

let testDb: Database.Database

vi.mock("@/lib/db", () => ({
  getDb: () => testDb,
}))

describe("POST /api/app-settings/test-email", () => {
  const originalEnv = { ...process.env }
  let dataDir: string

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "fc-test-email-"))
    process.env.DB_PATH = join(dataDir, "familychart.db")
    process.env.FC_PLATFORM_PROFILE = "managed"
    process.env.FC_MAIL_RELAY_ADDRESS = "familychart@wheelielabs.com.au"
    process.env.FC_MAIL_RELAY_TOKEN = "relay-token"
    testDb = new Database(":memory:")
    testDb.exec(`
      CREATE TABLE audit_log (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        user_email  TEXT,
        action      TEXT NOT NULL,
        entity_type TEXT NOT NULL,
        entity_id   INTEGER,
        details     TEXT,
        created_at  DATETIME DEFAULT CURRENT_TIMESTAMP
      );
    `)
  })

  afterEach(() => {
    Object.keys(process.env).forEach((key) => delete process.env[key])
    Object.assign(process.env, originalEnv)
    vi.unstubAllGlobals()
    testDb.close()
    rmSync(dataDir, { recursive: true, force: true })
  })

  it("tells the operator a test message was not accepted yet when the relay only queued it", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")))

    const res = await POST(new Request("http://localhost/api/app-settings/test-email", { method: "POST" }))
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body).toEqual({
      ok: true,
      queued: true,
      to: "admin@example.com",
      message: "The mail relay has not accepted this message yet. It will be retried.",
    })
  })
})
