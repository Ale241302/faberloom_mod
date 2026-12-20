#!/usr/bin/env node
/**
 * Sync a FaberLoom harness between a user's private GitHub repository and the
 * visible local folders (Claude Code mod and npm plugin machines, or any
 * machine with Node 22). No external dependencies: GitHub Git Data API over
 * fetch, local folder materialization, and a conflict-safe checkpoint.
 *
 * Usage:
 *   node github-harness.mjs status
 *   node github-harness.mjs pull [--force]
 *   node github-harness.mjs push [--force] [--message "text"]
 * Config: ~/.faberloom/github.json { "repo": "owner/repo", "branch": "main",
 * "token": "github_pat_...", "root": "optional/visible/folder" }
 * or env FABERLOOM_GITHUB_REPO / _BRANCH / _TOKEN / _ROOT.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'

const API = (process.env.FABERLOOM_GITHUB_API || 'https://api.github.com').replace(/\/$/, '')
const MAX_BLOB = 100 * 1024 * 1024
// Files larger than this are stored as content-addressed chunks under
// harness/.chunks/<sha256>/part-NNNNN with their layout in harness/.large.json.
// 32 MiB keeps the base64 JSON upload body below GitHub's API gateway limit.
const CHUNK_BYTES = 32 * 1024 * 1024
const internalDirs = new Set(['.git', 'node_modules', '.faberloom', '.claude', '.agents', '.kimi', '.kimi-code', '.gemini'])

function die(message, code = 1) {
  const error = new Error(message)
  error.exitCode = code
  throw error
}

function loadConfig() {
  const home = homedir()
  let file = {}
  const configPath = process.env.FABERLOOM_GITHUB_CONFIG || join(home, '.faberloom', 'github.json')
  if (existsSync(configPath)) {
    try { file = JSON.parse(readFileSync(configPath, 'utf8')) } catch { file = {} }
  }
  const repo = String(process.env.FABERLOOM_GITHUB_REPO || file.repo || file.repository || '').trim()
  const branch = String(process.env.FABERLOOM_GITHUB_BRANCH || file.branch || 'main').trim() || 'main'
  const token = String(process.env.FABERLOOM_GITHUB_TOKEN || file.token || '').trim()
  const repoName = repo.split('/').pop() || repo
  const root = resolve(String(process.env.FABERLOOM_GITHUB_ROOT || file.root || join(home, 'FaberLoom', 'Harness', slug(repoName, 'repo'))))
  return { repo, branch, token, root, configPath }
}

function slug(value, fallback = 'space') {
  const s = String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64)
  return s || fallback
}

function posix(path) { return path.replace(/\\/g, '/').split('/').filter(part => part.length > 0 && part !== '.').join('/') }
function safeRel(path) {
  if (!path || path.startsWith('/') || /^[A-Za-z]:/.test(path)) return false
  return path.split('/').every(part => part.length > 0 && part !== '.' && part !== '..')
}
function sha256(bytes) { return createHash('sha256').update(bytes).digest('hex') }
function textOf(bytes) { return Buffer.from(bytes).toString('utf8') }
function bytesOf(text) { return new Uint8Array(Buffer.from(text, 'utf8')) }

function filesDigest(files) {
  const hash = createHash('sha256')
  for (const path of [...files.keys()].sort()) {
    hash.update(path); hash.update('\0')
    let bytes = files.get(path)
    if (path === 'harness.json') {
      try {
        const parsed = JSON.parse(textOf(bytes))
        delete parsed.generatedAt
        bytes = bytesOf(JSON.stringify(parsed))
      } catch { /* malformed harness.json hashes as-is */ }
    }
    hash.update(sha256(bytes)); hash.update('\n')
  }
  return hash.digest('hex')
}
function treeDigest(entries) {
  const hash = createHash('sha256')
  for (const path of [...entries.keys()].sort()) {
    hash.update(path); hash.update('\0'); hash.update(entries.get(path)); hash.update('\n')
  }
  return hash.digest('hex')
}

