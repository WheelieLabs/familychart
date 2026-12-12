// SPDX-License-Identifier: AGPL-3.0-only

import { isWaitingForKeyserver } from "./keyserver-boot-state"
import { NextResponse } from "next/server"

const WAITING_HTML = `<!doctype html>
<html lang="en-AU">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Waiting for the key server</title></head>
<body><main><h1>Waiting for the key server</h1><p>FamilyChart will become available automatically when the key server returns.</p></main></body>
</html>`

export function keyserverWaitResponse(): NextResponse | null {
  if (!isWaitingForKeyserver()) return null

  return new NextResponse(WAITING_HTML, {
    status: 503,
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": "text/html; charset=utf-8",
      "Retry-After": "5",
    },
  })
}
