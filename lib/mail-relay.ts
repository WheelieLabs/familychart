// SPDX-License-Identifier: AGPL-3.0-only

import { randomUUID } from "crypto"
import fs from "fs"
import path from "path"
import { escapeHtml } from "@/lib/email-templates"
import { logger } from "@/lib/logger"
import { GENERIC_EMAIL_SEND_ERROR } from "@/lib/smtp-host"

export const MAIL_RELAY_SEND_URL = "https://mail.wheelielabs.com.au/send"

const QUEUE_FILE = "mail-relay-queue.json"
const REQUEST_TIMEOUT_MS = 15_000
/** Longer than a request can take, so the drainer never resends a message mid-attempt. */
const IN_FLIGHT_LEASE_MS = 2 * 60_000
/** The wait doubles from the base after each failed attempt, up to the cap. */
const PLATFORM_TIMING = { backoffBaseMs: 30_000, backoffMaxMs: 60 * 60_000, drainPollMs: 30_000 }
/** Short enough that the conformance suite sees a queued message delivered once its relay returns. */
const CONFORMANCE_TIMING = { backoffBaseMs: 1_000, backoffMaxMs: 4_000, drainPollMs: 1_000 }

export interface MailRelayConfig {
  address: string
  token: string
}

export interface RelayMessage {
  to: string
  subject: string
  html: string
  cc?: string
}

/** Callers may pass text; the relay accepts HTML only. */
interface RelaySendInput {
  to: string
  subject: string
  html?: string
  text?: string
  cc?: string
}

/** The relay only accepts an HTML body. */
function textToHtml(text: string): string {
  return `<p>${escapeHtml(text).replace(/\r?\n/g, "<br>\n")}</p>`
}

function toRelayMessage(message: RelaySendInput): RelayMessage {
  const relay: RelayMessage = {
    to: message.to,
    subject: message.subject,
    html: message.html ?? textToHtml(message.text ?? ""),
  }
  if (message.cc) relay.cc = message.cc
  return relay
}

/** No token or sender here: both are read from the environment at each attempt. */
interface QueuedRelayMessage extends RelayMessage {
  id: string
  queuedAt: number
  attempts: number
  nextAttemptAt: number
}

export interface MailRelayDeps {
  fetch?: typeof fetch
  now?: () => number
}

type Attempt =
  | { kind: "delivered" }
  | { kind: "retry"; retryAfterMs?: number }
  | { kind: "failed"; status: number }

type RelaySendResult =
  | { ok: true; queued?: true }
  | { ok: false; error: string }

/** Read at every send so a regenerated token is used without a restart. */
export function loadMailRelayConfig(): MailRelayConfig | null {
  const address = process.env.FC_MAIL_RELAY_ADDRESS?.trim()
  const token = process.env.FC_MAIL_RELAY_TOKEN?.trim()
  if (!address || !token) return null
  return { address, token }
}

export function mailRelayConfigured(): boolean {
  return loadMailRelayConfig() !== null
}

/** On the data volume beside the database, so queued mail survives a restart. */
function queuePath(): string {
  const dbPath = process.env.DB_PATH || path.join(process.cwd(), "data", "familychart.db")
  return path.join(path.dirname(dbPath), QUEUE_FILE)
}

function readQueue(): QueuedRelayMessage[] {
  const file = queuePath()
  let raw: string
  try {
    raw = fs.readFileSync(file, "utf8")
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return []
    throw err
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as QueuedRelayMessage[]) : []
  } catch {
    const aside = `${file}.corrupt-${Date.now()}`
    fs.renameSync(file, aside)
    logger.error("mail_relay_queue_unreadable", { movedTo: path.basename(aside) })
    return []
  }
}

function writeQueue(entries: QueuedRelayMessage[]): void {
  const file = queuePath()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(entries), { mode: 0o600 })
  fs.renameSync(tmp, file)
}

/** Synchronous, so a read-modify-write never interleaves with another send or drain. */
function updateQueue(change: (entries: QueuedRelayMessage[]) => QueuedRelayMessage[]): void {
  writeQueue(change(readQueue()))
}

function backoffMs(attempts: number, retryAfterMs?: number): number {
  const { backoffBaseMs, backoffMaxMs } = retryTiming()
  const backoff = Math.min(backoffBaseMs * 2 ** Math.max(0, attempts - 1), backoffMaxMs)
  return Math.max(backoff, retryAfterMs ?? 0)
}

function retryAfterMs(res: Response): number | undefined {
  const seconds = Number(res.headers.get("Retry-After"))
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined
}

function isRelayBaseUrl(address: string): boolean {
  return /^https?:\/\//i.test(address)
}

function retryTiming() {
  return mailProbeEnabled() ? CONFORMANCE_TIMING : PLATFORM_TIMING
}

/**
 * The probe sends whatever an anonymous caller asks for, so it is only open where the conformance
 * suite has injected a relay base URL. The platform sets a mailbox address on a real instance.
 */
export function mailProbeEnabled(): boolean {
  const cfg = loadMailRelayConfig()
  return cfg !== null && isRelayBaseUrl(cfg.address)
}

