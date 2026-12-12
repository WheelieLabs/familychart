// SPDX-License-Identifier: AGPL-3.0-only

import { mkdtempSync, rmSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { isWaitingForKeyserver } from "@/lib/encryption/keyserver-boot-state"
import { keyserverWaitResponse } from "@/lib/encryption/keyserver-wait-response"

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  } as Response
}

describe("keyserver boot", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "fc-keyserver-boot-"))
  const originalEnv = { ...process.env }

  beforeAll(() => {
    process.env.NEXT_RUNTIME = "nodejs"
    process.env.FC_ENCRYPTION_MODE = "keyserver"
    process.env.DB_PATH = join(dataDir, "familychart.db")
    process.env.DB_WRAPPED_KEY = "wrapped-db"
    process.env.FILE_WRAPPED_KEY = "wrapped-file"
    process.env.DB_KEY_SERVER_URL = "https://keys.example.com"
    process.env.DB_KS_TOKEN = "token"
    process.env.DB_KS_CUSTOMER_ID = "customer"
    delete process.env.CRON_MODE
  })

  afterAll(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    Object.keys(process.env).forEach((key) => delete process.env[key])
    Object.assign(process.env, originalEnv)
    rmSync(dataDir, { recursive: true, force: true })
  })

  it("exits the process instead of serving the waiting page on a hard rejection", async () => {
    const exit = vi.spyOn(process, "exit").mockImplementation(((code: number) => {
      throw new Error(`process.exit:${code}`)
    }) as typeof process.exit)
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(401, "rejected")))
    const { register } = await import("../../instrumentation")

    try {
      await expect(register()).rejects.toThrow("process.exit:1")
      expect(exit).toHaveBeenCalledWith(1)
      expect(isWaitingForKeyserver()).toBe(false)
      expect(keyserverWaitResponse()).toBeNull()
    } finally {
      exit.mockRestore()
    }
  })

  it("exits when a rejection arrives after the process has started waiting", async () => {
    vi.useFakeTimers()
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never)
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(503, "busy"))
      .mockResolvedValueOnce(jsonResponse(401, "rejected"))
    vi.stubGlobal("fetch", fetcher)

    const { register } = await import("../../instrumentation")
    try {
      await register()

      expect(isWaitingForKeyserver()).toBe(true)
      expect(keyserverWaitResponse()?.status).toBe(503)
      expect(exit).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(1000)
      await vi.waitFor(() => {
        expect(exit).toHaveBeenCalledWith(1)
      })
      expect(isWaitingForKeyserver()).toBe(false)
      expect(fetcher).toHaveBeenCalledTimes(2)
    } finally {
      exit.mockRestore()
    }
  })

  it("serves 503 while the file key retries, then becomes ready without a restart", async () => {
    vi.useFakeTimers()
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { passphrase: "db-passphrase" }))
      .mockResolvedValueOnce(jsonResponse(503, "busy"))
      .mockResolvedValueOnce(jsonResponse(200, { passphrase: "file-passphrase" }))
    vi.stubGlobal("fetch", fetcher)

    const { register } = await import("../../instrumentation")
    await register()

    expect(isWaitingForKeyserver()).toBe(true)
    expect(keyserverWaitResponse()?.status).toBe(503)

    await vi.advanceTimersByTimeAsync(1000)
    await vi.waitFor(() => {
      expect(isWaitingForKeyserver()).toBe(false)
    })
    expect(fetcher).toHaveBeenCalledTimes(3)
  })
})
