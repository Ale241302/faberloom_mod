/** Open the packaged local viewer after checking its candidate and bytes. */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const viewerPath = join(here, 'session-index-viewer.html')
const manifest = JSON.parse(readFileSync(join(here, 'manifest.json'), 'utf8'))

function parseOptions(args) {
  if (args.length === 0) return { printOnly: false }
  if (args.length === 1 && args[0] === '--print-url') return { printOnly: true }
  if (args.length >= 2 && args[0] === '--open-with' && args[1].length > 0) {
    return {
      printOnly: false,
      command: args[1],
      args: args[2] === '--' ? args.slice(3) : args.slice(2),
    }
  }
  throw new Error('usage: open.mjs [--print-url | --open-with <executable> [-- <args>]]')
}

function defaultLauncher() {
  if (process.platform === 'win32') return { command: 'rundll32.exe', args: ['url.dll,FileProtocolHandler'] }
  if (process.platform === 'darwin') return { command: 'open', args: [] }
  return { command: 'xdg-open', args: [] }
}

/** Environment forwarded to the child, without credential-like variable names. */
function cleanEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !/KEY|SECRET|TOKEN|PASSWORD/iu.test(key)))
}

async function launch(command, args, url) {
  const child = spawn(command, [...args, url], {
    detached: true,
    env: cleanEnv(),
    shell: false,
    stdio: 'ignore',
  })
  await new Promise((resolve, reject) => {
    const cleanup = () => {
      child.off('error', onError)
      child.off('spawn', onSpawn)
    }
    const onError = (error) => {
      cleanup()
      reject(error)
    }
    const onSpawn = () => {
      cleanup()
      resolve()
    }
    child.once('error', onError)
    child.once('spawn', onSpawn)
  })
  child.unref()
  if (child.pid === undefined) throw new Error('viewer opener returned no PID')
  return child.pid
}

async function main() {
  const options = parseOptions(process.argv.slice(2))
  if (manifest.modVersion !== '0.2.4-r4w4.0') throw new Error('mod candidate version mismatch')
  const viewerSha256 = createHash('sha256').update(readFileSync(viewerPath)).digest('hex')
  if (manifest.viewerSha256 !== viewerSha256) throw new Error('viewer hash mismatch')
  const url = pathToFileURL(viewerPath).href
  if (options.printOnly) {
    console.log(url)
    return
  }
  const launcher = options.command === undefined ? defaultLauncher() : options
  const pid = await launch(launcher.command, launcher.args ?? [], url)
  console.log(`modVersion: ${manifest.modVersion}`)
  console.log(`Viewer SHA-256: ${viewerSha256}`)
  console.log(`Viewer URL: ${url}`)
  console.log(`Viewer PID: ${pid}`)
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
