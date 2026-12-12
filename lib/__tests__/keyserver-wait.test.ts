// SPDX-License-Identifier: AGPL-3.0-only

import { afterEach, describe, expect, it } from "vitest"
import {
  beginKeyserverBoot,
  markKeyserverReady,
} from "@/lib/encryption/keyserver-boot-state"
import { keyserverWaitResponse } from "@/lib/encryption/keyserver-wait-response"

describe("keyserver waiting response", () => {
  afterEach(() => {
    markKeyserverReady()
  })

  it("serves a clear 503 response while boot is waiting for the key server", async () => {
    beginKeyserverBoot()

    const response = keyserverWaitResponse()

    expect(response?.status).toBe(503)
    expect(await response?.text()).toMatch(/waiting for the key server/i)
  })

  it("marks the waiting page as Australian English", async () => {
    beginKeyserverBoot()

    expect(await keyserverWaitResponse()?.text()).toContain('<html lang="en-AU">')
  })

  it("stops gating requests once the keys have been acquired", () => {
    beginKeyserverBoot()
    markKeyserverReady()

    expect(keyserverWaitResponse()).toBeNull()
  })
})
