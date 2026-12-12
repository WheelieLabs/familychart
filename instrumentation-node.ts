// Node-runtime boot, loaded only from instrumentation.ts inside its
// NEXT_RUNTIME === "nodejs" guard so the Edge instrumentation bundle never
// traces lib/db (and the native SQLite binding) through these imports.
import { logger } from "@/lib/logger"

function haltKeyserverBoot(err: unknown): never {
  const error = err instanceof Error ? err : new Error(String(err))
  logger.error("keyserver_boot_failed", { err: error.message })
  // Next.js logs a rejected prepare() and an uncaughtException, then keeps
  // serving. A hard key-server failure has to stop the process itself.
  process.exit(1)
}

async function initialiseNodeApplication(onKeyserverRetry?: () => void): Promise<void> {
  const { getEncryptionMode } = await import("./lib/encryption/mode")
  const mode = getEncryptionMode()

  if (mode === "keyserver") {
    const { beginKeyserverBoot } = await import("./lib/encryption/keyserver-boot-state")
    beginKeyserverBoot()
  }

  const keyOptions = onKeyserverRetry ? { onRetry: onKeyserverRetry } : undefined
  const { acquireDbKey } = await import("./lib/encryption/db-key")
  await acquireDbKey(keyOptions)

  const { acquireFileKey } = await import("./lib/encryption/file-key")
  await acquireFileKey(keyOptions)

  const { getDb } = await import("./lib/db")
  getDb()

  if (process.env.CRON_MODE === "internal") {
    const { initInternalCron } = await import("./lib/cron")
    initInternalCron()
  }

  const { emitHealthyBootSignal } = await import("./lib/ops-health-log")
  emitHealthyBootSignal()

  if (mode === "keyserver") {
    const { markKeyserverReady } = await import("./lib/encryption/keyserver-boot-state")
    markKeyserverReady()
  }

  const { mailRelayConfigured, startMailRelayDrainer } = await import("./lib/mail-relay")
  if (mailRelayConfigured()) startMailRelayDrainer()
}

export async function registerNode(): Promise<void> {
  const { getEncryptionMode } = await import("./lib/encryption/mode")
  if (getEncryptionMode() !== "keyserver") {
    await initialiseNodeApplication()
    return
  }

  let signalWaiting!: () => void
  const waiting = new Promise<void>((resolve) => {
    signalWaiting = resolve
  })
  const boot = initialiseNodeApplication(signalWaiting).catch(async (err) => {
    const { markKeyserverBootFailed } = await import(
      "./lib/encryption/keyserver-boot-state"
    )
    markKeyserverBootFailed()
    throw err
  })
  try {
    const initialState = await Promise.race([
      boot.then(() => "ready" as const),
      waiting.then(() => "waiting" as const),
    ])

    if (initialState === "waiting") {
      void boot.catch((err) => {
        haltKeyserverBoot(err)
      })
    }
  } catch (err) {
    haltKeyserverBoot(err)
  }
}
