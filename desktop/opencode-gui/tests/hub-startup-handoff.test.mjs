import test from 'node:test'
import assert from 'node:assert/strict'
import { installHubStartup, hubStartup } from '../upstream-package/v2.4.5/packages/app/src/runtime/hub-startup.ts'

test('Shared handoffs target the only visible editor and a retry never writes to the next tab', async (t) => {
  const events = []
  const parent = { postMessage: (msg, origin) => events.push([msg, origin]) }
  const origin = 'https://portal.example'
  const token = 'a'.repeat(32)
  let receive
  let inputs = 0
  globalThis.window = {
    parent, clearTimeout, setTimeout,
    addEventListener(type, cb) { if (type === 'message') receive = cb },
    dispatchEvent(evt) { if (evt.type === 'input') inputs++ },
  }
  globalThis.location = { ancestorOrigins: [origin], origin }
  globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 1)
  globalThis.cancelAnimationFrame = clearTimeout
  t.after(() => {
    for (const key of ['window', 'location', 'requestAnimationFrame', 'cancelAnimationFrame', '__HUB_STARTUP__']) {
      delete globalThis[key]
    }
  })
  installHubStartup(token, true)
  let tab = 'first'
  const inserted = []
  const startup = hubStartup()
  for (const name of ['first', 'second']) {
    const editor = {
      visible: () => tab === name || tab === 'both',
      async insert(text, focus) {
        inserted.push([name, text, focus])
        return true
      },
    }
    startup.attach(editor)
    startup.ready(editor)
  }
  await new Promise(resolve => setTimeout(resolve, 95))
  const send = (id, from = origin) => receive({
    source: parent, origin: from,
    data: { type: 'opencode.startupHandoff', version: 1, token, handoffId: 'hnd_' + id.repeat(32), text: id, focus: true },
  })
  await send('1', 'https://another.example')
  await send('1')
  tab = 'second'
  await send('1')
  tab = 'both'
  await send('2')
  tab = 'second'
  await send('2')
  assert.deepEqual(inserted, [['first', '1', true], ['second', '2', true]])
  assert.equal(inputs, 2)
  const replies = events.filter(([msg]) => msg.type === 'opencode.startupHandoffApplied')
  assert.deepEqual(replies.map(([msg, target]) => [msg.handoffId, target]),
    ['1', '1', '2'].map(id => ['hnd_' + id.repeat(32), origin]))
})
