#!/usr/bin/env node
/**
 * Fails loudly if any top-level, git-tracked path in the repo isn't classified
 * in public-export-manifest.json. Run as a blocking step in the public-main
 * tag-triggered sync workflow before mirroring the tree to the public repo
 * (WheelieLabs/familychart) — see docs/adr/0013-public-export-scope-manifest.md.
 *
 * Run manually:  node scripts/check-public-export-manifest.mjs
 */

import { readFileSync } from "fs"
import { resolve, dirname } from "path"
import { fileURLToPath } from "url"
import { execFileSync } from "child_process"

const __dirname = dirname(fileURLToPath(import.meta.url))
const root = process.env.FC_REPO_ROOT || resolve(__dirname, "..")

const manifestPath = resolve(root, "public-export-manifest.json")
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
const classified = new Set(Object.keys(manifest.paths))

const tracked = execFileSync("git", ["ls-tree", "--name-only", "HEAD"], { cwd: root, encoding: "utf8" })
  .split("\n")
  .map((line) => line.trim())
  .filter(Boolean)

// Full tracked list, for the stale-key check below.
const trackedAll = execFileSync("git", ["ls-tree", "-r", "--name-only", "HEAD"], { cwd: root, encoding: "utf8" })
  .split("\n")
  .map((line) => line.trim())
  .filter(Boolean)

// A key is stale when it matches no tracked path (exactly, or as a directory
// prefix). Entries marked `"optional": true` may legitimately be absent (a
// maintainer-written file, or a file that exists only on the public-main branch).
const stale = Object.entries(manifest.paths)
  .filter(([, value]) => !(value && typeof value === "object" && value.optional === true))
  .map(([path]) => path)
  .filter((key) => !trackedAll.some((p) => p === key || p.startsWith(`${key}/`)))

const unclassified = tracked.filter((path) => !classified.has(path))

if (unclassified.length > 0) {
  console.error("public-export-manifest check FAILED")
  console.error("The following top-level paths are not classified in public-export-manifest.json:")
  for (const path of unclassified) console.error(`  - ${path}`)
  console.error("\nAdd each path to public-export-manifest.json as \"public\", or as")
  console.error('{ "status": "excluded", "label": "..." } (or "excluded-scanned" if its content')
  console.error("still reaches the public repo some other way) before this sync can proceed.")
  process.exit(1)
}

if (stale.length > 0) {
  console.error("public-export-manifest check FAILED")
  console.error("The following manifest keys no longer match any tracked path (renamed or deleted?):")
  for (const path of stale) console.error(`  - ${path}`)
  console.error('\nUpdate or remove each key, or mark it { "optional": true } if it may legitimately be absent.')
  process.exit(1)
}

console.log(`public-export-manifest check passed — ${tracked.length} top-level paths classified.`)
