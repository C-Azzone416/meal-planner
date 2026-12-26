import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// Pin the manifest itself, so changing its list or hashes cannot bless drift.
const manifestSHA256 = '74d19cda27a2c95480037c681ff858ce643596e5e6a8e92a0f9dabab98'
const vendorPath = 'web/vendor/framebriar'
const licensePath = 'web/public/third-party/framebriar-LICENSE.txt'
const digest = (algorithm, bytes) => createHash(algorithm).update(bytes).digest('hex')
const blob = bytes => digest('sha1', Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes]))
const fail = message => { throw new Error(`Framebriar vendor: ${message}`) }

// Reject links on every component; the root is the caller-selected checkout.
function regularPath(root, relative, finalKind = 'file') {
  let current = root
  const parts = relative.split('/')
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i])
    const stat = fs.lstatSync(current)
    const kind = i === parts.length - 1 ? finalKind : 'directory'
    if (stat.isSymbolicLink() || !(kind === 'file' ? stat.isFile() : stat.isDirectory()))
      fail(`invalid ${relative}`)
  }
  return current
}

export function checkFramebriarVendor(checkout) {
  const root = fs.realpathSync(checkout)
  const vendor = regularPath(root, vendorPath, 'directory')
  const manifestFile = regularPath(root, `${vendorPath}/PROVENANCE.json`)
  const manifestBytes = fs.readFileSync(manifestFile)
  if (digest('sha256', manifestBytes) !== manifestSHA256) fail('manifest differs from pinned version')
  const manifest = JSON.parse(manifestBytes)
  const expected = new Set([...Object.keys(manifest.files), 'PROVENANCE.json'])
  const directories = new Set([''])
  for (const file of expected) {
    if (!/^(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+$/.test(file) || file.split('/').some(p => p === '.' || p === '..')) fail('invalid manifest path')
    const parts = file.split('/')
    for (let i = 1; i < parts.length; i++) directories.add(parts.slice(0, i).join('/'))
  }
  const seen = new Set()
  function visit(relative) {
    const directory = relative ? path.join(vendor, relative) : vendor
    for (const entry of fs.readdirSync(directory)) {
      const name = relative ? `${relative}/${entry}` : entry
      const stat = fs.lstatSync(path.join(vendor, name))
      if (stat.isSymbolicLink()) fail(`symlink ${name}`)
      if (stat.isDirectory()) {
        if (!directories.has(name)) fail(`unexpected directory ${name}`)
        visit(name)
      } else if (stat.isFile()) {
        if (!expected.has(name)) fail(`unexpected file ${name}`)
        seen.add(name)
      } else fail(`unexpected entry ${name}`)
    }
  }
  visit('')
  if (seen.size !== expected.size) fail('missing vendor file')
  for (const [name, hashes] of Object.entries(manifest.files)) {
    const bytes = fs.readFileSync(path.join(vendor, name))
    if (digest('sha256', bytes) !== hashes.sha256 || blob(bytes) !== hashes.gitBlob) fail(`content mismatch ${name}`)
  }
  const publicLicense = fs.readFileSync(regularPath(root, licensePath))
  if (!publicLicense.equals(fs.readFileSync(path.join(vendor, 'LICENSE')))) fail('public license mismatch')
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    checkFramebriarVendor(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'))
    console.log('Framebriar vendor provenance verified')
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
