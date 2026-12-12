// SPDX-License-Identifier: AGPL-3.0-only

import { NextRequest } from "next/server"
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  beginKeyserverBoot,
  markKeyserverReady,
} from "@/lib/encryption/keyserver-boot-state"

vi.mock("@/lib/auth", () => ({
  auth: async (handler: (req: NextRequest & { auth: null }) => unknown) =>
    (req: NextRequest) => handler(Object.assign(req, { auth: null })),
}))

const { default: proxy, config } = await import("../../proxy")

const PREVIOUSLY_UNMATCHED = [
  "/login",
  "/denied",
  "/api/auth/session",
  "/api/setup/status",
  "/api/version",
  "/api/push/vapid-public-key",
  "/api/cron/reminders",
]

async function runProxy(pathname: string): Promise<Response> {
  const req = new NextRequest(`https://family.example.com${pathname}`)
  return (await proxy(req as never, {} as never)) as Response
}

describe("proxy while waiting for the key server", () => {
  afterEach(() => {
    markKeyserverReady()
  })

  it("serves the waiting page on /login instead of letting the page reach the database", async () => {
    beginKeyserverBoot()

    expect(unstable_doesMiddlewareMatch({ config, url: "/login" })).toBe(true)
    const response = await runProxy("/login")

    expect(response.status).toBe(503)
    expect(await response.text()).toMatch(/waiting for the key server/i)
  })

  it.each(PREVIOUSLY_UNMATCHED)("serves the waiting page on %s", async (pathname) => {
    beginKeyserverBoot()

    expect(unstable_doesMiddlewareMatch({ config, url: pathname })).toBe(true)
    expect((await runProxy(pathname)).status).toBe(503)
  })

  it.each(PREVIOUSLY_UNMATCHED)(
    "lets %s through without a session redirect once the keys are ready",
    async (pathname) => {
      markKeyserverReady()

      const response = await runProxy(pathname)

      expect(response.status).toBe(200)
      expect(response.headers.get("x-middleware-next")).toBe("1")
    },
  )

  it.each(["/api/health", "/api/restore/upload", "/mail-probe"])(
    "leaves %s outside the proxy",
    (pathname) => {
      expect(unstable_doesMiddlewareMatch({ config, url: pathname })).toBe(false)
    },
  )
})
