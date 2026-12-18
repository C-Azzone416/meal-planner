import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {spawnSync} from 'node:child_process'

// Behavioural tests for isolated-install.sh with a FAKE npm. No registry, token, package or network is involved;
// the "token" is a synthetic canary string.
const script = path.resolve('tools/framebriar-ci/isolated-install.sh')
const CANARY = 'synthetic-token-CANARY-0123456789'

function world({rc = 0, omit = []} = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'isolated-install-')))
  const runnerTemp = path.join(root, 'runner-temp'), out = path.join(root, 'observed'), bin = path.join(root, 'bin')
  const project = path.join(runnerTemp, 'framebriar-install', 'project')
  for (const dir of [runnerTemp, out, bin, project]) fs.mkdirSync(dir, {recursive: true})
  if (!omit.includes('package.json')) fs.writeFileSync(path.join(project, 'package.json'), '{}')
  if (!omit.includes('package-lock.json')) fs.writeFileSync(path.join(project, 'package-lock.json'), '{}')
  // sentinels the script must never touch
  fs.writeFileSync(path.join(runnerTemp, 'canary-file'), 'keep')
  fs.mkdirSync(path.join(runnerTemp, 'framebriar-install', 'sibling'))
  fs.writeFileSync(path.join(runnerTemp, 'framebriar-install', 'sibling', 'keep'), 'keep')
  fs.writeFileSync(path.join(bin, 'npm'), `#!/bin/sh
out=${JSON.stringify(out)}
echo called > "$out/called"
env | sort > "$out/env.txt"
printf '%s\\n' "$@" > "$out/args.txt"
for a in "$@"; do case "$a" in --userconfig=*) cp "\${a#--userconfig=}" "$out/user.npmrc";; --cache=*) echo "\${a#--cache=}" > "$out/cache-path.txt";; esac; done
pwd -P > "$out/pwd.txt"
mkdir node_modules && echo x > node_modules/marker
exit ${rc}
`, {mode: 0o755})
  return {root, runnerTemp, out, bin, project}
}
function run(w, {args = [w.project], env = {}} = {}) {
  const base = {PATH: `${w.bin}:/usr/bin:/bin`, RUNNER_TEMP: w.runnerTemp, NODE_AUTH_TOKEN: CANARY}
  const e = {...base, ...env}
  for (const [k, v] of Object.entries(e)) if (v === undefined) delete e[k]
  return spawnSync('bash', [script, ...args], {env: e, encoding: 'utf8', cwd: w.root})
}
const scratchDirs = w => fs.readdirSync(w.runnerTemp).filter(name => name.startsWith('pkg-reader.'))
function walk(dir, visit) {
  for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full, visit); else visit(full)
  }
}
const cleanup = () => {} // tests never delete anything; their mkdtemp directories live in the disposable temp area

