// SPDX-License-Identifier: AGPL-3.0-only

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { POST } from "@/app/mail-probe/route"
import { drainMailRelayQueue } from "@/lib/mail-relay"

const TOKEN = "relay-token-abc123"
const RELAY = "http://host.docker.internal:9"

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  })
}

function probe(body: unknown): Request {
  return new Request("http://localhost/mail-probe", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })
}

describe("POST /mail-probe", () => {
  const originalEnv = { ...process.env }
  let dataDir: string

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "fc-mail-probe-"))
    process.env.DB_PATH = join(dataDir, "familychart.db")
    process.env.FC_MAIL_RELAY_ADDRESS = RELAY
    process.env.FC_MAIL_RELAY_TOKEN = TOKEN
  })

  afterEach(() => {
    Object.keys(process.env).forEach((key) => delete process.env[key])
    Object.assign(process.env, originalEnv)
    vi.unstubAllGlobals()
    vi.resetModules()
    rmSync(dataDir, { recursive: true, force: true })
  })

  it("returns 202 while the relay is down and later posts the message to the relay address", async () => {
    const start = Date.now()
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")))

    const res = await POST(
      probe({ to: "person@example.com", subject: "queue", html: "<p>queue</p>" }),
    )

    expect(res.status).toBe(202)
    const relay = vi.fn().mockResolvedValue(jsonResponse(202, { ok: true }))
    await drainMailRelayQueue({ fetch: relay, now: () => start + 10_000 })

    expect(relay).toHaveBeenCalledTimes(1)
    const [url, init] = relay.mock.calls[0] as [string, RequestInit]
    expect(url).toBe(`${RELAY}/send`)
    expect(new Headers(init.headers).get("Authorization")).toBe(`Bearer ${TOKEN}`)
    expect(JSON.parse(String(init.body))).toMatchObject({
      to: "person@example.com",
      subject: "queue",
      html: "<p>queue</p>",
    })
    expect(String(init.body)).not.toContain(TOKEN)
  })

  it("keeps a retryable 429 and delivers it once the relay accepts", async () => {
    const start = Date.now()
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse(429, { error: "Rate limit exceeded", retryable: true }, { "Retry-After": "1" }),
      ),
    )

    const res = await POST(
      probe({ to: "person@example.com", subject: "rate-limit", html: "<p>rate-limit</p>" }),
    )
    expect(res.status).toBe(202)

    const relay = vi.fn().mockResolvedValue(jsonResponse(202, { ok: true }))
    await drainMailRelayQueue({ fetch: relay, now: () => start + 10_000 })
    expect(relay).toHaveBeenCalledTimes(1)
    const [, init] = relay.mock.calls[0] as [string, RequestInit]
    expect(JSON.parse(String(init.body)).subject).toBe("rate-limit")
  })

  it("delivers a message queued before a restart", async () => {
    const start = Date.now()
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed")))
    const res = await POST(
      probe({ to: "person@example.com", subject: "restart", html: "<p>restart</p>" }),
    )
    expect(res.status).toBe(202)

    vi.resetModules()
    const fresh = await import("@/lib/mail-relay")
    const relay = vi.fn().mockResolvedValue(jsonResponse(202, { ok: true }))
    const outcome = await fresh.drainMailRelayQueue({ fetch: relay, now: () => start + 10_000 })

    expect(outcome.delivered).toBe(1)
    const [, init] = relay.mock.calls[0] as [string, RequestInit]
    expect(JSON.parse(String(init.body)).subject).toBe("restart")
  })

  it("is absent when the relay settings are not set", async () => {
    delete process.env.FC_MAIL_RELAY_ADDRESS
    delete process.env.FC_MAIL_RELAY_TOKEN
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)

    const res = await POST(
      probe({ to: "person@example.com", subject: "queue", html: "<p>queue</p>" }),
    )

    expect(res.status).toBe(404)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("is absent on an instance whose relay address is a mailbox", async () => {
    process.env.FC_MAIL_RELAY_ADDRESS = "familychart@example.invalid"
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)

    const res = await POST(probe({ to: "person@example.com", subject: "queue", html: "<p>queue</p>" }))

    expect(res.status).toBe(404)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("rejects a body that is not a message", async () => {
    const res = await POST(probe({ to: "person@example.com" }))
    expect(res.status).toBe(400)
  })
})
