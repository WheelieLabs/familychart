import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join, resolve } from "path"
import { execFileSync } from "child_process"
import { describe, expect, it } from "vitest"

const scriptPath = resolve(process.cwd(), "scripts/prepare-public-export-tree.mjs")

function makeTree(): string {
  const dir = mkdtempSync(join(tmpdir(), "fc-export-prepare-"))
  mkdirSync(join(dir, "docs-internal"), { recursive: true })
  writeFileSync(join(dir, "docs-internal", "secret.md"), "internal")
  writeFileSync(join(dir, "README.md"), "public")
  writeFileSync(join(dir, "release-message.txt"), "FamilyChart v1.1.0: adds reminders")
  writeFileSync(
    join(dir, "public-export-manifest.json"),
    JSON.stringify({
      paths: {
        "README.md": "public",
        "docs-internal": { status: "excluded", label: "internal/proprietary — not exported" },
        "release-message.txt": { status: "excluded-scanned", label: "public commit message" },
      },
    }),
  )
  return dir
}

function runPrepare(dir: string) {
  return execFileSync(process.execPath, [scriptPath], {
    cwd: dir,
    env: { ...process.env, FC_REPO_ROOT: dir },
    stdio: "pipe",
    encoding: "utf8",
  })
}

describe("prepare-public-export-tree.mjs", () => {
  it("removes excluded and excluded-scanned paths and leaves public paths", () => {
    const dir = makeTree()
    const output = runPrepare(dir)
    expect(output).toContain("docs-internal")
    expect(output).toContain("release-message.txt")
    expect(existsSync(join(dir, "docs-internal"))).toBe(false)
    expect(existsSync(join(dir, "release-message.txt"))).toBe(false)
    expect(existsSync(join(dir, "README.md"))).toBe(true)
  })

  it("fails when a non-optional excluded path is missing", () => {
    const dir = makeTree()
    execFileSync("rm", ["-rf", join(dir, "docs-internal")])
    try {
      runPrepare(dir)
      throw new Error("expected failure")
    } catch (err) {
      expect((err as { stderr: Buffer }).stderr.toString()).toContain("docs-internal")
    }
    expect(existsSync(join(dir, "README.md"))).toBe(true)
  })

  it("skips a missing excluded path marked optional", () => {
    const dir = makeTree()
    writeFileSync(
      join(dir, "public-export-manifest.json"),
      JSON.stringify({
        paths: { "README.md": "public", "release-message.txt": { status: "excluded-scanned", label: "x", optional: true } },
      }),
    )
    execFileSync("rm", ["-f", join(dir, "release-message.txt")])
    expect(runPrepare(dir)).toContain("no excluded paths present")
  })

  it("refuses a path that escapes the root into a prefix-sharing sibling", () => {
    const dir = makeTree()
    const sibling = `${dir}-evil`
    mkdirSync(sibling)
    writeFileSync(join(sibling, "keep.txt"), "keep")
    writeFileSync(
      join(dir, "public-export-manifest.json"),
      JSON.stringify({ paths: { [`../${dir.split("/").pop()}-evil`]: { status: "excluded", label: "x" } } }),
    )
    expect(() => runPrepare(dir)).toThrowError(/Command failed/)
    expect(existsSync(join(sibling, "keep.txt"))).toBe(true)
  })
})
