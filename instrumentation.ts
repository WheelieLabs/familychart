export async function register() {
  // Keep every Node-only import behind this guard: Turbopack builds an Edge
  // instrumentation bundle too, and only code inside the guard is eliminated.
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { registerNode } = await import("./instrumentation-node")
    await registerNode()
  }
}
