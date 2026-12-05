import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const require = createRequire(path.join(root, 'frontend/package.json'))
const { createServer } = await import(pathToFileURL(require.resolve('vite')).href)
const { createRenderer, nextTick } = await import(pathToFileURL(require.resolve('vue')).href)
const server = await createServer({ root: path.join(root, 'frontend'), configFile: false, server: { middlewareMode: true, hmr: false } })

const row = (id, status) => ({ id, name: id, email: `${id}@example.invalid`, enabled: true, planType: 'team', status, accessTokenExpiresAt: null, proxy: 'http://127.0.0.1:21001', notesValid: true, groups: [] })
const errorRow = row('needs-reauth', 'error')
const normalRow = row('normal', 'normal')
const encode = body => ({ status: 200, contentType: 'application/json', body: new TextEncoder().encode(JSON.stringify(body)).buffer })

let jobs = []
let errorsCalls = 0
let fullCalls = 0
let jobsCalls = 0
let pendingFull
let fullPayload = null
let clock = Date.now()
const listeners = new Map()
const timers = new Map()
let timerId = 0
let state

globalThis.document = {
  visibilityState: 'visible',
  addEventListener(name, fn) { listeners.set(name, fn) },
  removeEventListener(name) { listeners.delete(name) },
}
globalThis.window = { codexProxyPlugin: { version: 2, theme: 'dark', request: async input => {
  if (input.path === 'api/jobs') {
    jobsCalls++
    return encode({ jobs, automation: { enabled: false } })
  }
  if (input.path === 'api/accounts-errors') {
    errorsCalls++
    return encode({ accounts: [errorRow], complete: false })
  }
  if (input.path === 'api/accounts') {
    fullCalls++
    if (fullPayload) return encode(fullPayload)
    return new Promise(resolve => { pendingFull = payload => resolve(encode(payload)) })
  }
  if (input.path === 'api/tick') return encode({ ok: true })
  throw new Error(`Unexpected mutation: ${input.path}`)
} } }

const nativeNow = Date.now
const nativeSetTimeout = globalThis.setTimeout
const nativeClearTimeout = globalThis.clearTimeout
Date.now = () => clock
globalThis.setTimeout = (fn, delay) => {
  const id = ++timerId
  timers.set(id, { fn, delay })
  return id
}
globalThis.clearTimeout = id => { timers.delete(id) }
const node = () => ({ children: [], parent: null })
const renderer = createRenderer({
  createElement: node,
  createText: node,
  createComment: node,
  setText() {},
  setElementText() {},
  patchProp() {},
  parentNode: value => value.parent,
  nextSibling: () => null,
  insert(child, parent) { child.parent = parent; parent.children.push(child) },
  remove() {},
})
const flush = async () => {
  for (let index = 0; index < 10; index++) {
    await nextTick()
    await new Promise(resolve => setImmediate(resolve))
  }
}
const fireTimer = async () => {
  const [id, timer] = pollTimers()[0] || []
  assert.ok(id, 'expected a scheduled poll')
  timers.delete(id)
  timer.fn()
  await flush()
}
const pollTimers = () => [...timers.entries()].filter(([, timer]) => timer.delay === 15000)

let app
try {
  const { useReauthManager } = await server.ssrLoadModule('/src/useReauthManager.ts')
  app = renderer.createApp({ setup() { state = useReauthManager(); return () => null } })
  app.mount(node())
  await flush()

  assert.equal(errorsCalls, 1)
  assert.equal(fullCalls, 1)
  assert.equal(jobsCalls, 2, 'mount reads status once during initial load and once for the immediate poll')
  assert.deepEqual(state.accounts.value.map(account => account.id), ['needs-reauth'])
  assert.equal(state.directoryCompleting.value, true)
  assert.equal(state.readyToEnableDisplay.value, '…', 'full-directory counters must not show 0 before completion')
  assert.equal(state.accountEmptyText.value, '正在补全账号列表')
  assert.equal(optionsDelay(), 15000)

  pendingFull({ accounts: [errorRow, normalRow], complete: true })
  fullPayload = { accounts: [errorRow, normalRow], complete: true }
  await flush()
  assert.equal(state.directoryCompleting.value, false)
  assert.equal(state.readyToEnableDisplay.value, '0')
  assert.deepEqual(state.accounts.value.map(account => account.id), ['needs-reauth', 'normal'])

  jobs = [{ accountId: 'needs-reauth', requestId: 'running', status: 'running', step: 'login', message: '', startedAt: 1, finishedAt: null }]
  await fireTimer()
  assert.equal(fullCalls, 1, 'normal status polling must not reread the directory')

  jobs = [{ accountId: 'needs-reauth', requestId: 'running', status: 'success', step: 'success', message: '', startedAt: 1, finishedAt: 2 }]
  await fireTimer()
  assert.equal(fullCalls, 2, 'task completion must refresh the account directory')

  clock += 5 * 60 * 1000 + 1
  await fireTimer()
  assert.equal(fullCalls, 3, 'a visible page must refresh the directory after five minutes')

  assert.equal(pollTimers().length, 1)
  document.visibilityState = 'hidden'
  listeners.get('visibilitychange')()
  assert.equal(pollTimers().length, 0, 'hidden pages must stop scheduling status polls')
  const beforeVisible = jobsCalls
  document.visibilityState = 'visible'
  listeners.get('visibilitychange')()
  await flush()
  assert.ok(jobsCalls > beforeVisible, 'becoming visible must refresh status immediately')
  assert.equal(pollTimers().length, 1)

  console.log('PASS error-first render, background completion, 15-second status polling, task-end refresh, five-minute directory refresh and visibility pause')
} finally {
  app?.unmount()
  Date.now = nativeNow
  globalThis.setTimeout = nativeSetTimeout
  globalThis.clearTimeout = nativeClearTimeout
  delete globalThis.window
  delete globalThis.document
  await server.close()
}

function optionsDelay() {
  return pollTimers()[0]?.[1].delay
}
