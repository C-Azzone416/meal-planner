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
  fs.cpSync(path.join(source, 'web/vendor/framebriar'), path.join(root, 'web/vendor/framebriar'), { recursive: true })
  return root
}
const vendor = root => path.join(root, 'web/vendor/framebriar')

test('the checked-out vendor tree matches the pin', () => {
  assert.doesNotThrow(() => checkFramebriarVendor(source))
})

test('accepts a copy of the pinned inventory', t => {
  assert.doesNotThrow(() => checkFramebriarVendor(fixture(t)))
})

for (const [name, mutate, reason] of [
  ['modified client', r => fs.appendFileSync(path.join(vendor(r), 'src/protocol.mjs'), '\n'), /content mismatch src\/protocol\.mjs/],
  ['missing client', r => fs.unlinkSync(path.join(vendor(r), 'src/protocol.mjs')), /missing vendor file/],
  ['extra file', r => fs.writeFileSync(path.join(vendor(r), 'extra.mjs'), ''), /unexpected file extra\.mjs/],
  ['extra directory', r => fs.mkdirSync(path.join(vendor(r), 'extra')), /unexpected directory extra/],
  ['modified manifest', r => fs.appendFileSync(path.join(vendor(r), 'PROVENANCE.json'), ' '), /manifest differs from pinned version/],
  ['modified vendor license', r => fs.appendFileSync(path.join(vendor(r), 'LICENSE'), ' '), /content mismatch LICENSE/],
  ['file symlink', r => { const f = path.join(vendor(r), 'LICENSE'); fs.unlinkSync(f); fs.symlinkSync(path.join(source, 'web/vendor/framebriar/LICENSE'), f) }, /symlink LICENSE/],
  ['directory symlink', r => { const d = path.join(vendor(r), 'src'); fs.rmSync(d, { recursive: true }); fs.symlinkSync(path.join(source, 'web/vendor/framebriar/src'), d) }, /symlink src/],
]) {
  test(`rejects ${name}`, t => {
    const root = fixture(t)
    mutate(root)
    assert.throws(() => checkFramebriarVendor(root), reason)
  })
}
