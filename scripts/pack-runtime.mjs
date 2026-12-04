#!/usr/bin/env node
/**
 * Pack the CryptPad runtime into `public/runtime/`.
 *
 * The archive holds exactly what `runtime.ts` expects to find at the extraction root:
 *
 *   cryptpad/          clientRoot — server.js, package.json, www/, customize/, customize.dist/, src/, lib/
 *   node_modules/      cryptpad-server plus its 89 production dependencies
 *   node/bin/node      private Node.js (Linux x64) — the acde backend runs on Bun, and
 *                      CryptPad's `storage`/`http` nodes only bind their ports under Node
 *
 * Outputs, all committed:
 *   public/runtime/cryptpad-runtime.tar.gz[.partNN]   the archive, split at 90 MiB
 *   public/runtime/runtime-manifest.json              {archive, bytes, sha256, parts, entries}
 *   public/runtime/runtime-archive-audit.json         {file, bytes, sha256, entries, parts}
 *
 * Sources default to the build scratch directory; override with flags so the same
 * script works on a fresh checkout.
 *
 *   node scripts/pack-runtime.mjs --www ../cpad-build/stage/www-min \
 *        --modules ../cpad-build/stage/server/node_modules \
 *        --node ../node-v24.21.0-linux-x64.tar.xz
 */

import { createHash } from 'node:crypto'
import {
  cpSync,
  createReadStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pipeline } from 'node:stream/promises'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')
const OUT = join(ROOT, 'public', 'runtime')
const STAGE = join(ROOT, '.pack')

const PART_LIMIT = 90 * 1024 * 1024 // stays under GitHub's 100 MB single-file limit
const ARCHIVE = 'cryptpad-runtime.tar.gz'

/** Components of `www/` that no acceptance path needs; see REPORT.md §excluded. */
const WWW_EXCLUDE = ['components/drawio']

/**
 * Optional extra exclusions, driven by `--exclude-www a,b,c`.
 *   components/mathjax  15.4 MB  LaTeX rendering for the sheet formula editor
 *   lib/pdfjs          12.0 MB  PDF preview
 */
