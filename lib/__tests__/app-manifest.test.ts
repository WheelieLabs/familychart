// SPDX-License-Identifier: AGPL-3.0-only

import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { createRequire } from "node:module"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { SQLCIPHER_PROFILE } from "@/lib/encryption/cipher-profile"
import {
  APP_SETTINGS_REGISTRY,
  SETTING_PUSH_VAPID_PRIVATE_KEY,
  SETTING_PUSH_VAPID_PUBLIC_KEY,
} from "@/lib/settings/registry"

const REPO_ROOT = process.cwd()
const MANIFEST_PATH = resolve(REPO_ROOT, "app-manifest.json")

type JsonObject = Record<string, unknown>

function loadCommittedManifest(): JsonObject {
  const raw = readFileSync(MANIFEST_PATH, "utf8")
  const parsed: unknown = JSON.parse(raw)
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("app-manifest.json must be a JSON object")
  }
  return parsed as JsonObject
}

const APP_TYPE_RE = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/
const HEALTH_PATH_RE = /^\/(?!.*(?:^|\/)\.\.(?:\/|$))(?:[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*)?$/
const MOUNT_SOURCE_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9_.-]*)*$/
const MOUNT_TARGET_RE = /^(?:\/[a-zA-Z0-9][a-zA-Z0-9_.-]*)+$/
const DB_FILE_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/
const ENV_VAR_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const CONFINED_PATH_RE =
  /^(?!.*(?:^|\/)\.\.(?:\/|$))(?:\/app\/|\/usr\/local\/bin\/)[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*$/
const COMMAND_ARG_RE =
  /^(?!.*(?:^|\/)\.\.(?:\/|$))(?:(?:\/app\/|\/usr\/local\/bin\/)[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*|[^\\/]+)$/
const SECRET_NAME_RE = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/

const ALLOWED_SETTINGS_KEYS = new Set([
  "instanceName",
  "publicUrl",
  "hostId",
  "trustProxyDepth",
  "encryptionMode",
  "databaseKey",
  "fileKey",
  "mailRelay",
])

const DATABASE_KEY_SLOTS = ["key", "wrappedKey", "token", "customerId", "url"] as const
const FILE_KEY_SLOTS = ["key", "wrappedKey"] as const

function isPlainObject(v: unknown): v is JsonObject {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v)
}

function validateCommand(value: unknown, path: string): string[] {
  if (!Array.isArray(value) || value.length < 1) {
    return [`${path} must be a non-empty argv array`]
  }
  const errors: string[] = []
  if (typeof value[0] !== "string" || !CONFINED_PATH_RE.test(value[0])) {
    errors.push(`${path}[0] must be a confined path under /app/ or /usr/local/bin/`)
  }
  for (let i = 1; i < value.length; i++) {
    const arg = value[i]
    if (typeof arg !== "string" || arg.length < 1 || !COMMAND_ARG_RE.test(arg)) {
      errors.push(`${path}[${i}] is not a valid command argument`)
    }
  }
  return errors
}

/** Validates an object against Version 1 of the WheelieLabs App Manifest schema. */
function validateAppManifestV1(manifest: unknown): string[] {
  if (!isPlainObject(manifest)) return ["manifest must be an object"]
  const errors: string[] = []

  const required = [
    "schemaVersion",
    "appType",
    "port",
    "healthPath",
    "liveStatuses",
    "dataMounts",
    "database",
    "settings",
    "mailRelay",
    "irreversibleMigration",
    "backupCommand",
  ]
  for (const key of required) {
    if (!(key in manifest)) errors.push(`missing required property: ${key}`)
  }

  if (typeof manifest.schemaVersion !== "number" || !Number.isInteger(manifest.schemaVersion) || manifest.schemaVersion < 1) {
    errors.push("schemaVersion must be an integer >= 1")
  }
  if (typeof manifest.appType !== "string" || !APP_TYPE_RE.test(manifest.appType)) {
    errors.push("appType must be lower-case letters/digits/single-hyphens starting with a letter")
  }
  if (typeof manifest.port !== "number" || !Number.isInteger(manifest.port) || manifest.port < 1 || manifest.port > 65535) {
    errors.push("port must be an integer between 1 and 65535")
  }
  if (typeof manifest.healthPath !== "string" || !HEALTH_PATH_RE.test(manifest.healthPath)) {
    errors.push("healthPath must be a clean absolute path")
  }
  if (
    !Array.isArray(manifest.liveStatuses) ||
    manifest.liveStatuses.length < 1 ||
    !manifest.liveStatuses.every(
      (s) => typeof s === "number" && Number.isInteger(s) && s >= 100 && s <= 599,
    )
  ) {
    errors.push("liveStatuses must be a non-empty array of HTTP status codes (100..599)")
  }

  if (!Array.isArray(manifest.dataMounts) || manifest.dataMounts.length < 1) {
    errors.push("dataMounts must be a non-empty array")
  } else {
    manifest.dataMounts.forEach((mount, idx) => {
      if (!isPlainObject(mount)) {
        errors.push(`dataMounts[${idx}] must be an object`)
        return
      }
      if (typeof mount.source !== "string" || !MOUNT_SOURCE_RE.test(mount.source)) {
        errors.push(`dataMounts[${idx}].source must be a clean relative path`)
      }
      if (typeof mount.target !== "string" || !MOUNT_TARGET_RE.test(mount.target)) {
        errors.push(`dataMounts[${idx}].target must be a clean absolute path`)
      }
    })
  }

  if (!isPlainObject(manifest.database)) {
    errors.push("database must be an object")
  } else {
    if (typeof manifest.database.file !== "string" || !DB_FILE_RE.test(manifest.database.file)) {
      errors.push("database.file must be a file name, not a path")
    }
    if (manifest.database.kind !== "sqlite" && manifest.database.kind !== "sqlcipher") {
      errors.push("database.kind must be sqlite or sqlcipher")
    }
    errors.push(...validateCommand(manifest.database.integrityCheck, "database.integrityCheck"))
  }

  if ("tools" in manifest) {
    if (!isPlainObject(manifest.tools)) {
      errors.push("tools must be an object")
    } else {
      if ("createAdmin" in manifest.tools) {
        errors.push(...validateCommand(manifest.tools.createAdmin, "tools.createAdmin"))
      }
      if ("convertEncryption" in manifest.tools) {
        errors.push(...validateCommand(manifest.tools.convertEncryption, "tools.convertEncryption"))
      }
    }
  }

  if (!isPlainObject(manifest.settings)) {
    errors.push("settings must be an object")
  } else {
    for (const key of Object.keys(manifest.settings)) {
      if (!ALLOWED_SETTINGS_KEYS.has(key)) {
        errors.push(`settings.${key} is outside the closed Platform Setting catalogue`)
      }
    }
    for (const scalar of ["instanceName", "publicUrl", "hostId", "trustProxyDepth", "encryptionMode"] as const) {
      if (scalar in manifest.settings) {
        const val = manifest.settings[scalar]
        if (typeof val !== "string" || !ENV_VAR_RE.test(val)) {
          errors.push(`settings.${scalar} must be an environment variable name`)
        }
      }
    }
    if ("databaseKey" in manifest.settings) {
      const dbKey = manifest.settings.databaseKey
      if (!isPlainObject(dbKey) || Object.keys(dbKey).length < 1) {
        errors.push("settings.databaseKey must be a non-empty object")
      } else {
        for (const slot of DATABASE_KEY_SLOTS) {
          if (slot in dbKey && (typeof dbKey[slot] !== "string" || !ENV_VAR_RE.test(dbKey[slot]))) {
            errors.push(`settings.databaseKey.${slot} must be an environment variable name`)
          }
        }
      }
    }
    if ("fileKey" in manifest.settings) {
      const fileKey = manifest.settings.fileKey
      if (!isPlainObject(fileKey) || Object.keys(fileKey).length < 1) {
        errors.push("settings.fileKey must be a non-empty object")
      } else {
        for (const slot of FILE_KEY_SLOTS) {
          if (slot in fileKey && (typeof fileKey[slot] !== "string" || !ENV_VAR_RE.test(fileKey[slot]))) {
            errors.push(`settings.fileKey.${slot} must be an environment variable name`)
          }
        }
      }
    }
    if ("mailRelay" in manifest.settings) {
      const mr = manifest.settings.mailRelay
      if (
        !isPlainObject(mr) ||
        typeof mr.address !== "string" ||
        !ENV_VAR_RE.test(mr.address) ||
        typeof mr.token !== "string" ||
        !ENV_VAR_RE.test(mr.token)
      ) {
        errors.push("settings.mailRelay must map address and token to environment variable names")
      }
    }
  }

  if ("secrets" in manifest) {
    if (!Array.isArray(manifest.secrets)) {
      errors.push("secrets must be an array")
    } else {
      const seenNames = new Set<string>()
      manifest.secrets.forEach((sec, idx) => {
        if (!isPlainObject(sec)) {
          errors.push(`secrets[${idx}] must be an object`)
          return
        }
        if (typeof sec.name !== "string" || !SECRET_NAME_RE.test(sec.name)) {
          errors.push(`secrets[${idx}].name is invalid`)
        } else if (seenNames.has(sec.name)) {
          errors.push(`secrets[${idx}].name duplicates ${sec.name}`)
        } else {
          seenNames.add(sec.name)
        }
        if (sec.kind === "token") {
          if (typeof sec.variable !== "string" || !ENV_VAR_RE.test(sec.variable)) {
            errors.push(`secrets[${idx}].variable is required for token secrets`)
          }
          if ("publicVariable" in sec || "privateVariable" in sec) {
            errors.push(`secrets[${idx}] token secret must not carry publicVariable or privateVariable`)
          }
        } else if (sec.kind === "vapid") {
          if (
            typeof sec.publicVariable !== "string" ||
            !ENV_VAR_RE.test(sec.publicVariable) ||
            typeof sec.privateVariable !== "string" ||
            !ENV_VAR_RE.test(sec.privateVariable)
          ) {
            errors.push(`secrets[${idx}] vapid secret requires publicVariable and privateVariable`)
          }
          if ("variable" in sec) {
            errors.push(`secrets[${idx}] vapid secret must not carry variable`)
          }
        } else {
          errors.push(`secrets[${idx}].kind must be token or vapid`)
        }
      })
    }
  }

  if (typeof manifest.mailRelay !== "boolean") {
    errors.push("mailRelay must be a boolean")
  } else if (isPlainObject(manifest.settings)) {
    if (manifest.mailRelay && !("mailRelay" in manifest.settings)) {
      errors.push("mailRelay: true requires settings.mailRelay")
    }
    if (!manifest.mailRelay && "mailRelay" in manifest.settings) {
      errors.push("settings.mailRelay must be absent when mailRelay is false")
    }
  }

  if (typeof manifest.irreversibleMigration !== "boolean") {
    errors.push("irreversibleMigration must be a boolean")
  }

  errors.push(...validateCommand(manifest.backupCommand, "backupCommand"))

  return errors
}

function findReferenceSchemaDir(): string | null {
  const candidates = [
    process.env.FC_SKILLS_ROOT
      ? resolve(process.env.FC_SKILLS_ROOT, "familychart-ecosystem/references")
      : null,
    resolve(homedir(), "familychart-skills/skills/familychart-ecosystem/references"),
    resolve(homedir(), ".cursor/skills/familychart-ecosystem/references"),
  ].filter((p): p is string => Boolean(p))

  for (const dir of candidates) {
    if (existsSync(resolve(dir, "app-manifest.schema.json"))) return dir
  }
  return null
}

/** Evaluates the JSON Schema 2020-12 subset used by app-manifest.schema.json. */
function matchesJsonSchema(value: unknown, schema: JsonObject, rootSchema: JsonObject): boolean {
  if (typeof schema.$ref === "string") {
    const prefix = "#/$defs/"
    if (!schema.$ref.startsWith(prefix)) throw new Error(`Unsupported $ref: ${schema.$ref}`)
    const defName = schema.$ref.slice(prefix.length)
    const defs = rootSchema.$defs as Record<string, JsonObject>
    const target = defs?.[defName]
    if (!target) throw new Error(`Missing $def: ${defName}`)
    if (!matchesJsonSchema(value, target, rootSchema)) return false
  }

  if ("const" in schema && value !== schema.const) return false
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) return false

  if (typeof schema.type === "string") {
    switch (schema.type) {
      case "object":
        if (!isPlainObject(value)) return false
        break
      case "array":
        if (!Array.isArray(value)) return false
        break
      case "string":
        if (typeof value !== "string") return false
        break
      case "integer":
        if (typeof value !== "number" || !Number.isInteger(value)) return false
        break
      case "boolean":
        if (typeof value !== "boolean") return false
        break
      default:
        throw new Error(`Unsupported type: ${schema.type}`)
    }
  }

  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) return false
    if (typeof schema.maximum === "number" && value > schema.maximum) return false
  }

  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) return false
    if (typeof schema.pattern === "string" && !new RegExp(schema.pattern).test(value)) return false
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) return false
    const prefixItems = Array.isArray(schema.prefixItems) ? (schema.prefixItems as JsonObject[]) : []
    for (let i = 0; i < prefixItems.length && i < value.length; i++) {
      if (!matchesJsonSchema(value[i], prefixItems[i]!, rootSchema)) return false
    }
    if (isPlainObject(schema.items)) {
      for (let i = prefixItems.length; i < value.length; i++) {
        if (!matchesJsonSchema(value[i], schema.items, rootSchema)) return false
      }
    }
  }

  if (isPlainObject(value)) {
    if (typeof schema.minProperties === "number" && Object.keys(value).length < schema.minProperties) {
      return false
    }
    if (Array.isArray(schema.required)) {
      for (const req of schema.required as string[]) {
        if (!(req in value)) return false
      }
    }
    const props = isPlainObject(schema.properties) ? (schema.properties as Record<string, JsonObject>) : {}
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!(key in props)) return false
      }
    }
    for (const [key, propSchema] of Object.entries(props)) {
      if (key in value && !matchesJsonSchema(value[key], propSchema, rootSchema)) {
        return false
      }
    }
  }

  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf as JsonObject[]) {
      if (!matchesJsonSchema(value, sub, rootSchema)) return false
    }
  }
  if (Array.isArray(schema.anyOf)) {
    if (!(schema.anyOf as JsonObject[]).some((sub) => matchesJsonSchema(value, sub, rootSchema))) {
      return false
    }
  }
  if (isPlainObject(schema.not) && matchesJsonSchema(value, schema.not, rootSchema)) {
    return false
  }
  if (isPlainObject(schema.if)) {
    if (matchesJsonSchema(value, schema.if, rootSchema)) {
      if (isPlainObject(schema.then) && !matchesJsonSchema(value, schema.then, rootSchema)) return false
    } else if (isPlainObject(schema.else) && !matchesJsonSchema(value, schema.else, rootSchema)) {
      return false
    }
  }

  return true
}