function statePath() {
  return process.env.FABERLOOM_GITHUB_STATE || join(homedir(), '.faberloom', 'github-harness-state.json')
}
function loadState(repo, branch) {
  const empty = { version: 1, repo, branch, lastCommit: null, remoteDigest: null, localDigest: null, spaces: {}, skills: [] }
  try {
    const all = JSON.parse(readFileSync(statePath(), 'utf8'))
    const state = all && typeof all === 'object' && all.repos ? all.repos[`${repo}@${branch}`] : all
    if (!state || state.repo !== repo || state.branch !== branch) return empty
    return { ...empty, ...state, spaces: state.spaces && typeof state.spaces === 'object' ? state.spaces : {}, skills: Array.isArray(state.skills) ? state.skills : [] }
  } catch { return empty }
}
function saveState(state) {
  const path = statePath()
  let all = { version: 1, repos: {} }
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (parsed && typeof parsed === 'object' && parsed.repos) all = parsed
  } catch { all = { version: 1, repos: {} } }
  all.repos[`${state.repo}@${state.branch}`] = state
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify(all, null, 2)}\n`, 'utf8')
}

async function github(token, path, init = {}, allowNotFound = false) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let response
    try {
      response = await fetch(`${API}${path}`, {
        ...init,
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'User-Agent': 'FaberLoom-Harness-CLI',
          'X-GitHub-Api-Version': '2022-11-28',
          ...(init.body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
      })
    } catch (error) {
      if (attempt < 2) { await new Promise(r => setTimeout(r, 400 * (attempt + 1))); continue }
      die(`No se pudo contactar con GitHub: ${error.message}`)
    }
    if (response.status === 404 && allowNotFound) return undefined
    if (response.ok) return response.status === 204 ? undefined : await response.json()
    if (response.status === 401) die('GitHub rechazó el token (401).')
    if (response.status === 403) die('El token no tiene permiso o se agotó la cuota de GitHub (403).')
    if (response.status === 404) die('No se encontró el repositorio o la rama (404).')
    if (response.status === 409 || response.status === 422) die('La rama cambió mientras se escribía; vuelve a intentar.')
    if (response.status >= 500 && attempt < 2) { await new Promise(r => setTimeout(r, 600 * (attempt + 1))); continue }
    die(`GitHub respondió ${response.status}.`)
  }
}

function encRef(branch) { return branch.split('/').map(encodeURIComponent).join('/') }
async function branchHead(config) {
  const ref = await github(config.token, `/repos/${config.repo}/git/ref/heads/${encRef(config.branch)}`, {}, true)
  const head = ref?.object?.sha
  if (typeof head !== 'string' || !head) return null
  const commit = await github(config.token, `/repos/${config.repo}/git/commits/${head}`)
  const treeSha = commit?.tree?.sha
  if (!treeSha) die('GitHub devolvió un commit sin árbol.')
  return { head, treeSha }
}
async function listTree(config, treeSha) {
  const first = await github(config.token, `/repos/${config.repo}/git/trees/${treeSha}?recursive=1`)
  if (first?.truncated !== true) return Array.isArray(first?.tree) ? first.tree : []
  const out = []; const queue = [treeSha]; const seen = new Set()
  while (queue.length) {
    const sha = queue.shift(); if (seen.has(sha)) continue; seen.add(sha)
    const page = await github(config.token, `/repos/${config.repo}/git/trees/${sha}`)
    for (const entry of page?.tree || []) {
      if (entry.type === 'tree' && entry.sha) queue.push(entry.sha)
      else if (entry.type === 'blob' && entry.path && entry.sha) out.push(entry)
    }
  }
  return out
}
async function remoteMeta(config) {
  const head = await branchHead(config)
  if (!head) return { head: null, treeSha: null, entries: new Map(), digest: null, prefix: 'harness' }
  const all = await listTree(config, head.treeSha)
  const blobs = all.filter(e => e.type === 'blob' && typeof e.path === 'string' && typeof e.sha === 'string')
  const marker = blobs.some(e => e.path === '.faberloom-sync.json')
  const hasHarness = blobs.some(e => e.path.startsWith('harness/')) || all.some(e => e.path === 'harness' && e.type === 'tree')
  const prefix = hasHarness ? 'harness' : marker ? 'harness' : ''
  const entries = new Map()
  for (const blob of blobs) {
    let path
    if (prefix === 'harness') {
      if (!blob.path.startsWith('harness/') || blob.path.length <= 8) continue
      path = blob.path.slice(8)
    } else {
      if (blob.path.startsWith('.github/')) continue
      path = blob.path
    }
    if (path) entries.set(path, blob.sha)
  }
  return { head: head.head, treeSha: head.treeSha, entries, digest: entries.size ? treeDigest(entries) : null, prefix }
}
async function downloadBlob(config, sha) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let response
    try {
      response = await fetch(`${API}/repos/${config.repo}/git/blobs/${sha}`, {
        headers: {
          Accept: 'application/vnd.github.raw+json',
          Authorization: `Bearer ${config.token}`,
          'User-Agent': 'FaberLoom-Harness-CLI',
          'X-GitHub-Api-Version': '2022-11-28',
        },
      })
    } catch (error) {
      if (attempt < 2) { await new Promise(r => setTimeout(r, 400 * (attempt + 1))); continue }
      die(`No se pudo contactar con GitHub: ${error.message}`)
    }
    if (response.ok) {
      const declared = Number(response.headers.get('content-length') || '')
      if (Number.isFinite(declared) && declared > MAX_BLOB) die('Un archivo supera el máximo de 100 MB de GitHub.')
      const bytes = new Uint8Array(await response.arrayBuffer())
      if (bytes.byteLength > MAX_BLOB) die('Un archivo supera el máximo de 100 MB de GitHub.')
      return bytes
    }
    if (response.status === 401) die('GitHub rechazó el token (401).')
    if (response.status === 403) die('El token no tiene permiso o se agotó la cuota de GitHub (403).')
    if (response.status === 404) die('No se encontró el repositorio o la rama (404).')
    if (response.status === 409 || response.status === 422) die('La rama cambió mientras se escribía; vuelve a intentar.')
    if (response.status >= 500 && attempt < 2) { await new Promise(r => setTimeout(r, 600 * (attempt + 1))); continue }
    die(`GitHub respondió ${response.status}.`)
  }
}
function joinBytes(parts) {
  return new Uint8Array(Buffer.concat(parts.map(part => Buffer.from(part.buffer, part.byteOffset, part.byteLength))))
}
async function remoteDownload(config) {
  const meta = await remoteMeta(config)
  if (!meta.entries.size) return { ...meta, files: new Map() }
  const items = [...meta.entries.entries()]
  const raw = new Map()
  let cursor = 0
  await Promise.all(Array.from({ length: Math.min(6, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor; cursor += 1
      const [path, sha] = items[index]
      raw.set(path, await downloadBlob(config, sha))
    }
  }))
  const files = new Map()
  let large = {}
  if (raw.has('.large.json')) {
    try { large = JSON.parse(textOf(raw.get('.large.json'))) } catch { die('El manifiesto .large.json no es JSON válido.') }
    if (!large || typeof large !== 'object' || Array.isArray(large)) die('El manifiesto .large.json no es válido.')
  }
  for (const [rawLogical, entry] of Object.entries(large)) {
    const logical = posix(rawLogical)
    if (!safeRel(logical)) continue
    const rawChunks = entry && Array.isArray(entry.chunks) ? entry.chunks : []
    const chunks = rawChunks.map(chunk => posix(String(chunk)))
    if (chunks.length === 0) die(`github-chunk-missing: falta una parte de ${logical}.`)
    const parts = []
    let total = 0
    for (const chunkPath of chunks) {
      if (!safeRel(chunkPath)) die(`github-chunk-missing: parte inválida en ${logical}.`)
      const part = raw.get(chunkPath)
      if (part === undefined) die(`github-chunk-missing: falta la parte ${chunkPath} de ${logical}.`)
      parts.push(part); total += part.byteLength
    }
    if (total !== Number(entry.size ?? 0)) die(`github-chunk-size-mismatch: el tamaño de ${logical} no coincide.`)
    const assembled = joinBytes(parts)
    if (typeof entry.sha256 === 'string' && entry.sha256.length > 0 && sha256(assembled) !== entry.sha256) {
      die(`github-chunk-hash-mismatch: el hash de ${logical} no coincide.`)
    }
    files.set(logical, assembled)
  }
  for (const [path, value] of raw) {
    if (path === '.large.json' || path.startsWith('.chunks/')) continue
    if (files.has(path)) continue
    files.set(path, value)
  }
  return { ...meta, files }
}
async function uploadBlob(config, bytes) {
  if (bytes.byteLength > MAX_BLOB) die('Un bloque del harness supera el máximo de GitHub.')
  const created = await github(config.token, `/repos/${config.repo}/git/blobs`, {
    method: 'POST', body: JSON.stringify({ content: Buffer.from(bytes).toString('base64'), encoding: 'base64' }),
  })
  if (!created?.sha) die('GitHub no devolvió el identificador del archivo.')
  return created.sha
}
async function remoteWrite(config, files, message, options = {}) {
  const current = await branchHead(config)
  if (!options.force) {
    if (options.expectedHead && current?.head !== options.expectedHead) die('GitHub avanzó desde la última comparación; vuelve a comprobar el estado.')
    if (options.expectedHead === null && current) die('La rama ya tiene commits; vuelve a comprobar el estado.')
  }
  const items = [...files.entries()].sort(([a], [b]) => a.localeCompare(b))
  const written = new Map()
  const large = {}
  let cursor = 0
  await Promise.all(Array.from({ length: Math.min(4, Math.max(1, items.length)) }, async () => {
    while (cursor < items.length) {
      const index = cursor; cursor += 1
      const [rawPath, bytes] = items[index]
      const path = posix(rawPath)
      if (!safeRel(path)) continue
      if (path === '.large.json' || path.startsWith('.chunks/')) continue
      const size = bytes.byteLength
      if (size > CHUNK_BYTES) {
        const digest = sha256(bytes)
        const chunks = []
        let part = 0
        for (let offset = 0; offset < size; offset += CHUNK_BYTES) {
          const slice = bytes.subarray(offset, Math.min(size, offset + CHUNK_BYTES))
          const chunkPath = `.chunks/${digest}/part-${String(part).padStart(5, '0')}`
          if (!written.has(chunkPath)) written.set(chunkPath, await uploadBlob(config, slice))
          chunks.push(chunkPath)
          part += 1
        }
        large[path] = { size, sha256: digest, chunks }
      } else {
        written.set(path, await uploadBlob(config, bytes))
      }
    }
  }))
  const largeKeys = Object.keys(large).sort()
  if (largeKeys.length > 0) {
    const sorted = {}
    for (const key of largeKeys) sorted[key] = large[key]
    written.set('.large.json', await uploadBlob(config, bytesOf(JSON.stringify(sorted, null, 2) + '\n')))
  }
  const entries = [...written.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([path, sha]) => ({ path, mode: '100644', type: 'blob', sha }))
  const subtree = await github(config.token, `/repos/${config.repo}/git/trees`, {
    method: 'POST', body: JSON.stringify({ tree: entries }),
  })
  if (!subtree?.sha) die('GitHub no devolvió el árbol del harness.')
  const rootBody = { tree: [{ path: 'harness', mode: '040000', type: 'tree', sha: subtree.sha }] }
  if (current) rootBody.base_tree = current.treeSha
  const root = await github(config.token, `/repos/${config.repo}/git/trees`, { method: 'POST', body: JSON.stringify(rootBody) })
  if (!root?.sha) die('GitHub no devolvió el árbol raíz.')
  const commit = await github(config.token, `/repos/${config.repo}/git/commits`, {
    method: 'POST',
    body: JSON.stringify({ message: message || 'faberloom harness sync', tree: root.sha, parents: current ? [current.head] : [] }),
  })
  if (!commit?.sha) die('GitHub no devolvió el commit.')
  if (!current) {
    await github(config.token, `/repos/${config.repo}/git/refs`, { method: 'POST', body: JSON.stringify({ ref: `refs/heads/${config.branch}`, sha: commit.sha }) })
  } else {
    await github(config.token, `/repos/${config.repo}/git/refs/heads/${encRef(config.branch)}`, {
      method: 'PATCH', body: JSON.stringify({ sha: commit.sha, force: options.force === true }),
    })
  }
  return { commit: commit.sha, treeDigest: treeDigest(written) }
}

// ---- Bundle parsing / building (same harness layout as the product) ----

function unquote(s) {
  const t = String(s || '').trim()
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) { try { return JSON.parse(t) } catch { return t.slice(1, -1) } }
  if (t.length >= 2 && t.startsWith("'") && t.endsWith("'")) return t.slice(1, -1).replace(/''/g, "'")
  return t
}
function parseFrontmatter(source) {
  const text = String(source || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  if (!text.startsWith('---\n')) return { fields: {}, lists: {}, body: text.trim() }
  const close = text.indexOf('\n---', 4)
  if (close < 0) return { fields: {}, lists: {}, body: text.trim() }
  const front = text.slice(4, close)
  const bodyStart = text.indexOf('\n', close + 4)
  const body = bodyStart < 0 ? '' : text.slice(bodyStart + 1).trim()
  const fields = {}; const lists = {}; const lines = front.split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    const m = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(lines[i])
    if (!m) continue
    const key = m[1]; const raw = (m[2] || '').trim()
    if (raw) {
      if (raw.startsWith('[') && raw.endsWith(']')) lists[key] = raw.slice(1, -1).split(',').map(unquote).filter(Boolean)
      else fields[key] = unquote(raw)
      continue
    }
    const items = []
    for (let j = i + 1; j < lines.length; j += 1) {
      const item = /^\s*-\s+(.+)$/.exec(lines[j]); if (!item) break
      items.push(unquote(item[1])); i = j
    }
    if (items.length) lists[key] = items
  }
  return { fields, lists, body }
}
function parseAgentMd(source, fallback) {
  const { fields, lists, body } = parseFrontmatter(source)
  const name = (fields.name || fallback || '').trim()
  const responsibility = (body || fields.responsibility || fields.description || '').trim()
  if (!name || !responsibility) return undefined
  const tools = lists.tools || (fields.tools ? fields.tools.split(',').map(s => s.trim()).filter(Boolean) : [])
  return {
    name, responsibility, tools,
    skills: (lists.skills || []).map(s => slug(s, s)).filter(Boolean),
    ...(fields.provider ? { provider: fields.provider } : {}),
    ...(fields.model ? { model: fields.model } : {}),
  }
}
function renderAgentMd(agent) {
  const lines = ['---', `name: ${agent.name}`, `description: ${agent.responsibility.replace(/\s+/g, ' ').trim()}`]
  if (agent.skills?.length) { lines.push('skills:'); for (const s of agent.skills) lines.push(`  - ${s}`) }
  if (agent.tools?.length) { lines.push('tools:'); for (const t of agent.tools) lines.push(`  - ${t}`) }
  if (agent.provider) lines.push(`provider: ${agent.provider}`)
  if (agent.model) lines.push(`model: ${agent.model}`)
  lines.push('---', '', agent.responsibility.trim(), '')
  return lines.join('\n')
}
function parseJson(bytes) { try { return JSON.parse(textOf(bytes)) } catch { return undefined } }
function parseReferences(value) {
  const record = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  const pick = (map) => {
    const out = {}
    if (map && typeof map === 'object' && !Array.isArray(map)) {
      for (const [key, label] of Object.entries(map)) {
        if (String(key).trim() && typeof label === 'string' && label.trim()) out[key] = label.trim()
      }
    }
    return out
  }
  return { agents: pick(record.agents), spaces: pick(record.spaces), routines: pick(record.routines), workflows: pick(record.workflows) }
}
function stripBlock(s) { return String(s || '').replace(/<!--\s*faberloom:begin[\s\S]*?<!--\s*faberloom:end\s*-->/g, '').replace(/<!--\s*faberloom-harness:begin[\s\S]*?<!--\s*faberloom-harness:end\s*-->/g, '').trim() }

const KNOWLEDGE_HUB_AREAS = {
  '0_grupo': { slug: 'grupo', title: 'Grupo' },
  '0_shared': { slug: 'shared', title: 'Shared' },
  '1_ranawalk': { slug: 'ranawalk', title: 'Rana Walk' },
  '2_b2b': { slug: 'b2b', title: 'B2B' },
  '3_faberloom': { slug: 'faberloom', title: 'FaberLoom' },
  '4_gobernanza': { slug: 'gobernanza', title: 'Gobernanza' },
  '5_kbinfra': { slug: 'kbinfra', title: 'KB Infra' },
  '6_mwtone': { slug: 'mwtone', title: 'MWT.ONE' },
  '_archive': { slug: 'archivo', title: 'Archivo' },
}
function isKnowledgeHub(paths) {
  if (paths.includes('kb/IDX_ROOT.md')) return true
  if (!paths.includes('CLAUDE.md')) return false
  return paths.some(p => /^kb\/[^/]+\/IDX_[^/]*\.md$/.test(p))
}
function hubSectionLabel(name) {
  const cleaned = String(name || '').replace(/^[0-9_]+/, '').replace(/_+$/, '').replace(/_/g, ' ').trim()
  return cleaned || String(name || '').trim()
}
function capitalizeWords(value) {
  return String(value || '').split(' ').map(w => w ? w[0].toUpperCase() + w.slice(1) : w).join(' ')
}
function firstMarkdownHeading(source) {
  const text = String(source || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  for (const line of text.split('\n')) {
    const match = /^#[ \t]+(.+?)[ \t]*$/.exec(line)
    if (match) return match[1].trim()
  }
  return ''
}
function emptyReferences() { return { agents: {}, spaces: {}, routines: {}, workflows: {} } }
function knowledgeHubSpace(fields) {
  return {
    slug: fields.slug, title: fields.title, parent: fields.parent, context: fields.context,
    prompt: fields.prompt || '', inheritContext: true, agentName: null,
    agents: [], skills: [], workflows: [], routines: [], commands: {},
    files: fields.files, references: emptyReferences(),
  }
}
function hubDir() { return { files: {}, dirs: new Map() } }
function insertHubFile(root, rel, bytes) {
  const segments = String(rel || '').split('/').filter(part => part.length > 0)
  if (!segments.length) return
  let current = root
  for (const dir of segments.slice(0, -1)) {
    let next = current.dirs.get(dir)
    if (!next) { next = hubDir(); current.dirs.set(dir, next) }
    current = next
  }
  current.files[segments[segments.length - 1]] = bytes
}
// Knowledge hub layout: root Space takes CLAUDE.md and every file outside kb/,
// each kb/<area>/ is a child Space and every folder level below an area is a
// nested sub-Space of the folder that contains it. Files stay documents; no
// agents, skills, workflows or routines are inferred from knowledge folders.
function parseKnowledgeHub(paths, files, fallbackTitle) {
  const spaces = []
  const used = []
  const unique = (base) => {
    let name = base
    for (let n = 2; used.includes(name); n += 1) name = `${base}-${n}`
    used.push(name)
    return name
  }
  const rootSlug = unique(slug(fallbackTitle, 'space'))
  const readme = files.get('README.md')
  const heading = readme ? firstMarkdownHeading(textOf(readme)) : ''
  const claude = files.get('CLAUDE.md')
  const rootPrompt = claude ? stripBlock(textOf(claude)) : ''
  const rootFiles = {}
  const areas = new Map()
  for (const p of paths) {
    if (p.startsWith('kb/')) {
      const rest = p.slice(3)
      const slash = rest.indexOf('/')
      if (slash < 0) {
        if (rest.length > 0 && files.get(p) !== undefined) rootFiles[p] = files.get(p)
        continue
      }
      const area = rest.slice(0, slash)
      const child = rest.slice(slash + 1)
      if (!area || !child) continue
      const bytes = files.get(p)
      if (bytes === undefined) continue
      let tree = areas.get(area)
      if (!tree) { tree = hubDir(); areas.set(area, tree) }
      insertHubFile(tree, child, bytes)
      continue
    }
    const slash = p.indexOf('/')
    if (slash < 0) {
      if (p === 'CLAUDE.md' || p === 'AGENTS.md' || p === 'GEMINI.md' || p.startsWith('.git')) continue
      if (files.get(p) !== undefined) rootFiles[p] = files.get(p)
      continue
    }
    const top = p.slice(0, slash)
    if (top === '.git' || top === '.claude' || top === '.obsidian' || top === 'node_modules') continue
    if (files.get(p) !== undefined) rootFiles[p] = files.get(p)
  }
  spaces.push(knowledgeHubSpace({
    slug: rootSlug, title: heading || fallbackTitle, parent: null,
    context: { layout: 'knowledge-hub', repo: fallbackTitle }, prompt: rootPrompt, files: rootFiles,
  }))
  const emitChildren = (parent, parentSlug, folderPrefix, rawArea) => {
    const childTitles = []
    for (const rawSection of [...parent.dirs.keys()].sort()) {
      const node = parent.dirs.get(rawSection) || hubDir()
      const mappedSection = KNOWLEDGE_HUB_AREAS[rawSection]
      const sectionLabel = hubSectionLabel(rawSection)
      const sectionSlug = unique(`${parentSlug}-${mappedSection ? mappedSection.slug : slug(sectionLabel, slug(rawSection, 'section'))}`)
      const titleBase = mappedSection ? mappedSection.title : sectionLabel
      let sectionTitle = titleBase
      for (let suffix = 2; childTitles.includes(sectionTitle); suffix += 1) sectionTitle = `${titleBase} (${suffix})`
      childTitles.push(sectionTitle)
      const folder = folderPrefix ? `${folderPrefix}/${rawSection}` : rawSection
      spaces.push(knowledgeHubSpace({
        slug: sectionSlug, title: sectionTitle,
        parent: parentSlug, context: { area: rawArea, folder }, files: { ...node.files },
      }))
      emitChildren(node, sectionSlug, folder, rawArea)
    }
  }
  for (const rawArea of [...areas.keys()].sort()) {
    const tree = areas.get(rawArea) || hubDir()
    const mappedArea = KNOWLEDGE_HUB_AREAS[rawArea]
    const areaLabel = hubSectionLabel(rawArea)
    const areaSlug = unique(mappedArea ? mappedArea.slug : slug(areaLabel, slug(rawArea, 'area')))
    const areaTitle = mappedArea ? mappedArea.title : capitalizeWords(areaLabel)
    spaces.push(knowledgeHubSpace({
      slug: areaSlug, title: areaTitle, parent: rootSlug, context: { area: rawArea }, files: { ...tree.files },
    }))
    emitChildren(tree, areaSlug, '', rawArea)
  }
  return spaces
}

function parseBundle(input, fallbackTitle) {
  let files = new Map()
  for (const [p, b] of input) { const path = posix(p); if (path) files.set(path, b) }
  if ([...files.keys()].some(p => p === 'harness' || p.startsWith('harness/'))) {
    const stripped = new Map()
    for (const [p, b] of files) if (p.startsWith('harness/') && p.length > 8) stripped.set(p.slice(8), b)
    files = stripped
  }
  const paths = [...files.keys()]
  const explicit = [...new Set(paths.filter(p => p === 'space.json' || p.endsWith('/space.json') || p === '.faberloom/harness.json' || p.endsWith('/.faberloom/harness.json'))
    .map(p => p.replace(/(?:^|\/)(?:space|\.faberloom\/harness)\.json$/, '').replace(/\/$/, '')))]
  const spaces = []; const seen = new Set()
  function parseDir(dir, slugHint, parentSlug, titleHint, skip = []) {
    const prefix = dir ? `${dir}/` : ''
    const local = new Map()
    for (const p of paths) {
      if (!p.startsWith(prefix)) continue
      const rel = p.slice(prefix.length)
      if (!rel || skip.some(s => p.startsWith(s))) continue
      local.set(rel, files.get(p))
    }
    const meta = parseJson(local.get('space.json')) || {}
    const manifest = parseJson(local.get('.faberloom/harness.json'))
    const references = parseReferences(parseJson(local.get('references.json')) || meta.references)
    const title = (typeof meta.title === 'string' && meta.title.trim()) || (typeof manifest?.scope?.title === 'string' && manifest.scope.title.trim()) || titleHint
    const instr = local.get('AGENTS.md') || local.get('CLAUDE.md')
    const instructions = instr ? stripBlock(textOf(instr)) : ''
    const context = {}
    if (meta.context && typeof meta.context === 'object' && !Array.isArray(meta.context)) {
      for (const [k, v] of Object.entries(meta.context)) if (typeof v === 'string') context[k] = v
    }
    const agents = []; const consumed = new Set(); const agentRoots = ['agents/', 'agents-shared/', '.agents/agents/', '.claude/agents/', 'catalog/agents/']
    for (const [rel, bytes] of local) {
      if (!rel.toLowerCase().endsWith('.md')) continue
      let agentRel
      for (const root of agentRoots) if (rel.startsWith(root)) { agentRel = rel.slice(root.length); break }
      if (!agentRel && rel.startsWith('.agents/') && !rel.startsWith('.agents/skills/') && !rel.startsWith('.agents/agents/') && !rel.startsWith('.agents/rules/')) agentRel = rel.slice(8)
      if (!agentRel || agentRel.includes('/')) continue
      consumed.add(rel)
      const spec = parseAgentMd(textOf(bytes), agentRel.replace(/\.md$/i, ''))
      if (spec) agents.push(spec)
    }
    const skills = []; const skillRoots = ['skills/', 'skills-shared/', '.agents/skills/', '.claude/skills/', 'catalog/skills/']
    const skillMap = new Map()
    for (const [rel, bytes] of local) {
      if (consumed.has(rel)) continue
      let rest
      for (const root of skillRoots) if (rel.startsWith(root)) { rest = rel.slice(root.length); break }
      if (!rest) continue
      const i = rest.indexOf('/'); if (i <= 0) continue
      const folder = rest.slice(0, i); const inner = rest.slice(i + 1); if (!inner) continue
      consumed.add(rel)
      const bucket = skillMap.get(folder) || new Map(); bucket.set(inner, bytes); skillMap.set(folder, bucket)
    }
    for (const [folder, map] of skillMap) {
      const skillFile = map.get('SKILL.md'); if (!skillFile) continue
      const front = parseFrontmatter(textOf(skillFile))
      const name = slug(front.fields.name || folder, slug(folder, 'skill'))
      const out = {}
      for (const [inner, bytes] of map) if (inner !== '.dsh-skill-install.json') out[inner] = bytes
      skills.push({ name, files: out })
    }
    const workflows = []; const routines = []; const commands = {}; const outFiles = {}
    const excluded = ['.faberloom/', '.git/', '.github/', 'node_modules/', '.kimi/', '.kimi-code/', '.gemini/']
    const skipFiles = new Set(['space.json', 'harness.json', 'references.json', 'CLAUDE.md', 'AGENTS.md', 'GEMINI.md', '.claude/settings.json'])
    for (const [rel, bytes] of local) {
      if (consumed.has(rel) || skipFiles.has(rel) || excluded.some(x => rel.startsWith(x))) continue
      if (rel.startsWith('.claude/agents/') || rel.startsWith('.claude/skills/') || rel.startsWith('.agents/')) continue
      if (rel.startsWith('workflows/') || rel.startsWith('flows/')) {
        if (!rel.toLowerCase().endsWith('.json')) continue
        consumed.add(rel)
        const p = parseJson(bytes) || {}
        const name = (typeof p.name === 'string' && p.name.trim()) || rel.split('/').pop().replace(/\.json$/i, '')
        workflows.push({ name, json: textOf(bytes) }); continue
      }
      if (rel.startsWith('routines/')) {
        if (!rel.toLowerCase().endsWith('.json')) continue
        consumed.add(rel)
        const p = parseJson(bytes); if (!p || typeof p !== 'object' || Array.isArray(p)) continue
        const name = (typeof p.name === 'string' && p.name.trim()) || rel.split('/').pop().replace(/\.json$/i, '')
        routines.push({ name, raw: p }); continue
      }
      if (rel.startsWith('commands/') || rel.startsWith('.claude/commands/')) {
        const inner = posix(rel.replace(/^(commands|\.claude\/commands)\//, ''))
        if (safeRel(inner)) commands[inner] = bytes
        continue
      }
      const fileRel = posix(rel.startsWith('files/') ? rel.slice(6) : rel)
      if (fileRel && safeRel(fileRel)) outFiles[fileRel] = bytes
    }
    if (seen.has(dir)) return
    seen.add(dir)
    spaces.push({
      slug: slugHint, title, parent: parentSlug, context,
      prompt: typeof meta.prompt === 'string' ? meta.prompt : instructions,
      inheritContext: meta.inheritContext !== false,
      agentName: typeof meta.agent === 'string' ? meta.agent : (typeof meta.agentName === 'string' ? meta.agentName : null),
      agents, skills, workflows, routines, commands, files: outFiles, references,
    })
  }
  function addWithSubs(dir, slugHint, parent, title) {
    const subPrefix = dir ? `${dir}/subspaces/` : 'subspaces/'
    parseDir(dir, slugHint, parent, title, [subPrefix])
    const subs = new Set()
    for (const p of paths) {
      if (!p.startsWith(subPrefix)) continue
      const child = p.slice(subPrefix.length).split('/')[0]
      if (child) subs.add(`${subPrefix}${child}`)
    }
    for (const childDir of [...subs].sort()) {
      const base = slug(childDir.split('/').pop(), 'space')
      let used = spaces.map(s => s.slug)
      let name = base; for (let n = 2; used.includes(name); n += 1) name = `${base}-${n}`
      addWithSubs(childDir, name, slugHint, base.replace(/-/g, ' '))
    }
  }
  if (explicit.length) {
    const dirToSlug = new Map(); const metaByDir = new Map(); const used = []
    for (const dir of explicit) {
      const prefix = dir ? `${dir}/` : ''
      const meta = parseJson(files.get(`${prefix}space.json`)) || {}
      metaByDir.set(dir, meta)
      const manifest = parseJson(files.get(`${prefix}.faberloom/harness.json`))
      const title = (typeof meta.title === 'string' && meta.title.trim()) || manifest?.scope?.title || (dir.split('/').pop() || fallbackTitle).replace(/-/g, ' ')
      const metaSlug = typeof meta.slug === 'string' ? meta.slug.trim() : ''
      const dirName = dir.split('/').pop() || ''
      const base = slug(metaSlug || dirName || title, 'space'); let name = base; for (let n = 2; used.includes(name); n += 1) name = `${base}-${n}`
      used.push(name); dirToSlug.set(dir, name)
    }
    const parentOf = new Map()
    for (const dir of explicit) {
      const meta = metaByDir.get(dir) || {}
      let parent = null
      if (typeof meta.parent === 'string' && meta.parent.trim()) {
        const raw = meta.parent.trim()
        if (dirToSlug.has(raw)) parent = dirToSlug.get(raw)
        else {
          const hit = explicit.find(d => dirToSlug.get(d) === slug(raw, '') || (d.split('/').pop() || '') === raw)
          if (hit !== undefined) parent = dirToSlug.get(hit)
        }
      }
      if (!parent) {
        const anc = explicit.filter(d => d !== dir && d && dir.startsWith(`${d}/`)).sort((a, b) => b.length - a.length)[0]
        if (anc !== undefined) parent = dirToSlug.get(anc)
      }
      parentOf.set(dir, parent)
    }
    const pending = [...explicit]; const done = new Set(); let guard = 0
    while (pending.length && guard < explicit.length * explicit.length + 4) {
      guard += 1
      let progressed = false
      for (let i = 0; i < pending.length; i += 1) {
        const dir = pending[i]
        const parent = parentOf.get(dir) || null
        if (parent && !done.has(parent)) continue
        pending.splice(i, 1); i -= 1
        const meta = metaByDir.get(dir) || {}
        const prefixMeta = dir ? `${dir}/` : ''
        const title = (typeof meta.title === 'string' && meta.title.trim()) || parseJson(files.get(`${prefixMeta}.faberloom/harness.json`))?.scope?.title || dirToSlug.get(dir)
        const nested = explicit.filter(d => d !== dir && d && dir.startsWith(`${d}/`))
        const skip = nested.map(d => `${d}/`)
        parseDir(dir, dirToSlug.get(dir), parent, title, skip)
        done.add(dirToSlug.get(dir)); progressed = true
      }
      if (!progressed) break
    }
    for (const dir of pending) {
      const meta = metaByDir.get(dir) || {}
      const prefixMeta = dir ? `${dir}/` : ''
      const title = (typeof meta.title === 'string' && meta.title.trim()) || parseJson(files.get(`${prefixMeta}.faberloom/harness.json`))?.scope?.title || dirToSlug.get(dir)
      parseDir(dir, dirToSlug.get(dir), null, title, [])
    }
  } else if (isKnowledgeHub(paths)) {
    return parseKnowledgeHub(paths, files, fallbackTitle)
  } else if (paths.some(p => p.startsWith('spaces/')) && !paths.some(p => /^(agents|skills|commands|workflows|routines|files)\//.test(p))) {
    const children = new Set()
    for (const p of paths) {
      if (!p.startsWith('spaces/')) continue
      const child = p.slice(7).split('/')[0]; if (child) children.add(`spaces/${child}`)
    }
    for (const childDir of [...children].sort()) {
      const base = slug(childDir.split('/').pop(), 'space')
      let used = spaces.map(s => s.slug); let name = base; for (let n = 2; used.includes(name); n += 1) name = `${base}-${n}`
      addWithSubs(childDir, name, null, base.replace(/-/g, ' '))
    }
  } else {
    const rootSlug = slug(fallbackTitle, 'space')
    addWithSubs('', rootSlug, null, fallbackTitle)
  }
  return spaces
}

function buildBundle(title, spaces) {
  const files = new Map()
  const put = (p, value) => { const s = posix(p); if (safeRel(s)) files.set(s, typeof value === 'string' ? bytesOf(value) : value) }
  put('harness.json', JSON.stringify({ schema: 1, kind: 'faberloom-harness', title, generatedAt: new Date().toISOString(), spaces: spaces.map(s => ({ slug: s.slug, title: s.title, parent: s.parent, path: `spaces/${s.slug}` })) }, null, 2) + '\n')
  for (const space of spaces) {
    const base = `spaces/${space.slug}`
    put(`${base}/space.json`, JSON.stringify({ schema: 1, title: space.title, parent: space.parent, context: space.context || {}, prompt: space.prompt || '', inheritContext: space.inheritContext !== false, ...(space.agentName ? { agent: space.agentName } : {}) }, null, 2) + '\n')
    const refs = parseReferences(space.references)
    if (['agents', 'spaces', 'routines', 'workflows'].some(key => Object.keys(refs[key]).length > 0)) {
      put(`${base}/references.json`, JSON.stringify({ schema: 1, ...refs }, null, 2) + '\n')
    }
    const lines = [`# ${space.title}`, '']
    if (space.prompt?.trim()) lines.push(space.prompt.trim(), '')
    const ctx = Object.entries(space.context || {}).sort(([a], [b]) => a.localeCompare(b))
    if (ctx.length) { lines.push('## Contexto', ''); for (const [k, v] of ctx) lines.push(`### ${k}`, '', String(v).trim(), '') }
    const instructions = lines.join('\n').trim() + '\n'
    put(`${base}/AGENTS.md`, instructions); put(`${base}/CLAUDE.md`, instructions)
    const agentSlugs = new Set()
    for (const agent of space.agents || []) {
      let n = slug(agent.name, 'agent'); const baseN = n
      for (let i = 2; agentSlugs.has(n); i += 1) n = `${baseN}-${i}`
      agentSlugs.add(n); put(`${base}/agents/${n}.md`, renderAgentMd(agent))
    }
    for (const skill of space.skills || []) {
      for (const [rel, bytes] of Object.entries(skill.files || {})) put(`${base}/skills/${slug(skill.name, 'skill')}/${posix(rel)}`, bytes)
    }
    const usedW = new Set()
    for (const w of space.workflows || []) {
      let n = slug(w.name, 'workflow'); const b = n; for (let i = 2; usedW.has(n); i += 1) n = `${b}-${i}`
      usedW.add(n); put(`${base}/workflows/${n}.json`, w.json.endsWith('\n') ? w.json : w.json + '\n')
    }
    const usedR = new Set()
    for (const r of space.routines || []) {
      let n = slug(r.name, 'routine'); const b = n; for (let i = 2; usedR.has(n); i += 1) n = `${b}-${i}`
      usedR.add(n); put(`${base}/routines/${n}.json`, JSON.stringify(r.raw, null, 2) + '\n')
    }
    for (const [rel, bytes] of Object.entries(space.commands || {})) put(`${base}/commands/${posix(rel)}`, bytes)
    for (const [rel, bytes] of Object.entries(space.files || {})) put(`${base}/files/${posix(rel)}`, bytes)
  }
  return files
}

