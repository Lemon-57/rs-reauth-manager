import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
const root = fileURLToPath(new URL('..', import.meta.url))
const require = createRequire(path.join(root, 'frontend/package.json'))
const { createServer } = await import(pathToFileURL(require.resolve('vite')).href)
const server = await createServer({ root: path.join(root, 'frontend'), configFile: false, server: { middlewareMode: true, hmr: false } })
try {
  const { importResult } = await server.ssrLoadModule('/src/format.ts')
  const job = { accountId: '', requestId: 'fixture:import', status: 'review', step: 'review', message: '后台调用已中断，执行结果未确认', startedAt: 1, finishedAt: 2, importInfo: { line: 1, email: 'fixture@example.invalid' } }
  const account = { id: 'saved', email: 'fixture@example.invalid', enabled: false, status: 'disabled', planType: 'team', groups: [] }
  const loading = importResult(job, [], undefined, 'loading')
  assert.equal(loading.label, '导入核验失败'); assert.ok(!loading.current.includes('未找到'))
  assert.equal(loading.issue, job.message)
  const unread = importResult(job, [], undefined, 'unavailable')
  assert.equal(unread.label, '导入核验失败'); assert.ok(unread.current.includes('账号列表读取失败'))
  const sameEmail = importResult(job, [account])
  assert.equal(sameEmail.saved, false); assert.equal(sameEmail.label, '导入核验失败')
  assert.ok(sameEmail.current.includes('Team')); assert.ok(sameEmail.current.includes('已停用'))
  const saved = importResult({ ...job, accountId: 'saved' }, [account])
  assert.equal(saved.saved, true); assert.equal(saved.label, '导入核验失败')
  assert.equal(saved.tone, 'danger'); assert.match(saved.current, /账号已入库/)
  const ambiguous = importResult(job, [account, { ...account, id: 'other' }])
  assert.equal(ambiguous.saved, false); assert.ok(!ambiguous.current.includes('同邮箱账号'))
  const absent = importResult(job, [])
  assert.equal(absent.saved, false); assert.ok(absent.current.includes('完整列表未找到'))
  const update = { ...job, accountId: 'saved', importInfo: { ...job.importInfo, rtUpdate: true } }
  assert.equal(importResult(update, [account]).label, 'RT 更新核验失败')
  assert.equal(importResult(update, [account]).saved, false)
  assert.equal(importResult({ ...update, status: 'success' }, [account]).label, 'RT 更新成功')
  assert.equal(importResult({ ...job, status: 'success' }, [], undefined, 'loading').label, '导入成功')
  assert.equal(importResult({ ...update, status: 'failed' }, [account]).label, 'RT 更新失败')
  assert.equal(importResult({ ...job, status: 'failed' }, []).label, '导入失败')
  assert.equal(importResult({ ...job, status: 'interrupted' }, []).issue, job.message)
  assert.equal(importResult({ ...job, status: 'failed', message: '' }, []).issue, '历史记录未保存具体失败原因')
  assert.equal(importResult({ ...job, accountId: 'saved', status: 'failed' }, [], undefined, 'partial').label, '导入失败')
  assert.match(importResult({ ...job, accountId: 'saved', status: 'failed' }, [account]).current, /账号已入库/)
  assert.equal(importResult({ ...job, status: 'cancelled' }, []).label, '导入已取消')
  console.log('PASS account readback, saved identity, ambiguous outcomes, confirmed failures, and cancellations')
} finally { await server.close() }
