/**
 * CryptPad runtime for the acde platform.
 *
 * Layout on disk (all inside ACDE_APP_DATA):
 *
 *   <data>/runtime-<revision>/          extracted, immutable, versioned by manifest hash
 *     cryptpad/                         clientRoot: www/ customize/ customize.dist/ src/ lib/ server.js
 *     node_modules/                     cryptpad-server and its 89 dependencies
 *     node/bin/node                     private Node.js (Linux packages only)
 *   <data>/config/{config,infra}.js     generated per boot, absolute paths
 *   <data>/datastore/ block/ blob/ data/{archive,pins,tasks,decrees,logs,blobstage}
 *
 * Why a child process and not in-process:
 *   CryptPad's `storage` and `http` nodes never bind their port when the parent is Bun
 *   (their `node:cluster` workers come up but never run the worker body). Under Node.js
 *   all five ports bind. The acde backend itself runs on Bun, so CryptPad is spawned on
 *   Node.js and this backend is a reverse proxy in front of it.
 *
 * Why no static-file middleware here:
 *   CryptPad's `http` node *is* the nginx replacement. `build/http.worker.js:4541-4603`
 *   mounts customize/www, www (with gzip), src/common, customize, customize.dist and the
 *   404/500 pages; `:4453-4502` proxies /api, /block, /blob, /upload-blob; `:4631`
 *   handles `upgrade` by proxying to the front nodes. Proxying everything to that one
 *   port reproduces the documented nginx `try_files` chain without reimplementing it.
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import { connect as netConnect } from 'node:net'
import { dirname, join } from 'node:path'
import { pipeline } from 'node:stream'
import type { Duplex } from 'node:stream'
import { fileURLToPath } from 'node:url'

/**
 * The directory this module's own file lives in. `import.meta.dir` is Bun-only and the
 * bundle also runs on Node.js, where the backend's cwd is the app data directory.
 */
const HERE: string = (import.meta as { dir?: string }).dir ?? dirname(fileURLToPath(import.meta.url))

/** Bumped when the generated config shape changes; part of the extracted-dir name. */
const LAYOUT = 1

/** Directories CryptPad expects to exist before it starts. */
const DATA_DIRS = [
  'datastore',
  'block',
  'blob',
  'data/archive',
  'data/pins',
  'data/tasks',
  'data/decrees',
  'data/logs',
  'data/blobstage',
]

/** Hop-by-hop headers that must not be forwarded verbatim. */
const HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-connection', 'te', 'trailer'])

export type Phase = 'idle' | 'starting' | 'ready' | 'failed' | 'stopped'

export interface CryptpadStatus {
  phase: Phase
  ready: boolean
  root?: string
  runtime?: string
  ports?: Record<string, number>
  pid?: number
  error?: string
}

interface Ports {
  front: number
  core: number
  storage: number
  storageWs: number
  http: number
}

export class CryptpadRuntime {
  private startup: Promise<void> | undefined
  private phase: Phase = 'idle'
  private error: string | undefined
  private child: ChildProcess | undefined
  private ports: Ports | undefined
  private root: string | undefined
  private logTail = ''
  private stopping = false

  private readonly data = process.env.ACDE_APP_DATA ?? ''
  private readonly sockets = process.env.ACDE_APP_SOCKETS ?? ''

  // ---------------------------------------------------------------- lifecycle

