import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { checkFramebriarVendor } from '../feedback/check-framebriar-vendor.mjs'

const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'framebriar-vendor-test-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root, 'web/vendor'), { recursive: true })
  fs.mkdirSync(path.join(root, 'web/public/third-party'), { recursive: true })
  fs.cpSync(path.join(source, 'web/vendor/framebriar'), path.join(root, 'web/vendor/framebriar'), { recursive: true })
  fs.copyFileSync(path.join(source, 'web/public/third-party/framebriar-LICENSE.txt'), path.join(root, 'web/public/third-party/framebriar-LICENSE.txt'))
  return root
}
const vendor = root => path.join(root, 'web/vendor/framebriar')
const license = root => path.join(root, 'web/public/third-party/framebriar-LICENSE.txt')

test('the checked-out vendor tree and public license match the pin', () => {
  assert.doesNotThrow(() => checkFramebriarVendor(source))
})

test('accepts a copy of the pinned inventory and public license', t => {
  assert.doesNotThrow(() => checkFramebriarVendor(fixture(t)))
})

for (const [name, mutate] of [
  ['modified client', r => fs.appendFileSync(path.join(vendor(r), 'src/protocol.mjs'), '\n')],
  ['missing client', r => fs.unlinkSync(path.join(vendor(r), 'src/protocol.mjs'))],
  ['extra file', r => fs.writeFileSync(path.join(vendor(r), 'extra.mjs'), '')],
  ['extra directory', r => fs.mkdirSync(path.join(vendor(r), 'extra'))],
  ['modified manifest', r => fs.appendFileSync(path.join(vendor(r), 'PROVENANCE.json'), ' ')],
  ['modified public license', r => fs.appendFileSync(license(r), ' ')],
  ['file symlink', r => { const f = path.join(vendor(r), 'LICENSE'); fs.unlinkSync(f); fs.symlinkSync(license(r), f) }],
  ['directory symlink', r => { const d = path.join(vendor(r), 'src'); fs.rmSync(d, { recursive: true }); fs.symlinkSync(path.join(source, 'web/vendor/framebriar/src'), d) }],
  ['public license symlink', r => { fs.unlinkSync(license(r)); fs.symlinkSync(path.join(vendor(r), 'LICENSE'), license(r)) }],
]) {
  test(`rejects ${name}`, t => {
    const root = fixture(t)
    mutate(root)
    assert.throws(() => checkFramebriarVendor(root))
  })
}