const referenceSchemaDir = findReferenceSchemaDir()

describe("FamilyChart App Manifest (Seam 1)", () => {
  it("validates against the v1 App Manifest contract and matches FamilyChart's real configuration", () => {
    const manifest = loadCommittedManifest()
    expect(validateAppManifestV1(manifest)).toEqual([])

    expect(manifest).toEqual({
      schemaVersion: 1,
      appType: "familychart",
      port: 3000,
      healthPath: "/api/health",
      liveStatuses: [200, 503],
      dataMounts: [{ source: "data", target: "/app/data" }],
      database: {
        file: "familychart.db",
        kind: SQLCIPHER_PROFILE.cipher,
        integrityCheck: ["/app/fc-integrity-check"],
      },
      tools: {
        createAdmin: ["/app/fc-create-admin.cjs"],
        convertEncryption: ["/app/fc-db-convert.cjs"],
      },
      settings: {
        instanceName: "INSTANCE_SUBDOMAIN",
        publicUrl: "NEXTAUTH_URL",
        hostId: "HOST_ID",
        trustProxyDepth: "TRUST_PROXY_DEPTH",
        encryptionMode: "FC_ENCRYPTION_MODE",
        databaseKey: {
          key: "FC_DB_KEY",
          wrappedKey: "DB_WRAPPED_KEY",
          token: "DB_KS_TOKEN",
          customerId: "DB_KS_CUSTOMER_ID",
          url: "DB_KEY_SERVER_URL",
        },
        fileKey: {
          key: "FC_FILE_KEY",
          wrappedKey: "FILE_WRAPPED_KEY",
        },
        mailRelay: {
          address: "FC_MAIL_RELAY_ADDRESS",
          token: "FC_MAIL_RELAY_TOKEN",
        },
      },
      secrets: [
        { name: "session", kind: "token", variable: "NEXTAUTH_SECRET" },
        {
          name: "web-push",
          kind: "vapid",
          publicVariable: APP_SETTINGS_REGISTRY[SETTING_PUSH_VAPID_PUBLIC_KEY]!.envVar,
          privateVariable: APP_SETTINGS_REGISTRY[SETTING_PUSH_VAPID_PRIVATE_KEY]!.envVar,
        },
      ],
      mailRelay: true,
      irreversibleMigration: false,
      backupCommand: ["/app/fc-backup"],
    })

    // Route module exists at the declared healthPath.
    const healthRouteFile = resolve(REPO_ROOT, `app${manifest.healthPath as string}/route.ts`)
    expect(existsSync(healthRouteFile)).toBe(true)
  })

  it("declares tools whose bundled image binaries execute directly with no node prefix", () => {
    const manifest = loadCommittedManifest()
    const tools = manifest.tools as { createAdmin: string[]; convertEncryption: string[] }
    const dockerfile = readFileSync(resolve(REPO_ROOT, "Dockerfile"), "utf8")
    const stages = dockerfile.split(/^FROM\s+/m).slice(1)
    const runnerStage = stages.at(-1) ?? ""

    expect(runnerStage).toMatch(new RegExp(`^ENV\\s+PORT=${manifest.port}\\b`, "m"))
    expect(runnerStage).toMatch(new RegExp(`^EXPOSE\\s+${manifest.port}\\b`, "m"))
    expect(runnerStage).toMatch(/^WORKDIR\s+\/app\b/m)
    expect(runnerStage).toContain("./fc-create-admin.cjs")
    expect(runnerStage).toContain("./fc-db-convert.cjs")
    expect(tools.createAdmin).toEqual(["/app/fc-create-admin.cjs"])
    expect(tools.convertEncryption).toEqual(["/app/fc-db-convert.cjs"])

    const require = createRequire(import.meta.url)
    const esbuild = require("esbuild") as {
      buildSync: (opts: Record<string, unknown>) => void
    }
    const scratch = mkdtempSync(join(tmpdir(), "fc-manifest-tools-"))
    try {
      const createAdminOut = join(scratch, "fc-create-admin.cjs")
      const convertOut = join(scratch, "fc-db-convert.cjs")

      esbuild.buildSync({
        entryPoints: [resolve(REPO_ROOT, "scripts/fc-create-admin-cli.ts")],
        bundle: true,
        platform: "node",
        format: "cjs",
        external: ["better-sqlite3-multiple-ciphers"],
        outfile: createAdminOut,
      })
      esbuild.buildSync({
        entryPoints: [resolve(REPO_ROOT, "scripts/fc-db-convert-cli.ts")],
        bundle: true,
        platform: "node",
        format: "cjs",
        external: ["better-sqlite3-multiple-ciphers"],
        outfile: convertOut,
      })

      const toolEnv: NodeJS.ProcessEnv = {
        NODE_ENV: "production",
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        NODE_PATH: resolve(REPO_ROOT, "node_modules"),
      }

      const adminRun = spawnSync(createAdminOut, [], {
        env: toolEnv,
        encoding: "utf8",
      })
      expect(adminRun.status).toBe(1)
      expect(adminRun.stderr).toContain("ADMIN_EMAIL is required")

      const convertRun = spawnSync(convertOut, ["--help"], {
        env: toolEnv,
        encoding: "utf8",
      })
      expect(convertRun.status).toBe(1)
      expect(convertRun.stderr).toContain("Usage: fc-db-convert")
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })

  // A sibling checkout of the reference schema can run ahead of the app, so CI leaves it out.
  it.skipIf(!referenceSchemaDir || Boolean(process.env.CI))(
    "validates directly against app-manifest.schema.json and its conformance cases when present",
    () => {
      const schema = JSON.parse(
        readFileSync(resolve(referenceSchemaDir!, "app-manifest.schema.json"), "utf8"),
      ) as JsonObject
      const cases = JSON.parse(
        readFileSync(resolve(referenceSchemaDir!, "app-manifest/cases.json"), "utf8"),
      ) as { valid: string[]; invalid: { file: string; rule: string }[] }

      for (const rel of cases.valid) {
        const doc = JSON.parse(readFileSync(resolve(referenceSchemaDir!, "app-manifest", rel), "utf8"))
        expect(matchesJsonSchema(doc, schema, schema), `expected valid: ${rel}`).toBe(true)
        expect(validateAppManifestV1(doc), `expected v1 valid: ${rel}`).toEqual([])
      }
      for (const { file, rule } of cases.invalid) {
        const doc = JSON.parse(readFileSync(resolve(referenceSchemaDir!, "app-manifest", file), "utf8"))
        expect(matchesJsonSchema(doc, schema, schema), `expected schema reject (${rule}): ${file}`).toBe(false)
        expect(validateAppManifestV1(doc).length, `expected v1 reject (${rule}): ${file}`).toBeGreaterThan(0)
      }

      const manifest = loadCommittedManifest()
      expect(matchesJsonSchema(manifest, schema, schema)).toBe(true)
    },
  )
})

/**
 * Extracts LABEL key/value pairs from the final stage of a Dockerfile, following
 * Dockerfile line-continuation and quote rules for single- and double-quoted values.
 */
function parseFinalStageLabels(dockerfileText: string): Map<string, string> {
  const lines = dockerfileText.replace(/\r\n/g, "\n").split("\n")
  const logicalLines: string[] = []
  let buf = ""
  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!buf && (trimmed === "" || trimmed.startsWith("#"))) continue
    if (trimmed.startsWith("#")) continue
    if (rawLine.endsWith("\\")) {
      buf += rawLine.slice(0, -1)
    } else {
      buf += rawLine
      logicalLines.push(buf.trim())
      buf = ""
    }
  }
  if (buf.trim()) logicalLines.push(buf.trim())

  let currentLabels = new Map<string, string>()
  for (const inst of logicalLines) {
    if (/^FROM\s+/i.test(inst)) {
      currentLabels = new Map<string, string>()
      continue
    }
    const m = /^LABEL\s+([\s\S]+)$/i.exec(inst)
    if (!m) continue
    const rest = m[1]!
    let i = 0
    while (i < rest.length) {
      while (i < rest.length && /\s/.test(rest[i]!)) i++
      if (i >= rest.length) break

      let key = ""
      if (rest[i] === '"' || rest[i] === "'") {
        const q = rest[i]!
        i++
        while (i < rest.length && rest[i] !== q) {
          if (q === '"' && rest[i] === "\\" && i + 1 < rest.length) i++
          key += rest[i]!
          i++
        }
        i++ // closing quote
      } else {
        while (i < rest.length && rest[i] !== "=" && !/\s/.test(rest[i]!)) {
          key += rest[i]!
          i++
        }
      }

      if (rest[i] !== "=") {
        throw new Error(`Unsupported legacy space-delimited LABEL syntax for key ${key}`)
      }
      i++ // skip '='

      let val = ""
      if (rest[i] === "'") {
        i++
        while (i < rest.length && rest[i] !== "'") {
          val += rest[i]!
          i++
        }
        if (rest[i] !== "'") throw new Error(`Unterminated single-quoted LABEL value for ${key}`)
        i++
      } else if (rest[i] === '"') {
        i++
        while (i < rest.length && rest[i] !== '"') {
          if (rest[i] === "$" ) {
            throw new Error(`Unescaped $ variable expansion inside double-quoted LABEL ${key}`)
          }
          if (rest[i] === "\\" && i + 1 < rest.length) {
            i++
          }
          val += rest[i]!
          i++
        }
        if (rest[i] !== '"') throw new Error(`Unterminated double-quoted LABEL value for ${key}`)
        i++
      } else {
        while (i < rest.length && !/\s/.test(rest[i]!)) {
          if (rest[i] === "$") {
            throw new Error(`Unescaped $ variable expansion inside unquoted LABEL ${key}`)
          }
          if (rest[i] === "\\" && i + 1 < rest.length) i++
          val += rest[i]!
          i++
        }
      }

      currentLabels.set(key, val)
    }
  }
  return currentLabels
}

describe("Dockerfile App Manifest image label (Seam 2)", () => {
  it("sets org.wheelielabs.manifest on the final image stage to the committed manifest JSON object", () => {
    const dockerfile = readFileSync(resolve(REPO_ROOT, "Dockerfile"), "utf8")
    const labels = parseFinalStageLabels(dockerfile)
    const rawLabel = labels.get("org.wheelielabs.manifest")

    expect(rawLabel).toBeDefined()
    const parsedLabel: unknown = JSON.parse(rawLabel!)
    expect(isPlainObject(parsedLabel)).toBe(true)
    expect(validateAppManifestV1(parsedLabel)).toEqual([])
    expect(parsedLabel).toEqual(loadCommittedManifest())
  })
})
