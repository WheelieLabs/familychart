// SPDX-License-Identifier: AGPL-3.0-only

const KEYSERVER_BOOT_STATE = Symbol.for("familychart.keyserverBootState")

type KeyserverBootState = "waiting" | "ready" | "failed"
type GlobalWithKeyserverBootState = typeof globalThis & {
  [KEYSERVER_BOOT_STATE]?: KeyserverBootState
}

function store(): GlobalWithKeyserverBootState {
  return globalThis as GlobalWithKeyserverBootState
}

export function beginKeyserverBoot(): void {
  store()[KEYSERVER_BOOT_STATE] = "waiting"
}

export function markKeyserverReady(): void {
  store()[KEYSERVER_BOOT_STATE] = "ready"
}

export function markKeyserverBootFailed(): void {
  store()[KEYSERVER_BOOT_STATE] = "failed"
}

export function isWaitingForKeyserver(): boolean {
  return store()[KEYSERVER_BOOT_STATE] === "waiting"
}