// ---- Local visible folders ----

function walkFiles(root, skipDirs = internalDirs, skipAbs = new Set()) {
  const out = []
  const visit = (dir, rel, depth) => {
    if (depth > 14) return
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name
      const childPath = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (!skipDirs.has(entry.name) && !skipAbs.has(resolve(childPath))) visit(childPath, childRel, depth + 1)
      } else if (entry.isFile()) out.push(childRel)
    }
  }
  visit(root, '', 0); out.sort(); return out
}

function readLocalFolders(config, state) {
  const root = config.root
  if (!existsSync(root)) return []
  const folders = []
  const known = new Map(Object.entries(state.spaces || {}).map(([slugName, entry]) => [resolve(entry.folder), { slug: slugName, parent: entry.parent || null }]))
  const folderMeta = (folder) => {
    try { return JSON.parse(readFileSync(join(folder, '.faberloom', 'github-space.json'), 'utf8')) } catch { return {} }
  }
  const isSpaceFolder = (folder, isRootChild) => {
    if (known.has(resolve(folder))) return true
    if (existsSync(join(folder, '.faberloom', 'github-space.json')) || existsSync(join(folder, '.faberloom', 'harness.json'))) return true
    if (!isRootChild) return false
    return existsSync(join(folder, '.claude')) || existsSync(join(folder, 'AGENTS.md')) || existsSync(join(folder, 'CLAUDE.md'))
      || existsSync(join(folder, 'agents')) || existsSync(join(folder, 'skills')) || existsSync(join(folder, 'workflows')) || existsSync(join(folder, 'routines'))
  }
  const addSpace = (folder, parentSlug, forcedSlug) => {
    const meta = folderMeta(folder)
    const manifest = (() => { try { return JSON.parse(readFileSync(join(folder, '.faberloom', 'harness.json'), 'utf8')) } catch { return {} } })()
    const title = meta.title || manifest?.scope?.title || basename(folder)
    const slugName = forcedSlug || meta.slug || known.get(resolve(folder))?.slug || slug(title, 'space')
    const childFolders = []
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (!entry.isDirectory() || internalDirs.has(entry.name)) continue
      const child = join(folder, entry.name)
      if (existsSync(join(child, '.faberloom', 'github-space.json'))) childFolders.push(child)
    }
    const childSlugs = new Set()
    const agents = []
    const agentRoots = ['.claude/agents', 'agents']
    for (const ar of agentRoots) {
      const dir = join(folder, ar)
      if (!existsSync(dir) || !statSync(dir).isDirectory()) continue
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue
        const spec = parseAgentMd(readFileSync(join(dir, entry.name), 'utf8'), entry.name.replace(/\.md$/i, ''))
        if (spec) agents.push(spec)
      }
    }
    const skills = []
    for (const sr of ['.claude/skills', 'skills']) {
      const dir = join(folder, sr)
      if (!existsSync(dir) || !statSync(dir).isDirectory()) continue
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        const skillDir = join(dir, entry.name)
        if (!existsSync(join(skillDir, 'SKILL.md'))) continue
        const map = {}
        for (const rel of walkFiles(skillDir, new Set(['node_modules', '.git']))) {
          if (rel === '.dsh-skill-install.json') continue
          map[rel] = new Uint8Array(readFileSync(join(skillDir, rel)))
        }
        const skillName = slug(entry.name, 'skill')
        if (!skills.some(s => s.name === skillName)) skills.push({ name: skillName, files: map })
      }
    }
    const workflows = []
    for (const wr of ['workflows', 'flows']) {
      const dir = join(folder, wr)
      if (!existsSync(dir) || !statSync(dir).isDirectory()) continue
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.json')) continue
        const json = readFileSync(join(dir, entry.name), 'utf8')
        let name = entry.name.replace(/\.json$/i, '')
        try { const p = JSON.parse(json); if (typeof p.name === 'string' && p.name.trim()) name = p.name.trim() } catch { /* filename names it */ }
        workflows.push({ name, json })
      }
    }
    const routines = []
    {
      const dir = join(folder, 'routines')
      if (existsSync(dir) && statSync(dir).isDirectory()) {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.json')) continue
          try {
            const raw = JSON.parse(readFileSync(join(dir, entry.name), 'utf8'))
            if (raw && typeof raw === 'object' && !Array.isArray(raw)) routines.push({ name: raw.name || entry.name.replace(/\.json$/i, ''), raw })
          } catch { /* skip malformed routine */ }
        }
      }
    }
    const commands = {}; const outFiles = {}
    const skipFiles = new Set(['AGENTS.md', 'CLAUDE.md', 'GEMINI.md', 'space.json', 'harness.json', 'references.json'])
    const childSpacePaths = new Set(childFolders.map(child => resolve(child)))
    for (const rel of walkFiles(folder, internalDirs, childSpacePaths)) {
      const first = rel.split('/')[0]
      if (first === 'workflows' || first === 'routines' || first === 'flows') continue
      if (skipFiles.has(rel)) continue
      if (first === 'commands' && rel.length > 9) { commands[rel.slice(9)] = new Uint8Array(readFileSync(join(folder, rel))); continue }
      outFiles[rel] = new Uint8Array(readFileSync(join(folder, rel)))
    }
    const spec = {
      slug: slugName, title, parent: parentSlug,
      context: meta.context && typeof meta.context === 'object' ? meta.context : {},
      prompt: typeof meta.prompt === 'string' ? meta.prompt : '',
      inheritContext: meta.inheritContext !== false,
      agentName: typeof meta.agent === 'string' ? meta.agent : null,
      agents, skills, workflows, routines, commands, files: outFiles, folder,
      references: parseReferences(meta.references),
    }
    folders.push(spec)
    for (const child of childFolders) addSpace(child, slugName)
  }
  const rootFolders = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || internalDirs.has(entry.name)) continue
    const folder = join(root, entry.name)
    if (isSpaceFolder(folder, true)) rootFolders.push(folder)
  }
  for (const folder of rootFolders) addSpace(folder, null, known.get(resolve(folder))?.slug)
  return folders
}

