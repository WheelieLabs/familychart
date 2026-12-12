import { mkdtempSync, mkdirSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join, resolve } from "path"
import { execFileSync } from "child_process"
import { describe, expect, it } from "vitest"

const scriptPath = resolve(process.cwd(), "scripts/check-public-export-leaks.mjs")

// Built by concatenation, not written as literal "#42" / "familychart-dev#301",
// so this test file's own source text doesn't trip check-public-export-leaks.mjs
// when it scans lib/__tests__ as a public path.
const sampleIssueRef = ["#", "42"].join("")
const sampleCrossRepoRef = ["familychart-dev", "#", "301"].join("")

// Secret and URL fixtures are assembled at runtime so this file's own text is clean.
const j = (...parts: string[]) => parts.join("")
const devRepoUrl = j("https://github.com/Some", "Org/family", "chart-dev/blob/main/x.md")
const issueUrl = j("https://github.com/Wheelie", "Labs/family", "chart/issues/", "12")
const prUrl = j("https://github.com/Wheelie", "Labs/other/pull/", "7")

function makeRepo(files: Record<string, string>, manifestPaths: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), "fc-export-leaks-"))
  execFileSync("git", ["init", "-q"], { cwd: dir })
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir })
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir })
  for (const [path, content] of Object.entries(files)) {
    const full = join(dir, path)
    mkdirSync(resolve(full, ".."), { recursive: true })
    writeFileSync(full, content)
  }
  writeFileSync(join(dir, "public-export-manifest.json"), JSON.stringify({ paths: manifestPaths }))
  execFileSync("git", ["add", "-A"], { cwd: dir })
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir })
  return dir
}

function runCheck(dir: string) {
  return execFileSync(process.execPath, [scriptPath], {
    cwd: dir,
    env: { ...process.env, FC_REPO_ROOT: dir },
    stdio: "pipe",
    encoding: "utf8",
  })
}

describe("check-public-export-leaks.mjs", () => {
  it("passes when public files contain no issue references", () => {
    const dir = makeRepo({ "README.md": "no refs here" }, { "README.md": "public" })
    const output = runCheck(dir)
    expect(output).toContain("check passed")
  })

  it("fails on a bare issue reference in a public file", () => {
    const dir = makeRepo({ "README.md": `fixes ${sampleIssueRef}` }, { "README.md": "public" })
    expect(() => runCheck(dir)).toThrowError(/Command failed/)
  })

  it("scans excluded-scanned paths even though they are stripped from the export tree", () => {
    const dir = makeRepo(
      { "release-message.txt": `see ${sampleCrossRepoRef}` },
      { "release-message.txt": { status: "excluded-scanned", label: "public commit message" } },
    )
    expect(() => runCheck(dir)).toThrowError(/Command failed/)
    try {
      runCheck(dir)
    } catch (err) {
      const stderr = (err as { stderr: Buffer }).stderr.toString()
      expect(stderr).toContain("release-message.txt")
    }
  })

  it("does not scan plain excluded paths", () => {
    const dir = makeRepo(
      { "docs-internal/notes.md": `references ${sampleCrossRepoRef}` },
      { "docs-internal": { status: "excluded", label: "internal/proprietary — not exported" } },
    )
    const output = runCheck(dir)
    expect(output).toContain("check passed")
  })

  it.each([
    ["dev-repo URL", devRepoUrl],
    ["issue URL", issueUrl],
    ["pull URL", prUrl],
    ["GitHub token", j("gh", "p_", "a".repeat(36))],
    ["GitHub oauth token", j("gh", "o_", "b".repeat(36))],
    ["fine-grained token", j("github", "_pat_", "c".repeat(30))],
    ["private key header", j("-----BEGIN RSA ", "PRIVATE KEY-----")],
    ["AWS key id", j("AK", "IA", "ABCDEFGHIJKLMNOP")],
    ["Slack token", j("xo", "xb-", "1234567890-abcdef")],
    ["Stripe live key", j("sk", "_live_", "d".repeat(24))],
  ])("flags %s", (_label, text) => {
    const dir = makeRepo({ "README.md": `see ${text}` }, { "README.md": "public" })
    expect(() => runCheck(dir)).toThrowError(/Command failed/)
  })

  it("does not echo a secret in its output", () => {
    const secret = j("gh", "p_", "e".repeat(36))
    const dir = makeRepo({ "README.md": secret }, { "README.md": "public" })
    try {
      runCheck(dir)
      throw new Error("expected failure")
    } catch (err) {
      expect((err as { stderr: Buffer }).stderr.toString()).not.toContain(secret)
    }
  })

  it("allows the bare dev repo name", () => {
    const dir = makeRepo({ "README.md": j("work happens in family", "chart-dev") }, { "README.md": "public" })
    expect(runCheck(dir)).toContain("check passed")
  })

  it("exempts a line with leak-scan-allow and a reason", () => {
    const dir = makeRepo({ "README.md": `${issueUrl} <!-- leak-scan-allow: deliberate public link -->` }, { "README.md": "public" })
    expect(runCheck(dir)).toContain("check passed")
  })

  it("does not exempt leak-scan-allow without a reason", () => {
    const dir = makeRepo({ "README.md": `${issueUrl} leak-scan-allow:` }, { "README.md": "public" })
    expect(() => runCheck(dir)).toThrowError(/Command failed/)
  })

  it("never matches a markdown heading anchor", () => {
    const dir = makeRepo({ "README.md": "# Title\n\nSee [x](#some-heading) and [y](#install)" }, { "README.md": "public" })
    expect(runCheck(dir)).toContain("check passed")
  })
})
