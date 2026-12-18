import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'

// Synthetic output trees only. The guard is read-only; every case also proves it changed nothing.
const script = path.resolve('tools/deploy/check-output-clean.sh')
function tree(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'output-clean-'))
  const out = path.join(root, 'output')
  fs.mkdirSync(path.join(out, 'static'), {recursive: true})
  fs.writeFileSync(path.join(out, 'config.json'), '{"version":3}')
  fs.writeFileSync(path.join(out, 'static', 'index.html'), '<html></html>')
  for (const [name, data] of Object.entries(files)) {
    const full = path.join(out, name)
    fs.mkdirSync(path.dirname(full), {recursive: true})
    if (data && typeof data === 'object') fs.symlinkSync(data.link, full); else fs.writeFileSync(full, data)
  }
  return {root, out}
}
function digest(dir) {
  const h = createHash('sha256')
  const walk = d => { for (const e of fs.readdirSync(d, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name))) { const f = path.join(d, e.name); h.update(path.relative(dir, f)); if (e.isDirectory()) walk(f); else if (!e.isSymbolicLink()) h.update(fs.readFileSync(f)) } }
  walk(dir); return h.digest('hex')
}
const run = dir => spawnSync('bash', [script, dir], {encoding: 'utf8'})

test('a normal compiled output passes and is not modified', () => {
  const t = tree({'static/app.js': 'console.log("bundle with react and a feedback widget")', 'functions/api/health.func/.vc-config.json': '{"runtime":"provided.al2023"}'})
  try {
    const before = digest(t.out), r = run(t.out)
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.equal(digest(t.out), before)
  } finally { /* the OS temp directory is disposable; tests never delete anything */ }
})
for (const [name, files] of [
  ['a node_modules tree', {'functions/x/node_modules/pkg/index.js': 'x'}],
  ['a private SDK path', {'functions/x/@masra91/framebriar/index.js': 'x'}],
  ['a registry config', {'functions/x/.npmrc': 'registry=x'}],
  ['an env file', {'.env.production.local': 'A=b'}],
  ['a key file name', {'static/id_rsa': 'x'}],
  ['a pem file', {'static/cert.pem': 'x'}],
  ['a netrc file', {'.netrc': 'machine x'}],
  ['a symlink', {'static/link': {link: '/etc/hosts'}}],
  ['an npm auth line', {'static/app.js': '//npm.pkg.github.com/:_authToken=abc'}],
  ['an npm auth line with spaces', {'static/app.js': '_authToken = abc'}],
  ['a classic GitHub token shape', {'static/app.js': 'x ghp_' + 'A'.repeat(36)}],
  ['a fine-grained token shape', {'static/app.js': 'github_pat_' + 'A'.repeat(30)}],
  ['the reader variable name', {'functions/x/handler.js': 'process.env.NODE_AUTH_TOKEN'}],
]) test(`refuses ${name} without modifying anything or echoing contents`, () => {
  const t = tree(files)
  try {
    const before = digest(t.out), r = run(t.out)
    assert.equal(r.status, 1, r.stdout + r.stderr)
    assert.equal(digest(t.out), before)
    assert.doesNotMatch(r.stdout + r.stderr, /ghp_A|github_pat_A|abc|machine x/)
  } finally { /* the OS temp directory is disposable; tests never delete anything */ }
})
test('refuses a missing directory, a symlinked directory and a missing argument', () => {
  const t = tree({})
  try {
    assert.equal(run(path.join(t.root, 'missing')).status, 2)
    const link = path.join(t.root, 'link'); fs.symlinkSync(t.out, link)
    assert.equal(run(link).status, 2)
    assert.notEqual(spawnSync('bash', [script], {encoding: 'utf8'}).status, 0)
  } finally { /* the OS temp directory is disposable; tests never delete anything */ }
})
