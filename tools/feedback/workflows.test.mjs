import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
const read = name => fs.readFileSync(`.github/workflows/${name}.yml`, 'utf8')
// Assertion scope change (reviewed): deploy-production.yml used to be in the whole-workflow no-reader list. Its `build`
// job now carries the reviewed, isolated manifest-install step of the Production build (same pattern as the reviewed
// CI install). The blanket assertion therefore contradicted the reviewed design and failed. It is NOT dropped: the
// whole-workflow assertion stays for ci/preview/vercel-bootstrap, and deploy-production gets the stricter job-scoped
// contract below (no reader in any other job; exactly one inert install step in `build`). Nothing is skipped.
const READER = 'secrets.FRAMEBRIAR_PACKAGE_READ_TOKEN'
const steps = text => text.split(/(?=^      - )/m).filter(block => block.startsWith('      - '))
const jobs = text => {
  const body = text.split(/^jobs:\n/m)[1]
  const parts = body.split(/^  ([a-z][a-z-]*):\n/m)
  const out = {}
  for (let i = 1; i < parts.length; i += 2) out[parts[i]] = parts[i + 1]
  return out
}
// Returns every violation of the Production reader contract (empty list = compliant).
function productionReaderViolations(workflow, installScript) {
  const bad = []
  if (workflow.split(READER).length - 1 !== 1) bad.push('the reader must be referenced exactly once in the whole workflow')
  const all = jobs(workflow)
  for (const [name, body] of Object.entries(all)) if (name !== 'build' && body.includes('FRAMEBRIAR_PACKAGE_READ_TOKEN')) bad.push(`reader in job ${name}`)
  if (/^env:[\s\S]*?FRAMEBRIAR_PACKAGE_READ_TOKEN/m.test(workflow.split(/^jobs:\n/m)[0])) bad.push('reader in workflow-level env')
  const build = all.build ?? ''
  if (/^    env:[\s\S]*?^    steps:/m.test(build) && /^    env:\n(?:      .*\n)*?      .*FRAMEBRIAR_PACKAGE_READ_TOKEN/m.test(build)) bad.push('reader in build job-level env')
  const readers = steps(build).filter(block => block.includes('FRAMEBRIAR_PACKAGE_READ_TOKEN'))
  if (readers.length !== 1) { bad.push(`build must have exactly one reader step (found ${readers.length})`); return bad }
  const step = readers[0]
  if (!/name: Isolated registry install only\n/.test(step)) bad.push('reader step is not the isolated install step')
  if (!/\n        if: steps\.source\.outputs\.private == 'true'\n/.test(step)) bad.push('reader step is not gated on the verified private result')
  if (!/\n        run: bash trusted\/tools\/framebriar-ci\/isolated-install\.sh "\$RUNNER_TEMP\/framebriar-install\/project"\n$/.test(step.replace(/\n+$/, '\n'))) bad.push('reader step does not only run the trusted isolated-install helper')
  if (/uses:|upload-artifact|actions\/cache|actions\/checkout|target\/|inputs\.|vercel|npm (?:run|rebuild|install|exec)|npx |VERCEL_TOKEN/.test(step.split('\n').filter(l => !/^\s*#/.test(l)).join('\n'))) bad.push('reader step touches the target, lifecycle, upload or deployment')
  // the reader may only appear in that step, which must come after verification and before the target checkout
  const order = ['name: Verify exact live main', 'name: Isolated registry install only', 'name: Check out exact SHA'].map(n => build.indexOf(n))
  if (order.some(i => i < 0) || order[0] > order[1] || order[1] > order[2]) bad.push('reader step is out of order')
  if (!/env -i/.test(installScript) || !/npm ci --ignore-scripts/.test(installScript)) bad.push('helper no longer installs under env -i with --ignore-scripts')
  return bad
}
test('ordinary CI and deployment workflows receive no private package reader', () => {
  for (const name of ['ci', 'preview', 'vercel-bootstrap']) {
    assert.doesNotMatch(read(name), /secrets\.FRAMEBRIAR_PACKAGE_READ_TOKEN/)
  }
  const ci = read('ci')
  assert.match(ci, /TRUSTED_WORKFLOW_SHA: \$\{\{ vars.FRAMEBRIAR_TRUSTED_WORKFLOW_SHA \}\}/)
  assert.match(ci, /node .trusted-evidence\/tools\/framebriar-ci\/bridge.mjs/)
  assert.match(ci, /needs.affected.outputs.hosted_go == 'true'/)
})
test('protected installation confines package reader to inert manifest install', () => {
  const workflow = read('framebriar-reviewed-ci')
  const blocks = workflow.split(/(?=^      - )/m)
  const readers = blocks.filter(block => block.includes('secrets.FRAMEBRIAR_PACKAGE_READ_TOKEN'))
  assert.equal(readers.length, 1)
  assert.match(readers[0], /npm ci --ignore-scripts/)
  assert.match(readers[0], /env -i/)
  assert.doesNotMatch(readers[0], /npm (?:run|rebuild)|upload-artifact|actions\/cache|vercel@/)
  assert.match(workflow, /environment: framebriar-ci/)
  assert.match(workflow, /test:browser/)
  assert.match(workflow, /check-targets.sh/)
})

test('Production workflow: no reader in any job except the reviewed build; exactly one inert isolated manifest-install step there', () => {
  const helper = fs.readFileSync('tools/framebriar-ci/isolated-install.sh', 'utf8')
  assert.deepEqual(productionReaderViolations(read('deploy-production'), helper), [])
  const all = jobs(read('deploy-production'))
  assert.deepEqual(Object.keys(all), ['verify', 'pull', 'build', 'deploy', 'tag'])
})
test('Production reader contract rejects every static mutation (negative controls)', () => {
  const real = read('deploy-production')
  const helper = fs.readFileSync('tools/framebriar-ci/isolated-install.sh', 'utf8')
  const readerEnv = '        env:\n          NODE_AUTH_TOKEN: ${{ secrets.FRAMEBRIAR_PACKAGE_READ_TOKEN }}\n'
  assert.ok(real.includes(readerEnv))
  const inject = job => real.replace(new RegExp(`(\\n  ${job}:\\n(?:.*\\n)*?    steps:\\n)`), `$1      - name: Injected reader\n${readerEnv}        run: true\n\n`)
  const mutations = {
    'reader in verify': inject('verify'),
    'reader in pull': inject('pull'),
    'reader in deploy': inject('deploy'),
    'reader in tag': inject('tag'),
    'a second reader step in build': real.replace('      - name: Check out exact SHA\n', `      - name: Second reader\n${readerEnv}        run: true\n\n      - name: Check out exact SHA\n`),
    'a second occurrence inside the reader step': real.replace(readerEnv, readerEnv.replace('        env:\n', '        env:\n          OTHER: ${{ secrets.FRAMEBRIAR_PACKAGE_READ_TOKEN }}\n')),
    'reader in workflow-level env': real.replace('\nenv:\n', '\nenv:\n  FRAMEBRIAR_PACKAGE_READ_TOKEN: ${{ secrets.FRAMEBRIAR_PACKAGE_READ_TOKEN }}\n'),
    'reader step uninstalled (no reader in build)': real.replace(readerEnv, ''),
    'reader step ungated': real.replace("        if: steps.source.outputs.private == 'true'\n" + readerEnv, readerEnv),
    'reader step runs the target lifecycle': real.replace('isolated-install.sh "$RUNNER_TEMP/framebriar-install/project"', 'isolated-install.sh "$RUNNER_TEMP/framebriar-install/project"\n          npm run build --prefix target'),
    'reader step runs vercel': real.replace('isolated-install.sh "$RUNNER_TEMP/framebriar-install/project"', 'isolated-install.sh "$RUNNER_TEMP/framebriar-install/project" && npx vercel deploy --prebuilt'),
    'reader step uploads': real.replace(readerEnv, `        uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2\n${readerEnv}`),
    'reader step executes the target checkout': real.replace('bash trusted/tools/framebriar-ci/isolated-install.sh "$RUNNER_TEMP/framebriar-install/project"', 'bash target/tools/framebriar-ci/isolated-install.sh "$RUNNER_TEMP/framebriar-install/project"'),
    'reader step moved after the target checkout': (() => {
      const m = real.match(/      # The only step that can see the package reader[\s\S]*?isolated-install\.sh "\$RUNNER_TEMP\/framebriar-install\/project"\n\n/)
      return real.replace(m[0], '').replace('      - name: Confirm checkout and manifests', m[0] + '      - name: Confirm checkout and manifests')
    })(),
  }
  for (const [name, text] of Object.entries(mutations)) {
    assert.notEqual(text, real, `${name}: the mutation must change the workflow`)
    assert.notDeepEqual(productionReaderViolations(text, helper), [], `${name} must be rejected`)
  }
  assert.notDeepEqual(productionReaderViolations(real, helper.replaceAll('--ignore-scripts', '')), [], 'a helper without --ignore-scripts must be rejected')
  assert.notDeepEqual(productionReaderViolations(real, helper.replaceAll('env -i', 'env')), [], 'a helper without env -i must be rejected')
})
