import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('../frontend/', import.meta.url))
const require = createRequire(path.join(root, 'package.json'))
const { createServer } = await import(pathToFileURL(require.resolve('vite')).href)
const { createRenderer, watch } = await import(pathToFileURL(require.resolve('vue')).href)
const server = await createServer({ root, configFile: false, server: { middlewareMode: true, hmr: false } })
const renderer = createRenderer({ createComment: () => ({}), insert() {}, remove() {} })

function row(id) {
  return {
    id, name: id, email: null, planType: 'free', proxy: null, enabled: false,
    status: 'error', accessTokenExpiresAt: null, notesValid: false, groups: [],
  }
}

function reply(data, status = 200) {
  return { status, contentType: 'application/json', body: new TextEncoder().encode(JSON.stringify(data)).buffer }
}

async function until(condition) {
  for (let turn = 0; turn < 20; turn++) {
    if (condition()) return
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.ok(condition(), 'Expected the mocked request or state transition')
}

async function withPage(useReauthManager, size, test) {
  const ids = Array.from({ length: size }, (_, index) => `acct_${index}`)
  const remaining = new Set(ids)
  const batches = []
  const calls = []
  const directory = (visible = [...remaining], complete = true) => reply({ accounts: visible.map(row), complete })
  const deleteBatch = batch => {
    for (const id of batch) assert.ok(remaining.delete(id), `Duplicate or unknown deletion: ${id}`)
    return reply({ deletedAccountIds: batch.toReversed(), jobs: [] })
  }
  const mock = { readDirectory: () => directory(), deleteBatch }
  globalThis.window = { codexProxyPlugin: { version: 2, theme: 'dark', request: async input => {
    calls.push(input.path)
    if (input.path === 'api/jobs') return reply({ jobs: [] })
    if (input.path === 'api/accounts-errors') return directory(ids, false)
    if (input.path === 'api/accounts') return mock.readDirectory()
    if (input.path === 'api/delete') {
      const { accountIds } = JSON.parse(input.body)
      batches.push(accountIds)
      return mock.deleteBatch(accountIds)
    }
    throw new Error(`Unexpected request ${input.path}`)
  } } }
  let state
  let mounted = false
  const app = renderer.createApp({ setup() { state = useReauthManager(); return () => null } })
  function unmount() {
    if (mounted) app.unmount()
    mounted = false
  }
  try {
    await test({
      ids, batches, calls, mock, directory, deleteBatch, unmount,
      async mount() {
        app.mount({})
        mounted = true
        await until(() => calls.includes('api/accounts') && calls.filter(call => call === 'api/jobs').length === 2)
        state.selectAll(true)
        assert.deepEqual(state.selected.value, ids)
        return state
      },
    })
  } finally {
    unmount()
    delete globalThis.window
  }
}

try {
  const { useReauthManager } = await server.ssrLoadModule('/src/useReauthManager.ts')
  await withPage(useReauthManager, 217, async ({ ids, batches, calls, mock, mount, deleteBatch, directory }) => {
    const receipts = Array.from({ length: 3 }, () => Promise.withResolvers())
    const finalRead = Promise.withResolvers()
    mock.deleteBatch = async batch => {
      await receipts[batches.length - 1].promise
      return deleteBatch(batch)
    }
    const state = await mount()
    await until(() => state.directoryComplete.value)
    mock.readDirectory = () => finalRead.promise
    const operation = state.deleteSelected()
    await state.deleteSelected()
    for (const [index, size] of [100, 100, 17].entries()) {
      await until(() => batches.length === index + 1)
      assert.equal(batches[index].length, size)
      assert.equal(state.busy.value, true)
      receipts[index].resolve()
    }
    await until(() => calls.at(-1) === 'api/accounts')
    assert.equal(state.deleting.value, true)
    assert.deepEqual(batches.flat(), ids)
    finalRead.resolve(directory())
    await operation
    assert.deepEqual(state.accounts.value, [])
    assert.deepEqual(state.selected.value, [])
    assert.equal(state.notice.value, '已从 RS 网关删除 217 个账号')
    assert.equal(state.busy.value, false)
  })
  console.log('PASS 217 selected IDs are sent once in three serial batches and followed by a fresh read')

  for (const [name, failure] of [
    ['HTTP error', () => reply({ error: { message: '删除结果未确认' } }, 502)],
    ['short receipt', batch => reply({ deletedAccountIds: batch.slice(1), jobs: [] })],
    ['wrong IDs', batch => reply({ deletedAccountIds: ['acct_other', ...batch.slice(1)], jobs: [] })],
    ['extra ID', batch => reply({ deletedAccountIds: [...batch, 'acct_other'], jobs: [] })],
  ]) {
    await withPage(useReauthManager, 217, async ({ ids, batches, mock, mount, deleteBatch }) => {
      mock.deleteBatch = batch => batches.length === 1 ? deleteBatch(batch) : failure(batch)
      const state = await mount()
      await state.deleteSelected()
      assert.deepEqual(batches, [ids.slice(0, 100), ids.slice(100, 200)])
      assert.deepEqual(state.selected.value, ids.slice(100))
      assert.deepEqual(state.accounts.value.map(account => account.id), ids.slice(100))
      assert.match(state.error.value, /已确认删除 100 个账号，第 2\/3 批失败.*未自动重复删除或继续提交/)
      assert.equal(state.notice.value, '')
      assert.equal(state.busy.value, false)
    })
    console.log(`PASS ${name} in batch two stops without retry and preserves 117 selections`)
  }

  for (const releaseAfterLastBatch of [false, true]) {
    await withPage(useReauthManager, 217, async ({ ids, calls, batches, mock, mount, deleteBatch, directory }) => {
      const staleRead = Promise.withResolvers()
      const expectedRemaining = releaseAfterLastBatch ? [] : ids.slice(100)
      const nextReceipt = Promise.withResolvers()
      mock.readDirectory = () => calls.filter(call => call === 'api/accounts').length === 1 ? staleRead.promise : directory()
      mock.deleteBatch = async batch => {
        if (!releaseAfterLastBatch && batches.length === 2) await nextReceipt.promise
        return deleteBatch(batch)
      }
      const state = await mount()
      const operation = state.deleteSelected()
      await until(() => state.accounts.value.length === expectedRemaining.length && batches.length >= 2)
      assert.equal(calls.filter(call => call === 'api/accounts').length, 1)
      const visibleBeforeRefresh = []
      const stop = watch(state.accounts, entries => visibleBeforeRefresh.push(entries.map(account => account.id)), { flush: 'sync' })
      try {
        staleRead.resolve(directory(ids))
        await until(() => visibleBeforeRefresh.length > 0)
        assert.deepEqual(visibleBeforeRefresh[0], expectedRemaining)
      } finally {
        stop()
        nextReceipt.resolve()
      }
      await operation
      assert.equal(calls.filter(call => call === 'api/accounts').length, 2)
      assert.deepEqual(state.accounts.value, [])
    })
    console.log(`PASS a stale in-flight directory cannot restore deletions ${releaseAfterLastBatch ? 'after the last batch' : 'between batches'}`)
  }

  for (const complete of [false, true]) {
    await withPage(useReauthManager, 217, async ({ ids, batches, mock, mount, deleteBatch, directory }) => {
      mock.deleteBatch = batch => {
        const success = deleteBatch(batch)
        return batches.length === 1 ? success : reply({ error: { message: '删除结果未确认' } }, 502)
      }
      const state = await mount()
      await until(() => state.directoryComplete.value)
      mock.readDirectory = () => directory(complete ? ids.slice(200) : ids.slice(205), complete)
      await state.deleteSelected()
      assert.deepEqual(state.selected.value, ids.slice(complete ? 200 : 100))
      assert.equal(batches.length, 2)
      assert.match(state.error.value, /已确认删除 100 个账号，第 2\/3 批失败/)
    })
    console.log(`PASS ${complete ? 'complete' : 'partial'} final directory reconciles selections after an unknown result`)
  }

  for (const size of [1, 100]) {
    await withPage(useReauthManager, size, async ({ ids, batches, mount }) => {
      const state = await mount()
      await state.deleteSelected()
      assert.deepEqual(batches, [ids])
      assert.deepEqual(state.selected.value, [])
    })
  }
  console.log('PASS 1 and 100 selected IDs each send one deletion request')

  await withPage(useReauthManager, 217, async ({ ids, batches, calls, mock, mount, deleteBatch, unmount }) => {
    const receipt = Promise.withResolvers()
    mock.deleteBatch = async batch => {
      await receipt.promise
      return deleteBatch(batch)
    }
    const state = await mount()
    const operation = state.deleteSelected()
    await until(() => batches.length === 1)
    const callsBeforeUnmount = [...calls]
    unmount()
    receipt.resolve()
    await operation
    await state.deleteSelected()
    assert.deepEqual(batches, [ids.slice(0, 100)])
    assert.deepEqual(calls, callsBeforeUnmount)
  })
  console.log('PASS unmounting with a deletion in flight prevents subsequent requests')
} finally {
  await server.close()
}