const WWW_EXCLUDE_EXTRA = arg('exclude-www', '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)

/**
 * Optional OnlyOffice dist tree (the `www/common/onlyoffice/dist/v9` subtree).
 * Produced by `scripts/fetch-onlyoffice.py --mode p3|p4|p4m`; the layout mirrors
 * the upstream unzip, and the directory MUST be called `v9` because
 * `src/common/onlyoffice/current-version.js` derives `currentVersion = 'v' + 9`
 * and `cryptpad-server` reads `readdirSync(dist)` to build `availableVersions`.
 */
const ONLYOFFICE = arg('onlyoffice', '')

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`)
  return i === -1 ? fallback : process.argv[i + 1]
}

const WWW = resolve(arg('www', 'F:/devenv/cpad-build/stage/www-min'))
const MODULES = resolve(arg('modules', 'F:/devenv/cpad-build/stage/server/node_modules'))
const NODE_TARBALL = arg('node', 'F:/devenv/cpad-build/stage/node-v24.21.0-linux-x64.tar.xz')
const SOURCE = resolve(arg('source', 'F:/devenv/cpad-build/src'))

if (!process.env.SEVEN_ZIP && process.platform === 'win32') process.env.SEVEN_ZIP = 'E:/7zip/7-Zip/7z.exe'

function fail(message) {
  console.error(`pack-runtime: ${message}`)
  process.exit(1)
}

function walk(dir, base = dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walk(full, base, out)
    else if (entry.isFile()) out.push(relative(base, full).split('\\').join('/'))
  }
  return out
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: ['ignore', 'inherit', 'inherit'], ...options })
  if (result.status !== 0) fail(`${command} ${args.join(' ')} failed (${result.status})`)
}

/** `cp -a` is POSIX-only; `cpSync` keeps modes and symlinks on every host. */
function copyTree(from, to) {
  cpSync(from, to, { recursive: true, dereference: false, preserveTimestamps: true, verbatimSymlinks: true })
}

/**
 * Build the archive. GNU tar can normalise owners and sort entries for reproducible
 * output; bsdtar (Windows) rejects `--owner`/`--sort`, so fall back to the plain form.
 * The SHA256 in the manifest is the real integrity check either way.
 */
function createArchive(target, cwd, members) {
  const gnu = spawnSync(
    'tar',
    ['-czf', target, '--owner=0', '--group=0', '--numeric-owner', '--sort=name', '-C', cwd, ...members],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  )
  if (gnu.status === 0) return
  run('tar', ['-czf', target, '-C', cwd, ...members])
}

/**
 * Extract a `.tar.xz`. Windows' bundled bsdtar has no xz filter, and 7-Zip only peels the
 * xz layer (`7z l` shows a single `*.tar` member), so the fallback is two passes:
 * xz -> `.tar`, then extract that tar with the same `strip` depth.
 *
 * `only` restricts extraction to one member, which is how the private Node.js is taken
 * (`bin/node`): npm/npx/corepack are symlinks into `lib/node_modules` that a Windows
 * host cannot create, and CryptPad never runs them.
 */
function extractTarXz(archive, target, strip, only) {
  const member = (prefix) => (only ? [`${prefix}${only}`] : [])
  const bsdtar = spawnSync(
    'tar',
    ['-xJf', archive, '-C', target, `--strip-components=${strip}`, ...member('')],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  )
  if (bsdtar.status === 0) return true

  const sevenZip = process.env.SEVEN_ZIP ?? '7z'
  const scratch = `${archive}.unpack`
  rmSync(scratch, { recursive: true, force: true })
  mkdirSync(scratch, { recursive: true })

  const peel = spawnSync(sevenZip, ['x', '-y', `-o${scratch}`, archive], { stdio: ['ignore', 'ignore', 'pipe'] })
  if (peel.status !== 0) {
    console.error(`pack-runtime: bsdtar: ${bsdtar.stderr?.toString().slice(-400) ?? ''}`)
    console.error(`pack-runtime: 7z: ${peel.stderr?.toString().slice(-400) ?? peel.error?.message ?? ''}`)
    return false
  }

  const inner = readdirSync(scratch).find((name) => name.endsWith('.tar'))
  if (!inner) {
    console.error(`pack-runtime: 7z produced no .tar inside ${scratch}`)
    return false
  }

  const untar = spawnSync(
    'tar',
    ['-xf', join(scratch, inner), '-C', target, `--strip-components=${strip}`, ...member('*/')],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  )
  rmSync(scratch, { recursive: true, force: true })
  if (untar.status !== 0) {
    console.error(`pack-runtime: tar (inner): ${untar.stderr?.toString().slice(-400) ?? ''}`)
    return false
  }
  return true
}

async function hashFile(path) {
  const hash = createHash('sha256')
  await pipeline(createReadStream(path), hash)
  return hash.digest('hex')
}

// ---------------------------------------------------------------- assemble

if (!existsSync(WWW)) fail(`www source not found: ${WWW}`)
if (!existsSync(MODULES)) fail(`node_modules source not found: ${MODULES}`)
if (!existsSync(join(SOURCE, 'server.js'))) fail(`CryptPad source not found: ${SOURCE}`)

rmSync(STAGE, { recursive: true, force: true })
mkdirSync(join(STAGE, 'cryptpad'), { recursive: true })

const client = join(STAGE, 'cryptpad')

// 1. clientRoot. `www` comes from the build output (it carries the rolled-up bundles);
//    everything else is copied from the source tree.
copyTree(join(WWW), join(client, 'www'))
for (const name of ['customize', 'customize.dist', 'src', 'lib']) {
  const from = join(SOURCE, name)
  if (!existsSync(from)) fail(`missing source directory: ${from}`)
  copyTree(from, join(client, name))
}
for (const name of ['server.js', 'package.json']) {
  copyTree(join(SOURCE, name), join(client, name))
}

// 2. Excluded components. `www/components/drawio` is 139 MB of diagram-editor sources
//    and only the `diagram` app loads it; the acceptance path never does.
for (const rel of [...WWW_EXCLUDE, ...WWW_EXCLUDE_EXTRA]) {
  const target = join(client, 'www', rel)
  if (existsSync(target)) {
    rmSync(target, { recursive: true, force: true })
    console.log(`pack-runtime: excluded www/${rel}`)
  }
}

// 2b. OnlyOffice editor tree. Optional: without it CryptPad hides `sheet`, `doc` and
//     `presentation` from the app list (see src/src/common/pad-types.js:16-22).
if (ONLYOFFICE) {
  const source = resolve(ONLYOFFICE)
  if (!existsSync(source)) fail(`onlyoffice dist not found: ${source}`)
  const target = join(client, 'www', 'common', 'onlyoffice', 'dist', 'v9')
  mkdirSync(dirname(target), { recursive: true })
  copyTree(source, target)
  const files = walk(target)
  const bytes = files.reduce((sum, p) => sum + statSync(join(target, p)).size, 0)
  console.log(
    `pack-runtime: bundled OnlyOffice v9 (${files.length} files, ${(bytes / 1048576).toFixed(1)} MiB)`,
  )
}

// 3. Production dependencies.
copyTree(MODULES, join(STAGE, 'node_modules'))

// 4. Private Node.js. Only `bin/node` is needed: npm/npx/corepack are symlinks into
//    `lib/node_modules`, which a Windows host cannot create and CryptPad never calls.
const nodeTarball = resolve(NODE_TARBALL)
if (existsSync(nodeTarball)) {
  const target = join(STAGE, 'node')
  mkdirSync(join(target, 'bin'), { recursive: true })
  if (!extractTarXz(nodeTarball, target, 1, 'bin/node')) fail(`could not extract ${nodeTarball}`)
  if (!existsSync(join(target, 'bin', 'node'))) fail(`no bin/node after extracting ${nodeTarball}`)
  console.log('pack-runtime: bundled private Node.js')
} else {
  console.warn(`pack-runtime: no Node.js tarball at ${nodeTarball}; the archive will rely on PATH`)
}

// ---------------------------------------------------------------- archive


// Patch less.min.js: acde page runtime's dataset lacks hasOwnProperty
const lessPath = join(client, 'www', 'lib', 'less.min.js')
let less = readFileSync(lessPath, 'utf8')
const before = less
less = less.replace(/t\.dataset\.hasOwnProperty\(/g,
                    'Object.prototype.hasOwnProperty.call(t.dataset,')
if (less !== before) {
  writeFileSync(lessPath, less)
  console.log('[patch] less.min.js dataset.hasOwnProperty -> Object.prototype.hasOwnProperty.call')
}
const entries = walk(STAGE).filter((p) => !p.startsWith('node/') || p === 'node/bin/node')
mkdirSync(OUT, { recursive: true })
for (const stale of readdirSync(OUT)) {
  if (stale.startsWith(ARCHIVE)) rmSync(join(OUT, stale), { force: true })
}

const archivePath = join(OUT, ARCHIVE)
createArchive(archivePath, STAGE, [
  'cryptpad',
  'node_modules',
  ...(existsSync(join(STAGE, 'node', 'bin', 'node')) ? ['node'] : []),
])

const bytes = statSync(archivePath).size
const sha256 = await hashFile(archivePath)

// ------------------------------------------------------------------- split

let parts = 0
if (bytes > PART_LIMIT) {
  const buffer = readFileSync(archivePath)
  parts = Math.ceil(bytes / PART_LIMIT)
  for (let i = 0; i < parts; i += 1) {
    const slice = buffer.subarray(i * PART_LIMIT, Math.min((i + 1) * PART_LIMIT, bytes))
    writeFileSync(join(OUT, `${ARCHIVE}.part${String(i).padStart(2, '0')}`), slice)
  }
  rmSync(archivePath, { force: true })
  console.log(`pack-runtime: split into ${parts} parts of ${PART_LIMIT} B`)
}

const manifest = { archive: ARCHIVE, bytes, sha256, parts, entries: entries.length }
writeFileSync(join(OUT, 'runtime-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)

writeFileSync(
  join(OUT, 'runtime-archive-audit.json'),
  `${JSON.stringify({ file: ARCHIVE, bytes, sha256, entries: entries.length, parts }, null, 2)}\n`,
)

console.log(
  `pack-runtime: ${(bytes / 1048576).toFixed(1)} MiB, ${entries.length} entries, sha256 ${sha256.slice(0, 16)}...`,
)