test('installs in isolation: env -i, ignore-scripts, scratch-confined config, token only as a placeholder, scratch removed', () => {
  const w = world()
  try {
    const r = run(w)
    assert.equal(r.status, 0, r.stderr)
    const env = fs.readFileSync(path.join(w.out, 'env.txt'), 'utf8').trim().split('\n').map(line => line.split('=')[0])
    // env -i: only PATH, HOME and the reader token (plus variables the shell itself adds)
    assert.deepEqual(env.filter(name => !['PWD', 'SHLVL', '_', 'OLDPWD'].includes(name)).sort(), ['HOME', 'NODE_AUTH_TOKEN', 'PATH'])
    const args = fs.readFileSync(path.join(w.out, 'args.txt'), 'utf8').split('\n')
    for (const flag of ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--logs-max=0', '--registry=https://registry.npmjs.org']) assert.ok(args.includes(flag), flag)
    const config = fs.readFileSync(path.join(w.out, 'user.npmrc'), 'utf8')
    assert.equal(config, '@masra91:registry=https://npm.pkg.github.com\n//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}\n')
    assert.ok(!config.includes(CANARY))
    assert.equal(fs.readFileSync(path.join(w.out, 'pwd.txt'), 'utf8').trim(), fs.realpathSync(w.project))
    // npm's own cache, home and config files all lived inside the one scratch directory, which is gone now
    for (const flag of args.filter(a => a.startsWith('--userconfig=') || a.startsWith('--globalconfig=') || a.startsWith('--cache='))) assert.match(flag, new RegExp(`=${w.runnerTemp}/pkg-reader\\.[A-Za-z0-9]{6}/`))
    assert.deepEqual(scratchDirs(w), [])
    // the result is the install tree only; no .npmrc and no token anywhere under RUNNER_TEMP
    assert.ok(fs.existsSync(path.join(w.project, 'node_modules', 'marker')))
    assert.ok(!fs.existsSync(path.join(w.project, '.npmrc')))
    walk(w.runnerTemp, file => assert.ok(!fs.readFileSync(file, 'utf8').includes(CANARY), `${file} contains the token`))
    assert.ok(!r.stdout.includes(CANARY) && !r.stderr.includes(CANARY))
    // cleanup was bounded to its own scratch: siblings untouched
    assert.equal(fs.readFileSync(path.join(w.runnerTemp, 'canary-file'), 'utf8'), 'keep')
    assert.equal(fs.readFileSync(path.join(w.runnerTemp, 'framebriar-install', 'sibling', 'keep'), 'utf8'), 'keep')
  } finally { cleanup(w) }
})

test('a failing install still removes its scratch (config, cache, home) and propagates the failure', () => {
  const w = world({rc: 7})
  try {
    const r = run(w)
    assert.equal(r.status, 7)
    assert.deepEqual(scratchDirs(w), [])
    assert.equal(fs.readFileSync(path.join(w.runnerTemp, 'canary-file'), 'utf8'), 'keep')
    walk(w.runnerTemp, file => assert.ok(!fs.readFileSync(file, 'utf8').includes(CANARY)))
  } finally { cleanup(w) }
})

for (const [name, mutate, options] of [
  ['RUNNER_TEMP unset', (w, o) => { o.env = {RUNNER_TEMP: undefined} }],
  ['RUNNER_TEMP empty', (w, o) => { o.env = {RUNNER_TEMP: ''} }],
  ['RUNNER_TEMP is the filesystem root', (w, o) => { o.env = {RUNNER_TEMP: '/'} }],
  ['RUNNER_TEMP is relative', (w, o) => { o.env = {RUNNER_TEMP: 'runner-temp'} }],
  ['RUNNER_TEMP is missing', (w, o) => { o.env = {RUNNER_TEMP: path.join(w.root, 'nope')} }],
  ['RUNNER_TEMP is a symlink', (w, o) => { const link = path.join(w.root, 'link'); fs.symlinkSync(w.runnerTemp, link); o.env = {RUNNER_TEMP: link} }],
  ['reader token missing', (w, o) => { o.env = {NODE_AUTH_TOKEN: undefined} }],
  ['reader token empty', (w, o) => { o.env = {NODE_AUTH_TOKEN: ''} }],
  ['no project argument', (w, o) => { o.args = [] }],
  ['empty project argument', (w, o) => { o.args = [''] }],
  ['project missing', (w, o) => { o.args = [path.join(w.runnerTemp, 'missing')] }],
  ['project is RUNNER_TEMP itself', (w, o) => { o.args = [w.runnerTemp] }],
  ['project outside RUNNER_TEMP', (w, o) => { const x = path.join(w.root, 'elsewhere'); fs.mkdirSync(x); fs.copyFileSync(path.join(w.project, 'package.json'), path.join(x, 'package.json')); fs.copyFileSync(path.join(w.project, 'package-lock.json'), path.join(x, 'package-lock.json')); o.args = [x] }],
  ['project is a symlink', (w, o) => { const link = path.join(w.runnerTemp, 'framebriar-install', 'link'); fs.symlinkSync(w.project, link); o.args = [link] }],
  ['project nested too deep', (w, o) => { const d = path.join(w.runnerTemp, 'framebriar-install', 'project', 'a', 'b'); fs.mkdirSync(d, {recursive: true}); fs.writeFileSync(path.join(d, 'package.json'), '{}'); fs.writeFileSync(path.join(d, 'package-lock.json'), '{}'); o.args = [d] }],
  ['lockfile missing', null, {omit: ['package-lock.json']}],
  ['manifest is a symlink', (w) => { fs.symlinkSync(path.join(w.root, 'bin', 'npm'), path.join(w.project, 'package.json')) }, {omit: ['package.json']}],
  ['a stray .npmrc already exists', (w) => { fs.writeFileSync(path.join(w.project, '.npmrc'), 'x') }],
  ['a stale node_modules already exists', (w) => { fs.mkdirSync(path.join(w.project, 'node_modules')) }],
]) test(`refuses before running npm: ${name}`, () => {
  const w = world(options)
  try {
    const o = {}
    if (mutate) mutate(w, o)
    const r = run(w, o)
    assert.notEqual(r.status, 0, `${name} must fail`)
    assert.ok(!fs.existsSync(path.join(w.out, 'called')), 'npm must not run')
    assert.deepEqual(scratchDirs(w), [], 'no scratch left behind')
    assert.equal(fs.readFileSync(path.join(w.runnerTemp, 'canary-file'), 'utf8'), 'keep')
    assert.ok(!(r.stdout + r.stderr).includes(CANARY))
  } finally { cleanup(w) }
})

test('the helper contains no eval, trap string, glob deletion or variable-rooted recursive removal', () => {
  const text = fs.readFileSync(script, 'utf8')
  const code = text.split('\n').filter(line => !/^\s*#/.test(line)).join('\n')
  assert.doesNotMatch(code, /\beval\b|trap\s+['"]|\brm\s|\brm$|rm -|-exec/m)
  assert.match(text, /trap cleanup EXIT/)
  assert.match(text, /mktemp -d "\$temp_real\/pkg-reader\.XXXXXX"/)
  assert.match(text, /find "\$scratch" -mindepth 1 -delete/)
})
