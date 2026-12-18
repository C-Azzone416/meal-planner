import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {spawnSync} from 'node:child_process'

// Static guards for the Production build job and the ordinary-CI / reviewed-workflow changes around it.
// Synthetic only: nothing here contacts GitHub, a package registry, Vercel or a database.
const read = name => fs.readFileSync(`.github/workflows/${name}.yml`, 'utf8')
const prod = read('deploy-production')
const jobBody = (workflow, name) => workflow.split(`\n  ${name}:\n`)[1].split(/\n  [a-z][a-z-]*:\n/)[0]
const build = jobBody(prod, 'build')
// comments may talk about tokens, installs and deletion; the guards below inspect only executable/configured lines
const code = text => text.split('\n').filter(line => !/^\s*#/.test(line)).join('\n')
const steps = text => text.split(/(?=^      - )/m).filter(block => block.startsWith('      - '))
const stepNamed = (text, fragment) => {
  const found = steps(text).filter(block => block.includes(`name: ${fragment}`))
  assert.equal(found.length, 1, `exactly one step named ${fragment}`)
  return found[0]
}
const at = (text, needle) => { const i = text.indexOf(needle); assert.ok(i >= 0, `missing ${needle}`); return i }

test('Production build is bound to the approval-gated framebriar-ci environment with read-only permissions', () => {
  assert.match(build, /\n    environment: framebriar-ci\n/)
  assert.match(build, /\n    permissions:\n      contents: read\n      pull-requests: read\n      actions: read\n/)
  assert.doesNotMatch(build, /(?:contents|actions|pull-requests|id-token|checks|statuses|packages): write/)
  // the pull and deploy jobs keep their Production environment; no environment or ruleset is changed here
  assert.match(jobBody(prod, 'pull'), /environment: production/)
  assert.match(jobBody(prod, 'deploy'), /environment: production/)
})

test('VERCEL_TOKEN never reaches the build job; the package reader exists in exactly one install step', () => {
  assert.doesNotMatch(code(build), /VERCEL_TOKEN/)
  assert.equal(code(build).split('secrets.').length - 1, 1)
  const install = stepNamed(build, 'Isolated registry install only')
  assert.match(install, /secrets\.FRAMEBRIAR_PACKAGE_READ_TOKEN/)
  assert.match(install, /if: steps\.source\.outputs\.private == 'true'/)
  assert.match(install, /run: bash trusted\/tools\/framebriar-ci\/isolated-install\.sh "\$RUNNER_TEMP\/framebriar-install\/project"/)
  assert.doesNotMatch(install, /npm (?:run|rebuild)|upload-artifact|actions\/cache|vercel@|\.\/target|target\//)
  // the reader secret is never job-level or step-env for any other step
  assert.doesNotMatch(build.split('      - name: Isolated registry install only')[0], /NODE_AUTH_TOKEN|FRAMEBRIAR_PACKAGE_READ_TOKEN/)
  assert.doesNotMatch(build.split('      - name: Check out exact SHA')[1], /NODE_AUTH_TOKEN|FRAMEBRIAR_PACKAGE_READ_TOKEN/)
  // ordinary deployment workflows still have no reader
  for (const name of ['ci', 'preview', 'vercel-bootstrap']) assert.doesNotMatch(read(name), /secrets\.FRAMEBRIAR_PACKAGE_READ_TOKEN/)
})

test('fixed order: trusted code, exact-main verification, isolated install, THEN the target checkout and any target execution', () => {
  const order = [
    '      - name: Check out trusted workflow code only',
    '      - name: Verify exact live main, owner and environment policy; select private or public install',
    '      - name: Isolated registry install only',
    '      - name: Check out exact SHA',
    '      - name: Confirm checkout and manifests are the verified source',
    '      - name: Verify manual migration readiness',
    '      - name: Validate credential-free lifecycle requirements',
    '      - name: Vercel build (production)',
    '      - name: Check out build-output scripts only',
    '      - name: Make build output self-contained',
    '      - name: Refuse dependency trees, private SDK sources and credential files in the output',
    '      - name: Package build output and record checksum',
    '      - name: Upload build output',
  ].map(needle => at(build, needle))
  assert.deepEqual(order, [...order].sort((a, b) => a - b))
  const beforeInstall = build.split('      - name: Isolated registry install only')[0]
  // no target checkout, and nothing from the target tree is executed, before the package-reader step
  assert.doesNotMatch(beforeInstall, /inputs\.sha\s*\}\}\n\s+fetch-depth|path: target|working-directory: target|\btarget\//)
  assert.doesNotMatch(beforeInstall, /npm |npx |vercel|postinstall|prepare-build|bash tools\//)
  // the target checkout is the exact requested SHA, into its own directory
  const target = stepNamed(build, 'Check out exact SHA')
  assert.match(target, /ref: \$\{\{ inputs\.sha \}\}/)
  assert.match(target, /path: target/)
  assert.match(target, /persist-credentials: false/)
  // the lifecycle/credential-free validation, readiness guard and build run in the target, after the install
  for (const fragment of ['Verify manual migration readiness', 'Validate credential-free lifecycle requirements', 'Vercel build (production)']) {
    assert.match(stepNamed(build, fragment), /working-directory: target/)
  }
})

// The pre-token checkout is a real sparse checkout of the exact import closure, never the repository.
function sparsePaths() {
  const step = stepNamed(build, 'Check out trusted workflow code only')
  assert.match(step, /ref: \$\{\{ github\.workflow_sha \}\}/)
  assert.match(step, /persist-credentials: false/)
  assert.match(step, /path: trusted/)
  assert.match(step, /fetch-depth: 1/)
  assert.match(step, /sparse-checkout-cone-mode: false/)
  const list = /sparse-checkout: \|\n((?:\s+[^\n]+\n)+?)\s+sparse-checkout-cone-mode/.exec(step)
  assert.ok(list, 'a sparse-checkout list is required')
  return list[1].split('\n').map(line => line.trim()).filter(Boolean)
}
test('pre-token trusted checkout is the exact minimal import closure and holds no application, target or lifecycle file', () => {
  const paths = sparsePaths()
  assert.deepEqual([...paths].sort(), [
    'tools/framebriar-ci/classify-dependency.mjs',
    'tools/framebriar-ci/isolated-install.sh',
    'tools/framebriar-ci/policy.mjs',
    'tools/framebriar-ci/verify.mjs',
  ])
  for (const p of paths) {
    assert.match(p, /^tools\/framebriar-ci\/[a-z-]+\.(?:mjs|sh)$/, 'no glob, directory or negation patterns')
    assert.ok(fs.statSync(p).isFile())
  }
  const forbidden = /^(?:web|api|hosted|internal|cmd|contracts|db|migrations|vercel\.json|package(?:-lock)?\.json|go\.(?:mod|sum)|tools\/(?:feedback|deploy)\/|\.github\/)/
  for (const p of paths) assert.doesNotMatch(p, forbidden)
  // the closure is computed from the sources: every relative import of every listed module is listed
  const known = new Set(paths)
  for (const p of paths.filter(name => name.endsWith('.mjs'))) {
    const text = fs.readFileSync(p, 'utf8')
    for (const m of text.matchAll(/(?:from\s+|import\s*\()\s*['"](\.[^'"]+)['"]/g)) {
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(p), m[1]))
      assert.ok(known.has(resolved), `${p} imports ${resolved}, which the sparse checkout would not contain`)
    }
    assert.doesNotMatch(text, /require\(|import\(\s*[^'")]/, 'no dynamic or computed imports')
  }
  // everything the pre-token steps run from trusted/ is inside the closure
  const beforeInstall = build.split('      - name: Check out exact SHA')[0]
  for (const m of beforeInstall.matchAll(/trusted\/(tools\/[A-Za-z0-9_./-]+)/g)) assert.ok(known.has(m[1]), `${m[1]} is not in the sparse closure`)
})
test('the sparse closure really loads and the installer parses with ONLY those files present', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sparse-closure-'))
  try {
    for (const p of sparsePaths()) { fs.mkdirSync(path.join(root, path.dirname(p)), {recursive: true}); fs.copyFileSync(p, path.join(root, p)) }
    const load = spawnSync(process.execPath, ['--input-type=module', '-e', "const p = await import(process.argv[1]); if (typeof p.manifestPolicy !== 'function' || typeof p.validateSource !== 'function') process.exit(3)", path.join(root, 'tools/framebriar-ci/policy.mjs')], {encoding: 'utf8', cwd: root})
    assert.equal(load.status, 0, load.stderr)
    const syntax = spawnSync('bash', ['-n', path.join(root, 'tools/framebriar-ci/isolated-install.sh')], {encoding: 'utf8'})
    assert.equal(syntax.status, 0, syntax.stderr)
    // verify.mjs is a script with top-level network I/O; check its static import resolution without running it
    const check = spawnSync(process.execPath, ['--check', path.join(root, 'tools/framebriar-ci/verify.mjs')], {encoding: 'utf8'})
    assert.equal(check.status, 0, check.stderr)
  } finally { /* disposable temp area; nothing is deleted */ }
})

test('Production build verifies the exact main subject and never prepares or guesses a feedback identity', () => {
  const verify = stepNamed(build, 'Verify exact live main, owner and environment policy; select private or public install')
  for (const line of ['VERIFY_CONTEXT: production-build', 'SUBJECT: main', 'TARGET_SHA: ${{ inputs.sha }}', 'APPROVED_WORKFLOW_SHA: ${{ inputs.sha }}', "PR_NUMBER: ''"]) assert.ok(verify.includes(line), line)
  // The repository-variable pin is bound as its own input and is never the dispatch input.
  assert.ok(verify.includes('TRUSTED_WORKFLOW_SHA: ${{ vars.FRAMEBRIAR_TRUSTED_WORKFLOW_SHA }}'))
  assert.equal(verify.split('TRUSTED_WORKFLOW_SHA:').length - 1, 1)
  assert.doesNotMatch(verify, /TRUSTED_WORKFLOW_SHA: \$\{\{ inputs\./)
  assert.match(verify, /run: node trusted\/tools\/framebriar-ci\/verify\.mjs/)
  assert.doesNotMatch(code(prod), /prepare-build\.mjs|FRAMEBRIAR_ENABLED|FRAMEBRIAR_ALLOWED_ORIGIN|FRAMEBRIAR_APP_ID|FRAMEBRIAR_ENVIRONMENT|FRAMEBRIAR_SCREENSHOTS/)
})

test('migration readiness guard is unchanged: unconditional, single, before the build, no skip or ignored failure', () => {
  const guard = stepNamed(build, 'Verify manual migration readiness')
  assert.equal(code(guard).trim(), `- name: Verify manual migration readiness\n        run: bash tools/deploy/check-migration-readiness.sh .\n        working-directory: target`)
  assert.equal(build.split('check-migration-readiness.sh').length - 1, 1)
  assert.doesNotMatch(build, /continue-on-error|if: always\(\)|\|\| true/)
})

test('only compiled output and the non-secret manifest are uploaded; the output is scanned first', () => {
  const uploads = build.split('uses: actions/upload-artifact@').length - 1
  assert.equal(uploads, 1)
  const upload = stepNamed(build, 'Upload build output')
  assert.match(upload, /build-output\.tar/); assert.match(upload, /manifest\.json/)
  assert.doesNotMatch(upload, /node_modules|\.npmrc|web\/|\.env|installroot|framebriar-install/i)
  assert.doesNotMatch(build, /actions\/cache/)
  assert.match(stepNamed(build, 'Refuse dependency trees, private SDK sources and credential files in the output'), /check-output-clean\.sh target\/\.vercel\/output/)
  const pack = stepNamed(build, 'Package build output and record checksum')
  assert.match(pack, /tar -cf "\$RUNNER_TEMP\/out\/build-output\.tar" \.vercel\/output \.vercel\/project\.json/)
  const scripts = stepNamed(build, 'Check out build-output scripts only')
  assert.match(scripts, /ref: \$\{\{ github\.workflow_sha \}\}/); assert.match(scripts, /sparse-checkout: \|/)
  assert.match(scripts, /tools\/deploy\/materialize-output\.sh/); assert.match(scripts, /tools\/deploy\/check-output-clean\.sh/)
})

test('workflow text uses no eval and no broad or variable-expanded deletion', () => {
  for (const text of [build, fs.readFileSync('tools/framebriar-ci/isolated-install.sh', 'utf8'), fs.readFileSync('tools/deploy/check-output-clean.sh', 'utf8')]) {
    assert.doesNotMatch(code(text), /\beval\b|rm\s+-[a-zA-Z]*r|rm\s+-[a-zA-Z]*f/)
  }
})

test('ordinary CI accepts exact-main pushes through the same bridge, still with no Production fallback', () => {
  const ci = read('ci')
  const web = jobBody(ci, 'web')
  assert.match(web, /SUBJECT: \$\{\{ github\.event_name == 'pull_request' && 'pr' \|\| \(github\.ref == 'refs\/heads\/main' && 'main' \|\| 'develop'\) \}\}/)
  assert.match(web, /"\$REF" == refs\/heads\/develop \|\| "\$REF" == refs\/heads\/main/)
  assert.match(web, /Private frontend evidence is not configured for this target; no Production fallback/)
  assert.match(web, /TARGET_SHA: \$\{\{ github\.event_name == 'pull_request' && github\.event\.pull_request\.head\.sha \|\| github\.sha \}\}/)
  assert.match(web, /TRUSTED_WORKFLOW_SHA: \$\{\{ vars\.FRAMEBRIAR_TRUSTED_WORKFLOW_SHA \}\}/)
  assert.doesNotMatch(web, /FRAMEBRIAR_PACKAGE_READ_TOKEN|NODE_AUTH_TOKEN|continue-on-error/)
})

test('reviewed workflow offers the main subject for validation only; Preview stays develop-only', () => {
  const w = read('framebriar-reviewed-ci')
  assert.match(w, /options: \[pr, develop, main\]/)
  assert.match(w, /format\('Reviewed main at \{0\}', inputs\.sha\)/)
  for (const name of ['pull', 'deploy']) assert.match(jobBody(w, name), /if: inputs\.preview && inputs\.subject == 'develop'/)
  const text = jobBody(w, 'validate').split('      - name: Restrict deployment to exact develop subjects')[1].split('      - name: Verify exact source')[0]
  const script = text.split('        run: |\n')[1].split('\n').map(x => x.replace(/^          /, '')).join('\n')
  for (const [preview, subject, passes] of [['true', 'develop', true], ['true', 'main', false], ['true', 'pr', false], ['true', '', false], ['false', 'main', true], ['false', 'pr', true], ['false', 'develop', true]]) {
    const r = spawnSync('bash', ['-e', '-c', script], {env: {PATH: process.env.PATH, PREVIEW_REQUESTED: preview, SUBJECT: subject}, encoding: 'utf8'})
    assert.equal(r.status === 0, passes, `${preview}/${subject}`)
  }
})

test('fault mutation: binding the pin to inputs.sha, dropping it or defaulting it is detected', () => {
  const verify = stepNamed(build, 'Verify exact live main, owner and environment policy; select private or public install')
  const pinLine = 'TRUSTED_WORKFLOW_SHA: ${{ vars.FRAMEBRIAR_TRUSTED_WORKFLOW_SHA }}'
  const bound = text => text.includes(pinLine) && !/TRUSTED_WORKFLOW_SHA: \$\{\{ inputs\./.test(text) && !/TRUSTED_WORKFLOW_SHA: .*(\|\||'[0-9a-f]{40}')/.test(text)
  assert.ok(bound(verify), 'the real step binds the repository variable')
  assert.ok(!bound(verify.replace(pinLine, 'TRUSTED_WORKFLOW_SHA: ${{ inputs.sha }}')), 'inputs.sha binding must be detected')
  assert.ok(!bound(verify.replace(`          ${pinLine}\n`, '')), 'a missing pin must be detected')
  assert.ok(!bound(verify.replace(pinLine, "TRUSTED_WORKFLOW_SHA: ${{ vars.FRAMEBRIAR_TRUSTED_WORKFLOW_SHA || inputs.sha }}")), 'a defaulted pin must be detected')
  assert.ok(!bound(verify.replace(pinLine, `TRUSTED_WORKFLOW_SHA: '${'a'.repeat(40)}'`)), 'a hard-coded pin must be detected')
  // verify.mjs consumes the variable by name and has no fallback to the target
  const code2 = fs.readFileSync('tools/framebriar-ci/verify.mjs', 'utf8')
  assert.match(code2, /trustedWorkflowSha:process\.env\.TRUSTED_WORKFLOW_SHA(?![^,}]*\?\?)/)
  assert.doesNotMatch(code2, /TRUSTED_WORKFLOW_SHA\s*(\?\?|\|\|)/)
})