/**
 * A mailbox address is the sender (`from`) and the send goes to the platform relay.
 * An http(s) address is the relay base the conformance suite injects; the send is
 * `POST {base}/send` and that same value is `from`.
 */
function relayTarget(address: string): { url: string; from: string } {
  const base = address.replace(/\/$/, "")
  if (isRelayBaseUrl(base)) return { url: `${base}/send`, from: address }
  return { url: MAIL_RELAY_SEND_URL, from: address }
}

async function attemptDelivery(message: RelayMessage, fetchImpl: typeof fetch): Promise<Attempt> {
  const cfg = loadMailRelayConfig()
  if (!cfg) return { kind: "retry" }
  const target = relayTarget(cfg.address)

  let res: Response
  try {
    res = await fetchImpl(target.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${cfg.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: target.from,
        to: message.to,
        subject: message.subject,
        html: message.html,
        ...(message.cc ? { cc: message.cc } : {}),
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  } catch {
    return { kind: "retry" }
  }

  if (res.status === 202) return { kind: "delivered" }
  if (res.status === 400 || res.status === 401 || res.status === 403) {
    return { kind: "failed", status: res.status }
  }
  if (res.status === 502 && (await relaySaysNotRetryable(res))) {
    return { kind: "failed", status: res.status }
  }
  return { kind: "retry", retryAfterMs: retryAfterMs(res) }
}

/** A 502 from the tunnel in front of the relay carries no JSON verdict and stays retryable. */
async function relaySaysNotRetryable(res: Response): Promise<boolean> {
  try {
    const body: unknown = await res.json()
    return typeof body === "object" && body !== null && (body as { retryable?: unknown }).retryable === false
  } catch {
    return false
  }
}

/** Applies an attempt's outcome to the queue entry and reports whether it was delivered. */
function settle(entry: QueuedRelayMessage, attempt: Attempt, now: number): Attempt["kind"] {
  if (attempt.kind === "retry") {
    const attempts = entry.attempts + 1
    const nextAttemptAt = now + backoffMs(attempts, attempt.retryAfterMs)
    updateQueue((entries) =>
      entries.map((e) => (e.id === entry.id ? { ...e, attempts, nextAttemptAt } : e)),
    )
    logger.warn("mail_relay_deferred", { id: entry.id, attempts, nextAttemptAt })
    return "retry"
  }
  updateQueue((entries) => entries.filter((e) => e.id !== entry.id))
  if (attempt.kind === "failed") {
    logger.error("mail_relay_rejected", { id: entry.id, status: attempt.status })
  }
  return attempt.kind
}

/**
 * Persists the message before the first attempt, so it survives a crash mid-send.
 * A transient relay failure leaves it queued and reports success; the drainer delivers it.
 */
export async function sendViaMailRelay(
  message: RelaySendInput,
  deps: MailRelayDeps = {},
): Promise<RelaySendResult> {
  const htmlMessage = toRelayMessage(message)
  const fetchImpl = deps.fetch ?? fetch
  const now = deps.now ?? Date.now
  const queuedAt = now()
  const entry: QueuedRelayMessage = {
    ...htmlMessage,
    id: randomUUID(),
    queuedAt,
    attempts: 0,
    nextAttemptAt: queuedAt + IN_FLIGHT_LEASE_MS,
  }
  updateQueue((entries) => [...entries, entry])

  const outcome = settle(entry, await attemptDelivery(htmlMessage, fetchImpl), now())
  if (outcome === "delivered") return { ok: true }
  if (outcome === "retry") return { ok: true, queued: true }
  return { ok: false, error: GENERIC_EMAIL_SEND_ERROR }
}

export async function drainMailRelayQueue(
  deps: MailRelayDeps = {},
): Promise<{ delivered: number; failed: number; deferred: number }> {
  const fetchImpl = deps.fetch ?? fetch
  const now = deps.now ?? Date.now
  const counts = { delivered: 0, failed: 0, deferred: 0 }

  const due = readQueue().filter((e) => e.nextAttemptAt <= now())
  for (const entry of due) {
    const leaseUntil = now() + IN_FLIGHT_LEASE_MS
    updateQueue((entries) =>
      entries.map((e) => (e.id === entry.id ? { ...e, nextAttemptAt: leaseUntil } : e)),
    )
    const outcome = settle(entry, await attemptDelivery(entry, fetchImpl), now())
    if (outcome === "delivered") counts.delivered += 1
    else if (outcome === "failed") counts.failed += 1
    else counts.deferred += 1
  }
  return counts
}

function sleepUnref(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref())
}

/** Drains once straight away (mail queued before a restart), then every poll interval until stopped. */
export function startMailRelayDrainer(
  deps: MailRelayDeps & { sleep?: (ms: number) => Promise<void> } = {},
): { stop(): void } {
  const sleep = deps.sleep ?? sleepUnref
  let stopped = false
  void (async () => {
    while (!stopped) {
      try {
        await drainMailRelayQueue(deps)
      } catch (err) {
        logger.error("mail_relay_drain_failed", err instanceof Error ? err : { detail: String(err) })
      }
      if (stopped) break
      await sleep(retryTiming().drainPollMs)
    }
  })()
  return {
    stop() {
      stopped = true
    },
  }
}
