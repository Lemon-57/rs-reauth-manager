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
const accounts = [row('abnormal', 'error'), row('email', 'error'), row('banned', 'error'), row('recovered', 'normal'), row('paused-success', 'disabled'), row('quota-with-history', 'quota_exhausted'), row('quota-only', 'quota_exhausted'), row('paused-invalid', 'error'), row('queued-paused', 'disabled')]
accounts[4].enabled = false
accounts[7].enabled = false
accounts[8].enabled = false
const result = (id, status) => ({ accountId: id, requestId: `${id}-${status}`, status, step: status, message: '', startedAt: 1, finishedAt: 2 })
let jobs = [
  { ...result('recovered', 'success'), automatic: true },
  { accountId: 'queued-paused', requestId: 'batch-1:queued-paused', status: 'queued', step: 'queued', message: '', startedAt: null, finishedAt: null },
]
const emailMessage = '邮箱验证码验证：上游要求邮箱验证码，当前任务不支持人工补码续跑（HTTP 200）'
const banMessage = '提交 2FA 动态码：账号已被封禁或停用，上游拒绝继续登录（HTTP 403）'
const details = {
  email: { category: 'email_verification', message: emailMessage, failedAt: 1 },
  banned: { category: 'account_banned', message: banMessage, failedAt: 1 },
  recovered: { category: 'email_verification', message: emailMessage, failedAt: 1 },
  'paused-success': { category: 'email_verification', message: emailMessage, failedAt: 1 },
  'quota-with-history': { category: 'email_verification', message: emailMessage, failedAt: 1 },
}
const outcomes = {
  email: { requestId: 'batch-1:email', batchId: 'batch-1', status: 'failed', step: 'login_rejected', category: 'email_verification', at: 2, message: emailMessage },
  banned: { requestId: 'batch-1:banned', batchId: 'batch-1', status: 'failed', step: 'login_rejected', category: 'account_banned', at: 2, message: banMessage },
  recovered: { requestId: 'batch-1:recovered', batchId: 'batch-1', status: 'failed', step: 'login_rejected', category: 'email_verification', at: 1, message: emailMessage },
  'paused-success': { requestId: 'batch-1:paused-success', batchId: 'batch-1', status: 'success', step: 'success', at: 3, message: '' },
}
const summary = () => ({
  requestId: 'batch-1',
  submittedAt: 1,
  total: 4,
  queued: jobs.filter(j => j.status === 'queued').length,
  running: jobs.filter(j => j.status === 'running').length,
  success: 1,
  failed: 2,
  review: 0,
  interrupted: 0,
  cancelled: 0,
  results: { 'paused-success': 'success', email: 'failed', banned: 'failed' },
})
const current = () => ({ jobs, loginFailures: Object.keys(details), loginFailureDetails: details, batchSummary: summary(), latestOutcomes: outcomes, automation: { enabled: false } })
const encode = body => ({ status: 200, contentType: 'application/json', body: new TextEncoder().encode(JSON.stringify(body)).buffer })
let enableCalls = 0
globalThis.window = { codexProxyPlugin: { version: 2, theme: 'dark', request: async input => {
  if (input.path === 'api/accounts-errors') return encode({ accounts: accounts.filter(row => row.status === 'error'), complete: false })
  if (input.path === 'api/accounts') return encode({ accounts, complete: true })
  if (input.path === 'api/jobs') return encode(current())
  if (input.path === 'api/enable') {
    const request = JSON.parse(input.body)
    assert.equal(request.confirmation, 'enable_verified_accounts')
    assert.deepEqual(request.accountIds, ['paused-success'])
    enableCalls++
    accounts[4].enabled = true
    accounts[4].status = 'normal'
    return encode({ enabledAccountIds: ['paused-success'], ...current() })
  }
  if (input.path === 'api/submit') {
    const request = JSON.parse(input.body)
    assert.deepEqual(request.accountIds, ['recovered'])
    delete details.recovered
    outcomes.recovered = { requestId: request.requestId + ':recovered', batchId: request.requestId, status: 'success', step: 'success', at: 5, message: '' }
    jobs = [{ ...result('recovered', 'success'), requestId: request.requestId + ':recovered', automatic: false }]
    return encode(current())
  }
  if (input.path === 'api/tick') {
    assert.equal(state.loginFailed(accounts[3]), false, 'A normal account must not inherit a historical failure from a partial response')
    return encode({ ok: true })
  }
  throw new Error('Unexpected mutation: ' + input.path)
} } }
const node = () => ({ children: [], parent: null })
const renderer = createRenderer({ createElement: node, createText: node, createComment: node, setText() {}, setElementText() {}, patchProp() {}, parentNode: n => n.parent, nextSibling: () => null, insert(c,p) { c.parent=p;p.children.push(c) }, remove() {} })
const flush = async () => { for (let i=0;i<8;i++) { await nextTick();await new Promise(resolve => setImmediate(resolve)) } }
let app, state
try {
  const { useReauthManager } = await server.ssrLoadModule('/src/useReauthManager.ts')
  const { parseJobs } = await server.ssrLoadModule('/src/api/schemas/reauth.ts')
  assert.equal(parseJobs({ jobs: [] }).loginFailureDetails, undefined)
  assert.throws(() => parseJobs({ jobs: [], loginFailureDetails: { a: { category: 'guessed-ban', message: 'HTTP 403', failedAt: 1 } } }), /登录失败原因/)
  for (let load=0;load<2;load++) {
    app = renderer.createApp({ setup() { state=useReauthManager();return () => null } });app.mount(node());await flush()
    assert.deepEqual(state.accountStatusOptions.map(option => option.label), ['RS 异常', '已启用正常', '已启用额度耗尽', '已停用', '全部账号状态'])
    assert.deepEqual(state.authStatusOptions.map(option => option.label), ['全部授权状态', '授权队列', '授权成功·未启用', '授权成功', '邮箱验证', '账号封禁', '其他失败/待核对'])
    assert.deepEqual(state.filtered.value.map(row => row.id), ['abnormal', 'email', 'banned', 'paused-invalid'])
    assert.equal(state.filtered.value.length, state.eligibleCount.value)
    assert.equal(state.success.value, 1, 'persisted batch success survives page reload')
    assert.equal(state.failed.value, 2, 'persisted batch unfinished survives page reload')
    assert.equal(state.readyToEnableCount.value, 1)
    state.accountSelection.value = 'quota_exhausted';await nextTick()
    assert.deepEqual(state.filtered.value.map(row => row.id), ['quota-with-history', 'quota-only'])
    state.accountSelection.value = 'all';await nextTick()
    assert.equal(state.filtered.value.length, accounts.length)
    state.accountSelection.value = 'normal';await nextTick()
    assert.deepEqual(state.filtered.value.map(row => row.id), ['recovered'])
    // 从默认 RS 异常直接切插件授权筛选时，自动放开 RS 账号状态为全部
    state.accountSelection.value = 'error';await nextTick()
    state.authSelection.value = 'queue';await nextTick()
    assert.equal(state.accountFilter.value, 'all')
    assert.deepEqual(state.filtered.value.map(row => row.id), ['queued-paused'])
    state.authSelection.value = 'email_verification';await nextTick()
    // recovered（status=normal）与 paused-success（后续已成功）均不得出现在邮箱验证
    assert.deepEqual(state.filtered.value.map(row => row.id), ['email', 'quota-with-history'])
    assert.equal(state.loginFailed(accounts[3]), false)
    assert.equal(state.loginFailed(accounts[4]), false)
    assert.equal(state.failureOf(accounts[3]).failedAt, 1)
    assert.equal(state.failureLabel(accounts[1]), '邮箱验证')
    assert.equal(state.failureLabel(accounts[2]), '账号封禁')
    state.authSelection.value = 'account_banned';await nextTick()
    assert.deepEqual(state.filtered.value.map(row => row.id), ['banned'])
    state.authSelection.value = 'auth_success_disabled';await nextTick()
    assert.deepEqual(state.filtered.value.map(row => row.id), ['paused-success'])
    state.showResults('batch_success');await nextTick()
    assert.equal(state.authSelection.value, '');assert.equal(state.authPlaceholder.value, '最近批次成功')
    assert.deepEqual(state.filtered.value.map(row => row.id), ['paused-success'])
    state.showResults('batch_unfinished');await nextTick()
    assert.equal(state.authPlaceholder.value, '最近批次未完成')
    assert.deepEqual(state.filtered.value.map(row => row.id), ['email', 'banned'])
    app.unmount()
  }
  app = renderer.createApp({ setup() { state=useReauthManager();return () => null } });app.mount(node());await flush()
  state.showResults('auth_success_disabled');await nextTick()
  state.selectAll(true);await nextTick()
  assert.deepEqual(state.enableChosen.value.map(a => a.id), ['paused-success'])
  state.openEnableConfirm();assert.equal(state.showEnableConfirm.value, true)
  await state.confirmEnableSelected();await flush()
  assert.equal(enableCalls, 1)
  assert.equal(state.showEnableConfirm.value, false)
  assert.equal(state.readyToEnableCount.value, 0)
  state.authSelection.value = 'email_verification'
  jobs = [];await state.load();await nextTick()
  assert.deepEqual(state.filtered.value.map(row => row.id), ['email', 'quota-with-history'])
  await state.submit([accounts[3]]);await nextTick()
  assert.deepEqual(state.filtered.value.map(row => row.id), ['email', 'quota-with-history'])
  assert.equal(state.loginFailed(accounts[3]), false)
  const importJob = (line, status, accountId = '', batch = 'import-current') => ({
    ...result(accountId, status),
    requestId: `${batch}:${line}`,
    importInfo: { line, email: accountId ? `${accountId}@example.invalid` : `import-${line}@example.invalid` },
  })
  jobs = [
    importJob(1, 'failed', '', 'import-older'),
    importJob(1, 'success', 'recovered'),
    importJob(2, 'failed'),
    importJob(3, 'review'),
    importJob(4, 'review', 'recovered'),
    importJob(5, 'interrupted'),
    importJob(6, 'cancelled'),
    importJob(7, 'queued'),
  ]
  state.authSelection.value = 'other_unfinished'
  await state.load()
  const imports = state.importsByResult.value
  assert.equal(imports.all.length, 7)
  assert.deepEqual(imports.success.map(job => job.importInfo.line), [1])
  assert.deepEqual(imports.failed.map(job => job.importInfo.line), [2, 3, 4, 5])
  assert.deepEqual(state.filtered.value.map(row => row.id), [])
  console.log('PASS RS and authorization filters, persisted outcomes, confirmed enablement, and import results independent of existing accounts')
} finally {
  app?.unmount();delete globalThis.window;await server.close()
}
