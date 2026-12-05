import assert from 'node:assert/strict'
import test from 'node:test'
import { authorizationResult } from '../src/format.ts'
import type { AccountOutcome, Job } from '../src/types.ts'

const account = { status: 'normal', enabled: true }
const writtenBack: Job = { accountId: 'account', requestId: 'reauth', status: 'success', step: 'success', message: '已保存 RT', startedAt: 1, finishedAt: 2 }
const oldFailure = { label: '邮箱验证', message: '邮箱验证码验证：上游要求邮箱验证码，当前任务不支持人工补码续跑（HTTP 200）', failedAt: 1 }

test('当前异常优先显示，成功写回只保留一条历史结果', () => {
  const job = Object.freeze({ ...writtenBack, automatic: true })
  assert.deepEqual(authorizationResult({ ...account, status: 'error' }, job), {
    label: '当前异常', tone: 'danger', history: '上次：已写回', detail: '', time: 2, timeLabel: '上次结束：',
  })
  assert.deepEqual(authorizationResult({ status: 'error', enabled: false }, job, oldFailure), {
    label: '当前异常（已停用）', tone: 'danger', history: '上次：已写回', detail: '', time: 2, timeLabel: '上次结束：',
  })
  assert.equal(job.finishedAt, 2)
  assert.equal(job.message, '已保存 RT')
})

test('只显示最新的历史事件，旧邮箱验证记录不再叠加到新任务上', () => {
  const abnormal = { ...account, status: 'error' }
  const review = { ...writtenBack, status: 'review', step: 'review', message: '原生授权或归组未确认：登录期间账号配置或凭据变化', startedAt: 3, finishedAt: 4 }
  assert.deepEqual(authorizationResult(abnormal, review, oldFailure), {
    label: '需要核对', tone: 'danger', history: '', detail: review.message, time: 4, timeLabel: '本次结束：',
  })
  assert.deepEqual(authorizationResult(abnormal, undefined, oldFailure), {
    label: '邮箱验证', tone: 'danger', history: '', detail: oldFailure.message, time: 1, timeLabel: '上次结束：',
  })
  assert.deepEqual(authorizationResult(abnormal, review, { ...oldFailure, failedAt: 5 }), {
    label: '邮箱验证', tone: 'danger', history: '', detail: oldFailure.message, time: 5, timeLabel: '上次结束：',
  })
})

test('成功和进行中的任务保持单条结果', () => {
  const abnormal = { ...account, status: 'error' }
  assert.deepEqual(authorizationResult(account, writtenBack, oldFailure), {
    label: '已写回', tone: 'success', history: '', detail: '', time: 2, timeLabel: '本次结束：',
  })
  assert.deepEqual(authorizationResult({ status: 'disabled', enabled: false }, writtenBack, oldFailure), {
    label: '已写回（未启用）', tone: 'success', history: '', detail: '原为停用，未自动启用', time: 2, timeLabel: '本次结束：',
  })
  const persistedSuccess: AccountOutcome = { requestId: 'b:account', batchId: 'b', status: 'success', step: 'success', at: 10, message: '' }
  assert.deepEqual(authorizationResult({ status: 'disabled', enabled: false }, undefined, oldFailure, persistedSuccess), {
    label: '已写回（未启用）', tone: 'success', history: '', detail: '原为停用，未自动启用', time: 10, timeLabel: '上次结束：',
  })
  const persistedEmail: AccountOutcome = { requestId: 'b:account', batchId: 'b', status: 'failed', step: 'login_rejected', category: 'email_verification', at: 12, message: oldFailure.message }
  assert.deepEqual(authorizationResult({ status: 'disabled', enabled: false }, undefined, undefined, persistedEmail), {
    label: '邮箱验证', tone: 'danger', history: '', detail: oldFailure.message, time: 12, timeLabel: '上次结束：',
  })
  assert.deepEqual(authorizationResult(account, undefined, oldFailure, persistedEmail), {
    label: '无需重新授权', tone: '', history: '', detail: '', time: null, timeLabel: '',
  })
  assert.deepEqual(authorizationResult(abnormal, { ...writtenBack, status: 'running', step: 'login', message: '正在登录', finishedAt: null }, oldFailure), {
    label: '协议登录', tone: '', history: '', detail: '正在登录', time: 1, timeLabel: '开始于：',
  })
  assert.deepEqual(authorizationResult(abnormal, { ...writtenBack, status: 'failed', step: 'failed', message: '登录失败原因' }, oldFailure), {
    label: '登录失败', tone: 'danger', history: '', detail: '登录失败原因', time: 2, timeLabel: '本次结束：',
  })
  assert.equal(authorizationResult(account).label, '无需重新授权')
  assert.equal(authorizationResult({ ...abnormal, automaticStatus: { code: 'eligible', label: '等待自动检查', message: '等待' } }).label, '等待自动检查')
})