function localBundle(config, state) {
  const spaces = readLocalFolders(config, state)
  const title = config.repo.split('/').pop() || 'harness'
  return { spaces, files: buildBundle(title, spaces) }
}

function importToFolders(config, parsed, state) {
  const root = config.root
  mkdirSync(root, { recursive: true })
  const folders = { ...(state.spaces || {}) }
  const bySlug = new Map(parsed.map(s => [s.slug, s]))
  const depth = (s) => { let d = 0, cur = s, seen = new Set(); while (cur?.parent && !seen.has(cur.slug)) { seen.add(cur.slug); cur = bySlug.get(cur.parent); d += 1 } return d }
  const ordered = [...parsed].sort((a, b) => depth(a) - depth(b))
  let filesWritten = 0
  for (const space of ordered) {
    const parent = space.parent ? folders[space.parent] : undefined
    const folder = (folders[space.slug]?.folder && folders[space.slug].parent === space.parent)
      ? folders[space.slug].folder
      : (parent ? join(parent.folder, space.slug) : join(root, space.slug))
    if (!resolve(folder).startsWith(`${resolve(root)}${sep}`) && resolve(folder) !== resolve(root)) die('Carpeta de Space fuera de la raíz del harness.')
    mkdirSync(folder, { recursive: true })
    const target = new Map()
    for (const [rel, bytes] of Object.entries(space.files || {})) target.set(rel, bytes)
    for (const [rel, bytes] of Object.entries(space.commands || {})) target.set(`commands/${rel}`, bytes)
    for (const w of space.workflows || []) target.set(`workflows/${slug(w.name, 'workflow')}.json`, bytesOf(w.json.endsWith('\n') ? w.json : w.json + '\n'))
    for (const r of space.routines || []) target.set(`routines/${slug(r.name, 'routine')}.json`, bytesOf(JSON.stringify(r.raw, null, 2) + '\n'))
    for (const a of space.agents || []) target.set(`.claude/agents/${slug(a.name, 'agent')}.md`, bytesOf(renderAgentMd(a)))
    for (const s of space.skills || []) for (const [rel, bytes] of Object.entries(s.files || {})) target.set(`.claude/skills/${slug(s.name, 'skill')}/${rel}`, bytes)
    const instructions = (() => {
      const lines = [`# ${space.title}`, '']
      if (space.prompt?.trim()) lines.push(space.prompt.trim(), '')
      const ctx = Object.entries(space.context || {}).sort(([a], [b]) => a.localeCompare(b))
      if (ctx.length) { lines.push('## Contexto', ''); for (const [k, v] of ctx) lines.push(`### ${k}`, '', String(v).trim(), '') }
      return lines.join('\n').trim() + '\n'
    })()
    target.set('CLAUDE.md', bytesOf(instructions)); target.set('AGENTS.md', bytesOf(instructions))
    target.set('.faberloom/github-space.json', bytesOf(JSON.stringify({ schema: 1, slug: space.slug, title: space.title, parent: space.parent, context: space.context || {}, prompt: space.prompt || '', inheritContext: space.inheritContext !== false, ...(space.agentName ? { agent: space.agentName } : {}), ...(space.references ? { references: parseReferences(space.references) } : {}) }, null, 2) + '\n'))
    const manifest = {
      version: 1, generatedAt: new Date().toISOString(), scope: { kind: 'space', id: space.slug, title: space.title },
      agents: (space.agents || []).map(a => ({ id: slug(a.name, 'agent'), name: a.name, file: `${slug(a.name, 'agent')}.md` })),
      skills: (space.skills || []).map(s => ({ name: slug(s.name, 'skill'), file: `.claude/skills/${slug(s.name, 'skill')}/SKILL.md` })),
      workflows: (space.workflows || []).map(w => ({ name: w.name })), routines: (space.routines || []).map(r => ({ name: r.name })),
      memory: [], context: Object.keys(space.context || {}),
      files: [...target.keys(), '.faberloom/harness.json', '.faberloom/github-space.json'],
    }
    target.set('.faberloom/harness.json', bytesOf(JSON.stringify(manifest, null, 2) + '\n'))
    const old = new Set(folders[space.slug]?.files || [])
    for (const rel of old) {
      if (target.has(rel) || !safeRel(rel)) continue
      const file = join(folder, rel)
      if (!resolve(file).startsWith(`${resolve(folder)}${sep}`)) continue
      try { rmSync(file, { force: true }) } catch { /* already gone */ }
    }
    for (const [rel, bytes] of target) {
      if (!safeRel(rel)) continue
      const file = join(folder, rel)
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, Buffer.from(bytes)); filesWritten += 1
    }
    folders[space.slug] = { folder, parent: space.parent || null, files: [...target.keys()], skills: (space.skills || []).map(s => slug(s.name, 'skill')) }
  }
  // Install imported agents and skills in the user's Claude catalog as native entries.
  const claudeHome = process.env.FABERLOOM_CLAUDE_HOME || join(homedir(), '.claude')
  const installedSkills = new Set(state.skills || [])
  let agentsInstalled = 0
  for (const space of ordered) {
    for (const agent of space.agents || []) {
      try {
        const file = join(claudeHome, 'agents', `${slug(agent.name, 'agent')}.md`)
        mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, renderAgentMd(agent), 'utf8'); agentsInstalled += 1
      } catch { /* a read-only Claude home leaves the folder projection usable */ }
    }
    for (const skill of space.skills || []) {
      const name = slug(skill.name, 'skill')
      try {
        const dir = join(claudeHome, 'skills', name)
        mkdirSync(dir, { recursive: true })
        for (const [rel, bytes] of Object.entries(skill.files || {})) {
          if (!safeRel(rel)) continue
          const file = join(dir, rel); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, Buffer.from(bytes))
        }
        installedSkills.add(name)
      } catch { /* same as agents */ }
    }
  }
  return { folders, filesWritten, agentsInstalled, skillsInstalled: installedSkills.size }
}