  /** Idempotent: every caller shares the first boot promise. */
  start(): Promise<void> {
    this.startup ??= this.boot().catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err)
      this.error = message
      this.phase = 'failed'
      console.error('[cryptpad] startup failed:', message)
      this.killChild()
      throw err
    })
    return this.startup
  }

  async stop(): Promise<void> {
    if (this.stopping) return
    this.stopping = true
    this.killChild()
    this.phase = 'stopped'
  }

  status(): CryptpadStatus {
    return {
      phase: this.phase,
      ready: this.phase === 'ready',
      root: this.root,
      runtime: process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.versions.node}`,
      ports: this.ports,
      pid: this.child?.pid,
      error: this.error,
    }
  }

  // --------------------------------------------------------------------- boot

  private async boot(): Promise<void> {
    this.phase = 'starting'
    this.guardPlatform()
    this.guardEnvironment()

    this.root = this.resolveRoot()
    this.makeDataDirs()

    // Probing first is mandatory: `infra` is serialised into the fork() IPC payload
    // (cryptpad-server/index.js:78-89), so `port: 0` would leave the parent unable to
    // learn the port each node actually picked.
    const node = this.nodeBinary()
    this.ports = await probePorts(node, 5)
    console.log('[cryptpad] runtime at', this.root)
    console.log('[cryptpad] node ports', JSON.stringify(this.ports))

    const configDir = join(this.data, 'config')
    mkdirSync(configDir, { recursive: true, mode: 0o700 })
    const configPath = join(configDir, 'config.js')
    const infraPath = join(configDir, 'infra.js')
    writeFileSync(configPath, renderConfig(this.data, this.root, this.ports), { mode: 0o600 })
    writeFileSync(infraPath, renderInfra(this.ports), { mode: 0o600 })

    this.spawnChild(configPath, infraPath)
    await this.waitReady()
    this.phase = 'ready'
    console.log('[cryptpad] ready; http node on 127.0.0.1:' + this.ports.http)
  }

  private guardPlatform(): void {
    // Dopame is Linux; Windows is allowed so `acdev dev` can be used on the build host.
    if (process.platform !== 'linux' && process.platform !== 'win32') {
      throw new Error(`CryptPad needs Linux (Dopame) or Windows (development), not ${process.platform}`)
    }
  }

  private guardEnvironment(): void {
    if (!this.data) throw new Error('ACDE_APP_DATA is required')
    if (!this.sockets) throw new Error('ACDE_APP_SOCKETS is required')
    if (process.platform === 'linux' && typeof process.getuid === 'function' && process.getuid() === 0) {
      throw new Error('CryptPad must run as the ordinary app user, not root')
    }
  }

  private makeDataDirs(): void {
    for (const dir of DATA_DIRS) mkdirSync(join(this.data, dir), { recursive: true })
    mkdirSync(this.data, { recursive: true, mode: 0o700 })
  }

  // ----------------------------------------------------------- runtime assets

  /**
   * Resolution order:
   *   1. CRYPTPAD_ROOT          — unpacked tree, for development
   *   2. <data>/runtime-<rev>   — the shipped archive, extracted once per revision
   *   3. <backend>/public/runtime/cryptpad — unpacked next to the build output
   */
  private resolveRoot(): string {
    const explicit = process.env.CRYPTPAD_ROOT
    if (explicit) {
      const root = join(explicit)
      if (!existsSync(join(root, 'cryptpad', 'server.js'))) {
        throw new Error(`CRYPTPAD_ROOT=${explicit} does not contain cryptpad/server.js`)
      }
      return root
    }

    const archiveDir = join(HERE, 'public', 'runtime')
    const manifestPath = join(archiveDir, 'runtime-manifest.json')
    const revision = existsSync(manifestPath)
      ? createHash('sha256').update(readFileSync(manifestPath)).digest('hex').slice(0, 16)
      : `layout${LAYOUT}`
    const extracted = join(this.data, `runtime-${revision}`)

    if (existsSync(join(extracted, 'cryptpad', 'server.js'))) return extracted

    if (existsSync(manifestPath)) {
      this.extractRuntime(archiveDir, manifestPath, extracted)
      return extracted
    }

    const unpacked = join(archiveDir, 'cryptpad')
    if (existsSync(join(unpacked, 'server.js'))) return archiveDir

    throw new Error(
      `CryptPad runtime not found. Expected ${join(extracted, 'cryptpad', 'server.js')} ` +
        `(run scripts/pack-runtime.mjs and list the archive in backend.files), ` +
        `or an unpacked tree at ${unpacked}, or CRYPTPAD_ROOT.`,
    )
  }

  /**
   * Reassemble `.partNN` siblings, verify SHA256, extract into `<target>.tmp`, then
   * `rename` — so an interrupted first start never leaves a half-populated runtime.
   * Mirrors the tianji pattern (`tianji-runtime-bundling-pattern.md` §3.2).
   *
   * The parts must be concatenated into one file first: `tar -xzf a b` treats the
   * arguments as two separate archives, not as the two halves of one stream, and
   * fails with "Truncated input file".
   */
  private extractRuntime(archiveDir: string, manifestPath: string, target: string): void {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      archive: string
      bytes: number
      sha256: string
      parts: number
    }
    this.phase = 'starting'
    console.log(`[cryptpad] extracting runtime ${manifest.archive} (${manifest.bytes} B) to ${target}`)

    const parts: string[] = []
    if (manifest.parts > 0) {
      for (let i = 0; i < manifest.parts; i += 1) {
        const part = join(archiveDir, `${manifest.archive}.part${String(i).padStart(2, '0')}`)
        if (!existsSync(part)) throw new Error(`runtime part missing: ${part}`)
        parts.push(part)
      }
    } else {
      const single = join(archiveDir, manifest.archive)
      if (!existsSync(single)) throw new Error(`runtime archive missing: ${single}`)
      parts.push(single)
    }

    const staging = `${target}.tmp`
    rmSync(staging, { recursive: true, force: true })
    mkdirSync(staging, { recursive: true, mode: 0o700 })

    const digest = hashFiles(parts)
    if (manifest.sha256 && digest !== manifest.sha256) {
      throw new Error(`runtime SHA256 mismatch: expected ${manifest.sha256}, got ${digest}`)
    }

    const archive = join(staging, '..', `${manifest.archive}.assembled`)
    try {
      if (parts.length === 1) {
        copyFileSync(parts[0]!, archive)
      } else {
        const fd = openSync(archive, 'w')
        try {
          for (const part of parts) {
            const source = openSync(part, 'r')
            try {
              copyFileDescriptors(source, fd)
            } finally {
              closeSync(source)
            }
          }
        } finally {
          closeSync(fd)
        }
      }

      const tar = spawnSync('tar', ['-xzf', archive, '-C', staging], { stdio: ['ignore', 'pipe', 'pipe'] })
      if (tar.status !== 0) {
        throw new Error(`tar failed (${tar.status}): ${tar.stderr?.toString().slice(-2000) ?? ''}`)
      }
    } finally {
      rmSync(archive, { force: true })
    }

    writeFileSync(join(staging, '.complete'), `${manifest.sha256}\n`)
    rmSync(target, { recursive: true, force: true })
    renameSync(staging, target)
    console.log('[cryptpad] runtime extracted')
  }

  /** Node.js to run CryptPad on: explicit, private, then PATH. */
  private nodeBinary(): string {
    const explicit = process.env.CRYPTPAD_NODE
    if (explicit) return explicit
    // The shipped runtime carries Linux binaries only, so it is useless on the Windows
    // development host — fall through to PATH there.
    if (this.root && process.platform === 'linux') {
      const bundled = join(this.root, 'node', 'bin', 'node')
      if (existsSync(bundled)) return bundled
    }
    return process.platform === 'win32' ? 'node.exe' : 'node'
  }

  // ------------------------------------------------------------- child process

  private spawnChild(configPath: string, infraPath: string): void {
    const root = this.root
    if (!root) throw new Error('runtime root is not resolved')
    const cwd = join(root, 'cryptpad')
    const binary = this.nodeBinary()

    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: process.env.HOME ?? process.env.USERPROFILE,
      LANG: process.env.LANG ?? 'C.UTF-8',
      TMPDIR: process.env.TMPDIR ?? process.env.TEMP,
      NODE_ENV: 'production',
      CRYPTPAD_CONFIG: configPath,
      CRYPTPAD_CONFIG_INFRA: infraPath,
    }
    // Never inherit a preload or inspector flag: CryptPad forks its own children and
    // `fork()` copies `execArgv` into every one of them.
    env.NODE_OPTIONS = ''
    if (process.env.http_proxy) env.http_proxy = process.env.http_proxy
    if (process.env.https_proxy) env.https_proxy = process.env.https_proxy
    if (process.env.no_proxy) env.no_proxy = process.env.no_proxy

    const child = spawn(binary, ['server.js'], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    this.child = child

    const record = (chunk: Buffer): void => {
      const text = chunk.toString()
      this.logTail = (this.logTail + text).slice(-12000)
      for (const line of text.split('\n')) {
        if (line.trim()) console.log('[cryptpad:node]', line)
      }
    }
    child.stdout?.on('data', record)
    child.stderr?.on('data', record)

    child.on('error', (err) => {
      this.error = `CryptPad node failed to start: ${err.message}`
      this.phase = 'failed'
    })
    child.on('exit', (code, signal) => {
      if (this.stopping || this.phase === 'stopped') return
      this.error = `CryptPad node exited (code=${code} signal=${signal}): ${this.logTail.slice(-2000)}`
      this.phase = 'failed'
      console.error('[cryptpad]', this.error)
    })
  }

  private killChild(): void {
    const child = this.child
    if (!child?.pid) return
    const pid = child.pid
    this.child = undefined
    try {
      child.kill('SIGTERM')
    } catch {
      /* already gone */
    }
    // CryptPad's index.js kills its own forked nodes on SIGTERM; give it a moment,
    // then take the whole tree down (a cluster worker can outlive its parent).
    const timer = setTimeout(() => {
      try {
        if (process.platform === 'win32') {
          spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
        } else {
          process.kill(-pid, 'SIGKILL')
        }
      } catch {
        /* already gone */
      }
    }, 2000)
    timer.unref?.()
  }

  /** Poll the http node until it answers /api/config, or fail after 90 s. */
  private async waitReady(): Promise<void> {
    const ports = this.ports
    if (!ports) throw new Error('ports were not probed')
    const deadline = Date.now() + 90_000
    while (Date.now() < deadline) {
      if (this.phase === 'failed') throw new Error(this.error ?? 'CryptPad failed during startup')
      const ok = await new Promise<boolean>((resolve) => {
        const req = httpRequest(
          { host: '127.0.0.1', port: ports.http, path: '/api/config', method: 'GET', timeout: 2500,
            headers: { host: 'acde.local' } },
          (res) => {
            res.resume()
            resolve(res.statusCode === 200)
          },
        )
        req.on('error', () => resolve(false))
        req.on('timeout', () => { req.destroy(); resolve(false) })
        req.end()
      })
      if (ok) return
      await delay(400)
    }
    throw new Error(`CryptPad did not answer on 127.0.0.1:${ports.http} within 90 s: ${this.logTail.slice(-3000)}`)
  }

  // ------------------------------------------------------------------- HTTP

  handleHttp(req: IncomingMessage, res: ServerResponse): void {
    const url = req.url ?? '/'

    if (url === '/api/health' || url.startsWith('/api/health?')) {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(this.status(), null, 2))
      return
    }

    if (this.phase !== 'ready' || !this.ports) {
      if (this.phase !== 'failed') {
        void (async () => {
          const deadline = Date.now() + 120_000
          while (Date.now() < deadline && this.phase !== 'ready' && this.phase !== 'failed' && this.phase !== 'stopped') {
            await delay(100)
          }
          return this.phase === 'ready' && this.ports !== undefined
        })().then((ok: boolean) => {
          if (ok && this.ports && !res.headersSent) { this.proxyHttp(req, res, this.ports.http); return }
          res.writeHead(503, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
          res.end(statusPage(this.status()))
        })
        return
      }
      res.writeHead(this.phase === 'failed' ? 503 : 503, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'retry-after': '5',
      })
      res.end(statusPage(this.status()))
      return
    }

    this.proxyHttp(req, res, this.ports.http)
  }

  private proxyHttp(req: IncomingMessage, res: ServerResponse, port: number): void {
    const headers: Record<string, string | string[]> = {}
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined) continue
      if (HOP.has(name.toLowerCase())) continue
      headers[name] = value
    }
    headers.host = 'acde.local'
    headers['x-forwarded-host'] = 'acde.local'
    headers['x-forwarded-proto'] = 'http'
    headers['x-real-ip'] = clientIp(req)
    if (!headers['x-forwarded-for']) headers['x-forwarded-for'] = clientIp(req)
    // CryptPad's gzip middleware would send a pre-compressed body for a client that
    // asked for it; acde pages do not decompress automatically, so ask for identity.
    headers['accept-encoding'] = 'identity'

    const upstream = httpRequest(
      { host: '127.0.0.1', port, path: req.url, method: req.method, headers },
      (upstreamRes) => {
        const out: Record<string, string | string[]> = {}
        for (const [name, value] of Object.entries(upstreamRes.headers)) {
          if (value === undefined) continue
          if (HOP.has(name.toLowerCase())) continue
          out[name] = value
        }
        res.writeHead(upstreamRes.statusCode ?? 502, out)
        pipeline(upstreamRes, res, () => {
          /* client went away mid-response */
        })
      },
    )

    upstream.on('error', (err) => {
      if (res.headersSent) {
        res.destroy()
        return
      }
      res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
      res.end(`CryptPad backend unreachable: ${err.message}`)
    })

    pipeline(req, upstream, () => {
      /* aborted uploads are normal */
    })
  }

  // -------------------------------------------------------------- WebSocket

  /**
   * Raw byte forward. CryptPad's front node owns the handshake (`build/front.js:5472`
   * `new WebSocketServer({ server })`), so `Sec-WebSocket-Key`/`Accept` must reach it
   * untouched — any HTTP-aware proxy here would have to re-implement the handshake.
   */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const ports = this.ports
    if (this.phase !== 'ready' || !ports) {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
      return
    }

    const upstream = netConnect(ports.http, '127.0.0.1', () => {
      let raw = `${req.method ?? 'GET'} ${req.url ?? '/'} HTTP/1.1\r\n`
      const extra: string[] = []
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const name = req.rawHeaders[i]
        const value = req.rawHeaders[i + 1]
        if (!name || value === undefined) continue
        const lower = name.toLowerCase()
        // Keep every Sec-WebSocket-* header exactly as the page sent it.
        if (HOP.has(lower) && lower !== 'connection' && lower !== 'upgrade') continue
        raw += `${name}: ${value}\r\n`
      }
      if (!/^x-real-ip$/im.test(req.rawHeaders.join('\n'))) extra.push(`x-real-ip: ${clientIp(req)}`)
      for (const line of extra) raw += `${line}\r\n`
      raw += '\r\n'

      upstream.write(raw)
      if (head?.length) upstream.write(head)
      socket.pipe(upstream)
      upstream.pipe(socket)
    })

    upstream.on('error', () => socket.destroy())
    socket.on('error', () => upstream.destroy())
    socket.on('close', () => upstream.destroy())
  }
}

// ------------------------------------------------------------------ helpers

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function clientIp(req: IncomingMessage): string {
  const address = req.socket.remoteAddress ?? ''
  return address.replace(/^::ffff:/, '') || '127.0.0.1'
}

/**
 * Ask the OS for `count` distinct free ports on the loopback interface.
 *
 * This must run in a child process. The acde preload rewrites every `listen(P)` in the
 * backend — including `listen(0)` — into `<ACDE_APP_SOCKETS>/P.sock`, so probing in
 * process yields port 0 for everything (and logs `acdev: port 0 is served through acde`).
 * The preload covers only the backend's own listen, not a child's ports
 * (`guide/backend.md:118`), so a throwaway Node process gets real TCP ports.
 */
async function probePorts(nodeBinary: string, count: number): Promise<Ports> {
  const script = `
    const net = require('node:net');
    const want = ${count};
    const ask = () => new Promise((resolve, reject) => {
      const server = net.createServer();
      server.on('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        const port = address && typeof address === 'object' ? address.port : 0;
        server.close(() => (port ? resolve(port) : reject(new Error('no port'))));
      });
    });
    (async () => {
      const seen = new Set(), ports = [];
      while (ports.length < want) {
        const port = await ask();
        if (seen.has(port)) continue;
        seen.add(port);
        ports.push(port);
      }
      process.stdout.write(ports.join(' '));
    })().catch((error) => { console.error(error.message); process.exit(1); });
  `

  const output = await new Promise<string>((resolve, reject) => {
    const child = spawn(nodeBinary, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let out = ''
    let err = ''
    child.stdout?.on('data', (chunk: Buffer) => { out += chunk.toString() })
    child.stderr?.on('data', (chunk: Buffer) => { err += chunk.toString() })
    child.on('error', reject)
    child.on('exit', (code) => {
      if (code === 0 && out.trim()) resolve(out.trim())
      else reject(new Error(`port probe failed (code=${code}): ${err.slice(-400)}`))
    })
  })

  const ports = output.split(/\s+/).map(Number)
  if (ports.length < count || ports.some((port) => !Number.isInteger(port) || port <= 0)) {
    throw new Error(`port probe returned ${JSON.stringify(output)}`)
  }
  return { front: ports[0]!, core: ports[1]!, storage: ports[2]!, storageWs: ports[3]!, http: ports[4]! }
}

function posix(path: string): string {
  return path.replace(/\\/g, '/')
}

function hashFiles(paths: string[]): string {
  const hash = createHash('sha256')
  for (const path of paths) hash.update(readFileSync(path))
  return hash.digest('hex')
}

/** Copy every byte from an open descriptor into another, without buffering it all. */
function copyFileDescriptors(source: number, target: number): void {
  const buffer = Buffer.allocUnsafe(1024 * 1024)
  for (;;) {
    const read = readSync(source, buffer, 0, buffer.length, null)
    if (read <= 0) break
    writeSync(target, buffer, 0, read)
  }
}

function renderConfig(data: string, root: string, ports: Ports): string {
  const dataPath = posix(data)
  return `// Generated by the acde backend on every boot. Do not edit.
