/** Repository-runner checks for the read-only memory command and packaged viewer. */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const require = createRequire(new URL('../../../apps/web/package.json', import.meta.url))
const { expect } = require('playwright/test')
const execFileAsync = promisify(execFile)
const LOCAL_CANDIDATE_VERSION = '0.2.4-r4w4.0'
const R4_W3_VIEWER_SHA256 = '48e3b37570b68e69c1c4b0b9326d0b85edfd2cda7d6a2d0f151fb395a0b51121'
const viewerUrl = new URL('../viewer/session-index-viewer.html', import.meta.url)
const viewerManifestUrl = new URL('../viewer/manifest.json', import.meta.url)
const commandUrl = new URL('../commands/memoria.md', import.meta.url)
const openerUrl = new URL('../viewer/open.mjs', import.meta.url)

test('ships the exact R4-W3 viewer and its real SHA-256', () => {
  const source = readFileSync(new URL('../../../python/memory-index/viewer/session-index-viewer.html', import.meta.url))
  const bundled = readFileSync(viewerUrl)
  const manifest = JSON.parse(readFileSync(viewerManifestUrl, 'utf8'))
  expect(bundled.equals(source)).toBe(true)
  expect(createHash('sha256').update(bundled).digest('hex')).toBe(R4_W3_VIEWER_SHA256)
  expect(manifest.viewerSha256).toBe(R4_W3_VIEWER_SHA256)
})

test('declares a local candidate without changing the synchronized mod version', () => {
  const manifest = JSON.parse(readFileSync(viewerManifestUrl, 'utf8'))
  const plugin = JSON.parse(readFileSync(new URL('../.claude-plugin/plugin.json', import.meta.url), 'utf8'))
  expect(Object.keys(manifest).sort()).toEqual(['modVersion', 'packagedAt', 'sourceGenerationId', 'versionStatus', 'viewerSha256'])
  expect(manifest.modVersion).toBe(LOCAL_CANDIDATE_VERSION)
  expect(manifest.versionStatus).toBe('local-candidate')
  expect(manifest.sourceGenerationId).toBe('viewer-gen-1')
  expect(Number.isNaN(Date.parse(manifest.packagedAt))).toBe(false)
  expect(new Date(manifest.packagedAt).toISOString()).toBe(manifest.packagedAt)
  expect(plugin.version).toBe('0.2.5')
})

test('memoria opens only the verified local viewer and declares its limits', () => {
  const command = readFileSync(commandUrl, 'utf8')
  expect(command).toContain('allowed-tools: ["Bash(node \\"${CLAUDE_PLUGIN_ROOT}/viewer/open.mjs\\")"]')
  expect(command).not.toContain('allowed-tools: ["Bash(node \\"${CLAUDE_PLUGIN_ROOT}/viewer/open.mjs\\":*)"]')
  expect(command).not.toContain('--open-with')
  expect(command).not.toContain('$ARGUMENTS')
  expect(command).toContain('```!\nnode "${CLAUDE_PLUGIN_ROOT}/viewer/open.mjs"\n```')
  expect(command).toContain(LOCAL_CANDIDATE_VERSION)
  expect(command).toContain(R4_W3_VIEWER_SHA256)
  expect(command).toMatch(/No escribas.+núcleo.+CLAUDE\.md.+storages.+archivos laterales/su)
  expect(command).toMatch(/No crees ni actives propuestas/u)
  expect(command).toMatch(/MCP posterior queda fuera/u)
})

test('the local opener uses only Node builtins and has no write or network operation', () => {
  const opener = readFileSync(openerUrl, 'utf8')
  const imports = [...opener.matchAll(/^import .* from '([^']+)'$/gmu)].map(match => match[1]).sort()
  expect(imports).toEqual(['node:child_process', 'node:crypto', 'node:fs', 'node:path', 'node:url'])
  expect(opener).not.toMatch(/\b(?:writeFileSync|appendFileSync|rmSync|fetch|XMLHttpRequest)\b/u)
  expect(opener).toContain('/KEY|SECRET|TOKEN|PASSWORD/iu')
  expect(opener).toContain('shell: false')
  expect(opener).toContain('env: cleanEnv()')
  expect(opener).not.toContain('env: process.env')
  expect(opener).toContain("'viewer hash mismatch'")
})

test('removes synthetic secret variants from the child while retaining a safe parent marker', async () => {
  const work = mkdtempSync(join(tmpdir(), 'faberloom-claude-mod-env-'))
  const report = join(work, 'child-environment.json')
  const sensitiveNames = [
    'R4_W4_API_KEY',
    'R4_W4_SESSION_TOKEN',
    'R4_W4_USER_PASSWORD',
    'R4_W4_AUTH_SECRET',
    'r4_w4_canary_secret',
  ]
  const parentEnv = {
    ...process.env,
    R4_W4_API_KEY: 'synthetic-key-parent',
    R4_W4_SESSION_TOKEN: 'synthetic-token-parent',
    R4_W4_USER_PASSWORD: 'synthetic-password-parent',
    R4_W4_AUTH_SECRET: 'synthetic-auth-secret-parent',
    r4_w4_canary_secret: 'synthetic-secret-parent',
    R4_W4_SAFE_MARKER: 'synthetic-safe-parent',
  }
  const probe = `
    const fs = require('node:fs')
    const names = ${JSON.stringify(sensitiveNames)}
    const values = Object.fromEntries(names.map((name) => [name, process.env[name] ?? null]))
    values.R4_W4_SAFE_MARKER = process.env.R4_W4_SAFE_MARKER ?? null
    fs.writeFileSync(process.argv[1], JSON.stringify(values))
  `
  try {
    for (const name of sensitiveNames) expect(parentEnv[name]).toContain('-parent')
    const { stderr } = await execFileAsync(process.execPath, [
      fileURLToPath(openerUrl), '--open-with', process.execPath, '--', '-e', probe, report,
    ], { env: parentEnv })
    expect(stderr).toBe('')
    for (let attempt = 0; attempt < 50 && !existsSync(report); attempt += 1) await delay(100)
    expect(existsSync(report)).toBe(true)
    const childEnvironment = JSON.parse(readFileSync(report, 'utf8'))
    const expected = Object.fromEntries(sensitiveNames.map((name) => [name, null]))
    expected.R4_W4_SAFE_MARKER = 'synthetic-safe-parent'
    expect(childEnvironment).toEqual(expected)
  } finally {
    rmSync(work, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  }
})
