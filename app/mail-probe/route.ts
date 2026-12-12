// SPDX-License-Identifier: AGPL-3.0-only

import { NextResponse } from "next/server"
import { mailProbeEnabled, sendViaMailRelay } from "@/lib/mail-relay"

export const dynamic = "force-dynamic"

/** Conformance hook. The platform never calls it, and it is not linked from the product. */
export async function POST(req: Request) {
  if (!mailProbeEnabled()) {
    return NextResponse.json({ error: "Not found" }, { status: 404 })
  }

  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: "Invalid request" }, { status: 400 })
  }
  if (!isProbeMessage(body)) {
    return NextResponse.json({ error: "Invalid request" }, { status: 400 })
  }

  const result = await sendViaMailRelay({ to: body.to, subject: body.subject, html: body.html })
  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: 502 })
  }
  return NextResponse.json({ queued: result.queued === true }, { status: 202 })
}

function isProbeMessage(value: unknown): value is { to: string; subject: string; html: string } {
  if (typeof value !== "object" || value === null) return false
  const message = value as { to?: unknown; subject?: unknown; html?: unknown }
  return (
    typeof message.to === "string" &&
    message.to.trim() !== "" &&
    typeof message.subject === "string" &&
    message.subject.trim() !== "" &&
    typeof message.html === "string" &&
    message.html.trim() !== ""
  )
}