module.exports = {
    httpUnsafeOrigin: 'http://acde.local',
    httpSafeOrigin: 'http://acde.local',
    httpAddress: '127.0.0.1',
    // The acde backend already holds logical port 3000 (<sockets>/3000.sock), so the
    // http node must bind a probed port instead. It is never reachable from a page.
    httpPort: ${ports.http},
    adminKeys: [],
    logToStdout: true,
    logLevel: 'info',
    logIP: false,
    disableIntegratedEviction: true,
    disableIntegratedTasks: true,
    maxUploadSize: 20 * 1024 * 1024,
    filePath: '${dataPath}/datastore/',
    archivePath: '${dataPath}/data/archive',
    pinPath: '${dataPath}/data/pins',
    taskPath: '${dataPath}/data/tasks',
    blockPath: '${dataPath}/block',
    blobPath: '${dataPath}/blob',
    blobStagingPath: '${dataPath}/data/blobstage',
    decreePath: '${dataPath}/data/decrees',
    logPath: '${dataPath}/data/logs',
    installMethod: 'acde',
    clientRoot: '${posix(root)}/cryptpad',
};
`
}

function renderInfra(ports: Ports): string {
  return `// Generated by the acde backend on every boot. Do not edit.
// Every port is probed by the parent: infra travels to the nodes inside the fork()
// IPC payload, so a node cannot report back a port it picked itself.
module.exports = {
    public: {
        origin: 'http://acde.local',
        sandboxOrigin: 'http://acde.local',
        httpHost: '127.0.0.1',
        httpPort: ${ports.http},
        httpServerId: '',
    },
    front: [{ host: '127.0.0.1', port: ${ports.front} }],
    core: [{ host: '127.0.0.1', port: ${ports.core} }],
    storage: [{ host: '127.0.0.1', port: ${ports.storage}, wsPort: ${ports.storageWs} }],
};
`
}

function statusPage(status: CryptpadStatus): string {
  const title = status.phase === 'failed' ? 'CryptPad failed to start' : 'CryptPad is starting'
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>${title}</title>

<style>
 body{font:15px/1.5 system-ui,sans-serif;margin:0;display:grid;place-items:center;height:100vh;background:#f5f5f5;color:#222}
 main{max-width:44rem;padding:2rem;background:#fff;border-radius:12px;box-shadow:0 1px 3px #0002}
 h1{font-size:1.25rem;margin:0 0 .75rem}
 pre{background:#f0f0f0;padding:.75rem;border-radius:8px;overflow:auto;font-size:.8rem}
</style></head>
<body><main><h1>${title}</h1>
<p>Phase: <code>${status.phase}</code></p>
${status.error ? `<pre>${escapeHtml(status.error)}</pre>` : '<p>This page reloads itself.</p>'}
</main></body></html>`
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
}
