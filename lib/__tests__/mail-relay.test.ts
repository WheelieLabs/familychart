// SPDX-License-Identifier: AGPL-3.0-only

import Database from "better-sqlite3-multiple-ciphers"
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { sendOutboundEmail } from "@/lib/email-send"
import { logger } from "@/lib/logger"
import { drainMailRelayQueue, sendViaMailRelay, startMailRelayDrainer } from "@/lib/mail-relay"
import {
  SETTING_EMAIL_SMTP_HOST,
  SETTING_EMAIL_SMTP_PASSWORD,
  SETTING_EMAIL_SMTP_PORT,
  SETTING_EMAIL_SMTP_TLS,
} from "@/lib/settings/registry"

const smtpSendMail = vi.hoisted(() => vi.fn().mockResolvedValue({}))
vi.mock("nodemailer", () => ({
  default: { createTransport: () => ({ sendMail: smtpSendMail }) },
}))

const HOUR = 60 * 60 * 1000
const RELAY_URL = "https://mail.wheelielabs.com.au/send"
const TOKEN = "relay-token-abc123"
const ADDRESS = "familychart@wheelielabs.com.au"

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  })
}

describe("outbound mail through the platform relay", () => {
  const originalEnv = { ...process.env }
  let dataDir: string
  let db: Database.Database
  let logged: unknown[]

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "fc-relay-"))
    process.env.DB_PATH = join(dataDir, "familychart.db")
    process.env.FC_PLATFORM_PROFILE = "managed"
    process.env.HOST_ID = "acme"
    process.env.FC_MAIL_RELAY_ADDRESS = ADDRESS
    process.env.FC_MAIL_RELAY_TOKEN = TOKEN
    delete process.env.FC_GRAPH_MAIL_TENANT_ID
    delete process.env.FC_GRAPH_MAIL_CLIENT_ID
    delete process.env.FC_GRAPH_MAIL_CLIENT_SECRET
    db = new Database(":memory:")
    logged = []
    for (const level of ["info", "warn", "error", "audit"] as const) {
      vi.spyOn(logger, level).mockImplementation((...args: unknown[]) => {
        logged.push(args)
      })
    }
  })

  afterEach(() => {
    Object.keys(process.env).forEach((k) => delete process.env[k])
    Object.assign(process.env, originalEnv)
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    db.close()
    rmSync(dataDir, { recursive: true, force: true })
  })

  it("posts the message to the relay with the bearer token and the relay sender address", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(202, { ok: true }))
    vi.stubGlobal("fetch", fetchMock)

    const result = await sendOutboundEmail(db, {
      to: "nan@example.com",
      subject: "Your invite",
      text: "Hello",
      html: "<p>Hello</p>",
    })

    expect(result).toEqual({ ok: true })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe(RELAY_URL)
    expect(init.method).toBe("POST")
    expect(new Headers(init.headers).get("Authorization")).toBe(`Bearer ${TOKEN}`)
    expect(JSON.parse(String(init.body))).toEqual({
      from: ADDRESS,
      to: "nan@example.com",
      subject: "Your invite",
      html: "<p>Hello</p>",
    })
    expect(JSON.stringify(logged)).not.toContain(TOKEN)
  })

  it("includes cc in the relay JSON when the caller set one", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(202, { ok: true }))
    vi.stubGlobal("fetch", fetchMock)

    const result = await sendOutboundEmail(db, {
      to: "nan@example.com",
      cc: "sharer@example.com",
      subject: "Your link",
      text: "Hello",
      html: "<p>Hello</p>",
    })

    expect(result).toEqual({ ok: true })
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(JSON.parse(String(init.body))).toEqual({
      from: ADDRESS,
      to: "nan@example.com",
      cc: "sharer@example.com",
      subject: "Your link",
      html: "<p>Hello</p>",
    })
  })

  it("omits cc from the relay JSON when the caller did not set one", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(202, { ok: true }))
    vi.stubGlobal("fetch", fetchMock)

    await sendOutboundEmail(db, {
      to: "nan@example.com",
      subject: "Your link",
      text: "Hello",
      html: "<p>Hello</p>",
    })

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    const body = JSON.parse(String(init.body)) as Record<string, unknown>
    expect(body).not.toHaveProperty("cc")
  })

  it("does not queue a relay 400 for a bad Cc, and never writes the token", async () => {
    const relay = vi.fn().mockResolvedValue(jsonResponse(400, { error: "cc must be one mailbox" }))
    vi.stubGlobal("fetch", relay)

    const result = await sendOutboundEmail(db, {
      to: "nan@example.com",
      cc: "Ada <ada@example.com>",
      subject: "S",
      text: "T",
    })

    expect(result.ok).toBe(false)
    const queued = readFileSync(join(dataDir, "mail-relay-queue.json"), "utf8")
    expect(queued).toBe("[]")
    expect(queued).not.toContain(TOKEN)
    expect(JSON.stringify(logged)).not.toContain(TOKEN)

    await drainMailRelayQueue({ fetch: relay, now: () => Date.now() + HOUR })
    expect(relay).toHaveBeenCalledTimes(1)
  })

  it("keeps a caller-supplied cc on a queued message and never stores the token", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")))

    const result = await sendOutboundEmail(db, {
      to: "nan@example.com",
      cc: "sharer@example.com",
      subject: "S",
      text: "T",
    })
    expect(result).toEqual({ ok: true, queued: true })

    const queued = readFileSync(join(dataDir, "mail-relay-queue.json"), "utf8")
    expect(queued).toContain("sharer@example.com")
    expect(queued).not.toContain(TOKEN)
    expect(JSON.stringify(logged)).not.toContain(TOKEN)

    const relay = vi.fn().mockResolvedValue(jsonResponse(202, { ok: true }))
    await drainMailRelayQueue({ fetch: relay, now: () => Date.now() + HOUR })
    const [, init] = relay.mock.calls[0] as [string, RequestInit]
    expect(JSON.parse(String(init.body)).cc).toBe("sharer@example.com")
    expect(new Headers(init.headers).get("Authorization")).toBe(`Bearer ${TOKEN}`)
  })

  it("sends an escaped HTML body when the caller only has text", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(202, { ok: true }))
    vi.stubGlobal("fetch", fetchMock)

    await sendOutboundEmail(db, {
      to: "nan@example.com",
      subject: "Reminder",
      text: "Line one & <two>\nLine three",
    })

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(JSON.parse(String(init.body)).html).toBe(
      "<p>Line one &amp; &lt;two&gt;<br>\nLine three</p>",
    )
  })

  it.each([400, 401, 403])("reports a %i from the relay as a failed send", async (status) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(status, { error: "Unauthorized" })))

    const result = await sendOutboundEmail(db, { to: "nan@example.com", subject: "S", text: "T" })

    expect(result.ok).toBe(false)
    expect(JSON.stringify(result)).not.toContain(TOKEN)
    expect(JSON.stringify(logged)).not.toContain(TOKEN)
  })

  it.each([
    { relay: "the platform relay", address: ADDRESS, waits: [30, 60, 120, 240, 480, 960, 1920, 3600, 3600] },
    { relay: "a relay base URL", address: "https://relay.example.invalid", waits: [1, 2, 4, 4] },
  ])("backs off exponentially, up to a cap, while $relay is unreachable", async ({ address, waits }) => {
    process.env.FC_MAIL_RELAY_ADDRESS = address
    const unreachable = vi.fn().mockRejectedValue(new TypeError("fetch failed"))
    let clock = Date.now()
    const deps = { fetch: unreachable, now: () => clock }
    await sendViaMailRelay({ to: "nan@example.com", subject: "Held", text: "T" }, deps)

    for (const seconds of waits) {
      const attempts = unreachable.mock.calls.length
      clock += seconds * 1000 - 1
      await drainMailRelayQueue(deps)
      expect(unreachable, `early, before ${seconds}s`).toHaveBeenCalledTimes(attempts)
      clock += 1
      await drainMailRelayQueue(deps)
      expect(unreachable, `due after ${seconds}s`).toHaveBeenCalledTimes(attempts + 1)
    }
  })

  it.each([
    { relay: "the platform relay", address: ADDRESS, pollMs: 30_000 },
    { relay: "a relay base URL", address: "https://relay.example.invalid", pollMs: 1_000 },
  ])("polls the queue every $pollMs ms for $relay", async ({ address, pollMs }) => {
    process.env.FC_MAIL_RELAY_ADDRESS = address
    const sleep = vi.fn(() => new Promise<void>(() => {}))

    const drainer = startMailRelayDrainer({ sleep })

    await vi.waitFor(() => expect(sleep).toHaveBeenCalledWith(pollMs))
    drainer.stop()
  })

  it("queues mail while the relay is unreachable and delivers it once the relay accepts it", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")))

    const result = await sendOutboundEmail(db, { to: "nan@example.com", subject: "S", text: "T" })
    expect(result).toEqual({ ok: true, queued: true })

    const relay = vi.fn().mockResolvedValue(jsonResponse(202, { ok: true }))
    await drainMailRelayQueue({ fetch: relay, now: () => Date.now() + HOUR })
    await drainMailRelayQueue({ fetch: relay, now: () => Date.now() + 2 * HOUR })

    expect(relay).toHaveBeenCalledTimes(1)
    const [url, init] = relay.mock.calls[0] as [string, RequestInit]
    expect(url).toBe(RELAY_URL)
    expect(JSON.parse(String(init.body))).toMatchObject({ from: ADDRESS, to: "nan@example.com" })
  })

  it("waits out a 429 Retry-After and retries with the token in the environment at that time", async () => {
    const start = Date.now()
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse(429, { error: "Rate limit exceeded", retryable: true }, { "Retry-After": "600" }),
      ),
    )

    const result = await sendOutboundEmail(db, { to: "nan@example.com", subject: "S", text: "T" })
    expect(result).toEqual({ ok: true, queued: true })
    for (const name of readdirSync(dataDir)) {
      expect(readFileSync(join(dataDir, name), "utf8")).not.toContain(TOKEN)
    }

    process.env.FC_MAIL_RELAY_TOKEN = "regenerated-token"
    const relay = vi.fn().mockResolvedValue(jsonResponse(202, { ok: true }))
    await drainMailRelayQueue({ fetch: relay, now: () => start + 5 * 60_000 })
    expect(relay).not.toHaveBeenCalled()

    await drainMailRelayQueue({ fetch: relay, now: () => start + 11 * 60_000 })
    expect(relay).toHaveBeenCalledTimes(1)
    const [, init] = relay.mock.calls[0] as [string, RequestInit]
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer regenerated-token")
  })

  it("retries a 502 the relay marks retryable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse(502, { error: "Mail was not sent", retryable: true })),
    )

    const result = await sendOutboundEmail(db, { to: "nan@example.com", subject: "S", text: "T" })
    expect(result).toEqual({ ok: true, queued: true })

    const relay = vi.fn().mockResolvedValue(jsonResponse(202, { ok: true }))
    await drainMailRelayQueue({ fetch: relay, now: () => Date.now() + HOUR })
    expect(relay).toHaveBeenCalledTimes(1)
  })

  it("fails a 502 the relay marks not retryable instead of queueing it", async () => {
    const relay = vi.fn().mockResolvedValue(jsonResponse(502, { error: "Mail was not sent", retryable: false }))
    vi.stubGlobal("fetch", relay)

    const result = await sendOutboundEmail(db, { to: "nan@example.com", subject: "S", text: "T" })
    expect(result.ok).toBe(false)

    await drainMailRelayQueue({ fetch: relay, now: () => Date.now() + HOUR })
    expect(relay).toHaveBeenCalledTimes(1)
  })

  it("still delivers queued mail after a fresh process start", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")))
    await sendOutboundEmail(db, { to: "nan@example.com", subject: "After restart", text: "T" })

    vi.resetModules()
    const fresh = await import("@/lib/mail-relay")
    const relay = vi.fn().mockResolvedValue(jsonResponse(202, { ok: true }))
    const outcome = await fresh.drainMailRelayQueue({ fetch: relay, now: () => Date.now() + HOUR })

    expect(outcome.delivered).toBe(1)
    const [, init] = relay.mock.calls[0] as [string, RequestInit]
    expect(JSON.parse(String(init.body)).subject).toBe("After restart")
  })

  it("drops a queued message the relay later rejects with 401 rather than retrying it forever", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")))
    await sendOutboundEmail(db, { to: "nan@example.com", subject: "S", text: "T" })

    const relay = vi.fn().mockResolvedValue(jsonResponse(401, { error: "Unauthorized" }))
    const first = await drainMailRelayQueue({ fetch: relay, now: () => Date.now() + HOUR })
    const later = await drainMailRelayQueue({ fetch: relay, now: () => Date.now() + 48 * HOUR })

    expect(first).toEqual({ delivered: 0, failed: 1, deferred: 0 })
    expect(later).toEqual({ delivered: 0, failed: 0, deferred: 0 })
    expect(relay).toHaveBeenCalledTimes(1)
  })

  it("delivers queued mail from the background drainer, retrying between sleeps", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")))
    await sendOutboundEmail(db, { to: "nan@example.com", subject: "S", text: "T" })

    const relay = vi.fn()
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValue(jsonResponse(202, { ok: true }))
    let clock = Date.now() + HOUR
    const sleep = vi.fn(async (ms: number) => {
      clock += ms
      await new Promise((resolve) => setTimeout(resolve, 1))
    })
    const drainer = startMailRelayDrainer({ fetch: relay, now: () => clock, sleep })

    await vi.waitFor(() => expect(relay).toHaveBeenCalledTimes(2))
    drainer.stop()
    const after = await drainMailRelayQueue({ fetch: relay, now: () => clock + 48 * HOUR })
    expect(after).toEqual({ delivered: 0, failed: 0, deferred: 0 })
  })

  it("uses the relay rather than Graph when both are configured", async () => {
    process.env.FC_GRAPH_MAIL_TENANT_ID = "t"
    process.env.FC_GRAPH_MAIL_CLIENT_ID = "c"
    process.env.FC_GRAPH_MAIL_CLIENT_SECRET = "s"
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(202, { ok: true }))
    vi.stubGlobal("fetch", fetchMock)

    await sendOutboundEmail(db, { to: "nan@example.com", subject: "S", text: "T" })

    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([RELAY_URL])
  })

  describe("with relay settings absent", () => {
    beforeEach(() => {
      delete process.env.FC_MAIL_RELAY_ADDRESS
      delete process.env.FC_MAIL_RELAY_TOKEN
    })

    it("still sends managed mail through Graph as the instance mailbox", async () => {
      process.env.FC_GRAPH_MAIL_TENANT_ID = "t"
      process.env.FC_GRAPH_MAIL_CLIENT_ID = "c"
      process.env.FC_GRAPH_MAIL_CLIENT_SECRET = "s"
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(jsonResponse(200, { access_token: "graph-token", expires_in: 3600 }))
        .mockResolvedValueOnce(new Response(null, { status: 202 }))
      vi.stubGlobal("fetch", fetchMock)

      const result = await sendOutboundEmail(db, {
        to: "nan@example.com",
        cc: "sharer@example.com",
        subject: "S",
        text: "T",
      })

      expect(result).toEqual({ ok: true })
      expect(String(fetchMock.mock.calls[1]?.[0])).toBe(
        "https://graph.microsoft.com/v1.0/users/acme%40familychart.app/sendMail",
      )
      const graphBody = JSON.parse(String((fetchMock.mock.calls[1] as [string, RequestInit])[1].body))
      expect(graphBody.message.ccRecipients).toEqual([{ emailAddress: { address: "sharer@example.com" } }])
      expect(readdirSync(dataDir)).toEqual([])
    })

    it("sends managed Graph mail with no Cc when the caller did not set one", async () => {
      process.env.FC_GRAPH_MAIL_TENANT_ID = "t"
      process.env.FC_GRAPH_MAIL_CLIENT_ID = "c"
      process.env.FC_GRAPH_MAIL_CLIENT_SECRET = "s"
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(jsonResponse(200, { access_token: "graph-token", expires_in: 3600 }))
        .mockResolvedValueOnce(new Response(null, { status: 202 }))
      vi.stubGlobal("fetch", fetchMock)

      await sendOutboundEmail(db, { to: "nan@example.com", subject: "S", text: "T" })

      const sendCall = fetchMock.mock.calls.find(([url]) => String(url).includes("/sendMail"))
      const graphBody = JSON.parse(String((sendCall as [string, RequestInit])[1].body))
      expect(graphBody.message).not.toHaveProperty("ccRecipients")
    })

    it("still sends self-hosted mail through SMTP", async () => {
      delete process.env.FC_PLATFORM_PROFILE
      const fetchMock = vi.fn()
      vi.stubGlobal("fetch", fetchMock)
      const smtpDb = new Database(":memory:")
      smtpDb.exec("CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)")
      const insert = smtpDb.prepare("INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)")
      insert.run(SETTING_EMAIL_SMTP_HOST, "smtp.example.com", Date.now())
      insert.run(SETTING_EMAIL_SMTP_PORT, "587", Date.now())
      insert.run(SETTING_EMAIL_SMTP_TLS, "true", Date.now())
      insert.run(SETTING_EMAIL_SMTP_PASSWORD, "secret", Date.now())

      const result = await sendOutboundEmail(smtpDb, {
        to: "nan@example.com",
        cc: "sharer@example.com",
        subject: "S",
        text: "T",
      })
      smtpDb.close()

      expect(result).toEqual({ ok: true })
      expect(smtpSendMail).toHaveBeenCalledWith(
        expect.objectContaining({ to: "nan@example.com", cc: "sharer@example.com", text: "T" }),
      )
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it("sends self-hosted SMTP mail with no Cc when the caller did not set one", async () => {
      delete process.env.FC_PLATFORM_PROFILE
      smtpSendMail.mockClear()
      const smtpDb = new Database(":memory:")
      smtpDb.exec("CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)")
      const insert = smtpDb.prepare("INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)")
      insert.run(SETTING_EMAIL_SMTP_HOST, "smtp.example.com", Date.now())
      insert.run(SETTING_EMAIL_SMTP_PORT, "587", Date.now())
      insert.run(SETTING_EMAIL_SMTP_TLS, "true", Date.now())
      insert.run(SETTING_EMAIL_SMTP_PASSWORD, "secret", Date.now())

      await sendOutboundEmail(smtpDb, { to: "nan@example.com", subject: "S", text: "T" })
      smtpDb.close()

      const sent = smtpSendMail.mock.calls.at(-1)?.[0] as { cc?: string }
      expect(sent.cc).toBeUndefined()
    })
  })
})
