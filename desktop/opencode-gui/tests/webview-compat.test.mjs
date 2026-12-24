import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const appRoot = path.resolve(here, '../upstream-package/v2.4.5/packages/app')
const hubHtml = readFileSync(path.join(appRoot, 'hub.html'), 'utf8')
const scriptPath = path.join(appRoot, 'public/hub-webview-compat.js')

function loadCompatSource() {
  return readFileSync(scriptPath, 'utf8')
}

function createLegacyRealm() {
  class LegacyURL extends URL {}
  LegacyURL.canParse = undefined
  LegacyURL.parse = undefined
  const context = vm.createContext({ URL: LegacyURL, console })
  // A fresh vm realm still carries modern intrinsics; strip the methods the
  // legacy WebView lacks so the compat fallback is what actually runs.
  vm.runInContext(`
    delete Array.prototype.toSorted
    delete Array.prototype.toReversed
    delete Array.prototype.toSpliced
    delete Array.prototype.with
  `, context)
  return context
}

test('hub.html loads the webview compat as a classic script after storage and before theme', () => {
  const storage = hubHtml.indexOf('hub-storage-preload.js')
  const compat = hubHtml.indexOf('hub-webview-compat.js')
  const theme = hubHtml.indexOf('oc-theme-preload.js')
  const moduleEntry = hubHtml.indexOf('type="module"')
  assert.ok(storage !== -1, 'storage preload missing')
  assert.ok(compat !== -1, 'compat script missing from hub.html')
  assert.ok(storage < compat, 'compat must come after storage preload')
  assert.ok(compat < theme, 'compat must come before theme preload')
  assert.ok(compat < moduleEntry, 'compat must come before the module entry')
  assert.match(hubHtml, /<script src="%BASE_URL%hub-webview-compat\.js"><\/script>/)
})

test('installs URL.parse/canParse fallbacks in a legacy realm', () => {
  const context = createLegacyRealm()
  vm.runInContext(loadCompatSource(), context)
  const probe = (expression) => vm.runInContext(expression, context)

  assert.equal(probe('typeof URL.canParse'), 'function')
  assert.equal(probe('typeof URL.parse'), 'function')
  assert.equal(probe(`URL.canParse('/opencode-gui/', 'https://hub.test')`), true)
  assert.equal(probe(`URL.canParse('/opencode-gui/')`), false)
  assert.equal(probe(`URL.canParse('https://exa mple.invalid/')`), false)
  assert.equal(probe(`URL.canParse('not a url at all')`), false)
  assert.equal(probe(`URL.parse('https://hub.test/mobile') instanceof URL`), true)
  assert.equal(probe(`URL.parse('https://hub.test/mobile').hostname`), 'hub.test')
  assert.equal(probe(`URL.parse('/relative', 'https://hub.test/base/').href`), 'https://hub.test/relative')
  assert.equal(probe(`URL.parse('http://')`), null)
  assert.equal(probe(`URL.parse('::not-a-url::')`), null)
  // Invalid input must never become a usable URL object.
  assert.equal(probe(`URL.parse('')`), null)
})

test('installs array copying methods in a legacy realm without mutating sources', () => {
  const context = createLegacyRealm()
  vm.runInContext(loadCompatSource(), context)
  const probe = (expression) => vm.runInContext(expression, context)

  probe(`globalThis.sortedInput = Object.freeze([3, 1, 2])`)
  assert.equal(probe(`globalThis.sortedInput.toSorted((a, b) => a - b).join(',')`), '1,2,3')
  assert.equal(probe(`globalThis.sortedInput.join(',')`), '3,1,2')

  probe(`globalThis.reversedInput = Object.freeze([1, 2, 3])`)
  assert.equal(probe(`globalThis.reversedInput.toReversed().join(',')`), '3,2,1')
  assert.equal(probe(`globalThis.reversedInput.join(',')`), '1,2,3')

  probe(`globalThis.splicedInput = Object.freeze([1, 2, 3, 4])`)
  assert.equal(probe(`globalThis.splicedInput.toSpliced(-2, 1, 9).join(',')`), '1,2,9,4')
  // Omitted deleteCount deletes to the end; explicit undefined deletes nothing.
  assert.equal(probe(`globalThis.splicedInput.toSpliced(1).join(',')`), '1')
  assert.equal(probe(`globalThis.splicedInput.toSpliced(1, undefined).join(',')`), '1,2,3,4')
  assert.equal(probe(`globalThis.splicedInput.join(',')`), '1,2,3,4')

  probe(`globalThis.withInput = Object.freeze([1, 2, 3])`)
  assert.equal(probe(`globalThis.withInput.with(-1, 9).join(',')`), '1,2,9')
  assert.equal(probe(`globalThis.withInput.with(0, 7).join(',')`), '7,2,3')
  assert.equal(probe(`globalThis.withInput.join(',')`), '1,2,3')
  assert.equal(probe(`(() => { try { globalThis.withInput.with(5, 0); return 'no-throw' } catch (error) { return error.name } })()`), 'RangeError')
  assert.equal(probe(`globalThis.withInput.join(',')`), '1,2,3')
})

test('never overrides native implementations', () => {
  class NativeURL extends URL {}
  NativeURL.canParse = () => true
  NativeURL.parse = () => null
  const context = vm.createContext({ URL: NativeURL })
  vm.runInContext('for (const name of ["toSorted","toReversed","toSpliced","with"]) Array.prototype[name] = () => null', context)
  const snapshot = '[URL.canParse, URL.parse, Array.prototype.toSorted, Array.prototype.toReversed, Array.prototype.toSpliced, Array.prototype.with]'
  const before = vm.runInContext(snapshot, context)
  vm.runInContext(loadCompatSource(), context)
  const after = vm.runInContext(snapshot, context)
  assert.equal(after.length, 6)
  for (let index = 0; index < before.length; index += 1) {
    assert.strictEqual(after[index], before[index])
  }
})