function summarizeSpaces(spaces) {
  return spaces.map(s => `${s.title}${s.parent ? ` (sub de ${s.parent})` : ''}: ${s.agents?.length || 0} agentes, ${s.skills?.length || 0} skills, ${s.workflows?.length || 0} flujos, ${s.routines?.length || 0} rutinas, ${Object.keys(s.files || {}).length + Object.keys(s.commands || {}).length} archivos`)
}

async function main() {
  const args = process.argv.slice(2)
  const action = args.find(a => !a.startsWith('--')) || 'status'
  const force = args.includes('--force')
  const messageIndex = args.indexOf('--message')
  const message = messageIndex >= 0 ? args[messageIndex + 1] || '' : ''
  const config = loadConfig()
  if (!['status', 'pull', 'push'].includes(action)) die('Uso: github-harness.mjs status | pull [--force] | push [--force] [--message "texto"]')
  if (!config.repo || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(config.repo)) die('Falta el repositorio de GitHub. Configura ~/.faberloom/github.json con {"repo":"propietario/repositorio","branch":"main","token":"..."} o las variables FABERLOOM_GITHUB_REPO/_TOKEN.')
  if (!config.token) die('Falta el token de GitHub en ~/.faberloom/github.json o FABERLOOM_GITHUB_TOKEN.')
  const state = loadState(config.repo, config.branch)
  const local = localBundle(config, state)
  const localDigest = filesDigest(local.files)
  const localChanged = state.localDigest === null ? local.spaces.length > 0 : localDigest !== state.localDigest
  if (action === 'status') {
    const meta = await remoteMeta(config)
    const remoteChanged = (meta.digest || null) !== (state.remoteDigest || null)
    const stateName = !localChanged && !remoteChanged ? (meta.digest ? 'up-to-date' : 'empty') : localChanged && !remoteChanged ? (state.remoteDigest ? 'local-ahead' : 'local-only') : !localChanged && remoteChanged ? (meta.digest ? 'remote-ahead' : 'remote-missing') : 'diverged'
    console.log(JSON.stringify({
      state: stateName, repository: config.repo, branch: config.branch, root: config.root,
      lastCommit: state.lastCommit, remoteCommit: meta.head, localChanged, remoteChanged,
      localSpaces: local.spaces.length, counts: { agents: local.spaces.reduce((n, s) => n + (s.agents?.length || 0), 0), skills: local.spaces.reduce((n, s) => n + (s.skills?.length || 0), 0), workflows: local.spaces.reduce((n, s) => n + (s.workflows?.length || 0), 0), routines: local.spaces.reduce((n, s) => n + (s.routines?.length || 0), 0) },
      spaces: summarizeSpaces(local.spaces),
    }, null, 2))
    return
  }
  if (action === 'pull') {
    if (localChanged && !force) die('Hay cambios locales que no están en GitHub. Pide confirmación al usuario y repite con --force (se reemplaza lo importado).', 2)
    const download = await remoteDownload(config)
    const remoteChanged = (download.digest || null) !== (state.remoteDigest || null)
    if (!remoteChanged && !force) { console.log('El harness de GitHub ya está al día.'); return }
    if (!download.files.size) die('El repositorio no tiene un harness para traer.')
    const parsed = parseBundle(download.files, config.repo.split('/').pop() || 'harness')
    if (!parsed.length) die('El repositorio no contiene Spaces reconocibles.')
    const imported = importToFolders(config, parsed, state)
    const after = localBundle(config, { ...state, spaces: imported.folders })
    const next = { ...state, lastCommit: download.head, remoteDigest: download.digest, localDigest: filesDigest(after.files), spaces: imported.folders, skills: [...new Set([...(state.skills || []), ...(after.spaces || []).flatMap(s => (s.skills || []).map(k => k.name))])] }
    saveState(next)
    console.log(JSON.stringify({ state: 'pulled', commit: download.head, root: config.root, spaces: summarizeSpaces(after.spaces), files: imported.filesWritten, agentsInstalled: imported.agentsInstalled, skillsInstalled: imported.skillsInstalled }, null, 2))
    return
  }
  // push
  const meta = await remoteMeta(config)
  const remoteChanged = (meta.digest || null) !== (state.remoteDigest || null)
  if (!localChanged && !remoteChanged) { console.log('El harness local ya está al día con GitHub.'); return }
  if (!force) {
    if (localChanged && remoteChanged) die('El harness cambió en local y en GitHub. Pide confirmación al usuario y repite con --force (sobrescribe el harness remoto).', 2)
    if (!localChanged && remoteChanged) die('GitHub tiene un harness nuevo; primero trae los cambios o confirma con --force para sobrescribir.', 2)
  }
  if (!local.spaces.length) die('No hay Spaces locales para subir. Crea o trae un Space primero.')
  const written = await remoteWrite(config, local.files, message || `faberloom harness: ${local.spaces.length} Spaces`, { expectedHead: force ? undefined : meta.head, force })
  saveState({ ...state, lastCommit: written.commit, remoteDigest: written.treeDigest, localDigest })
  console.log(JSON.stringify({ state: 'pushed', commit: written.commit, root: config.root, spaces: summarizeSpaces(local.spaces) }, null, 2))
}

main().catch((error) => {
  console.error(error?.message || String(error))
  process.exitCode = error?.exitCode || 1
})
