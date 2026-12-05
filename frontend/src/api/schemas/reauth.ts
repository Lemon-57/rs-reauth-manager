import type { Account, AccountOutcome, AccountsState, BatchSummary, Job, JobsState, LoginFailureDetail } from '../../types'
import { isRecord } from '../request'

const nullableString = (value: unknown) => value === null || typeof value === 'string'
const nullableTime = (value: unknown) => value === null || typeof value === 'number' && Number.isFinite(value) && value >= 0
const nonNegInt = (value: unknown) => typeof value === 'number' && Number.isInteger(value) && value >= 0
const outcomeStatus = ['success', 'failed', 'review', 'interrupted', 'cancelled']
const failureCategory = ['email_verification', 'account_banned', 'other']
function account(value: unknown): value is Account {
  const usage = isRecord(value) ? value.usage : undefined
  const automaticStatus = isRecord(value) ? value.automaticStatus : undefined
  return isRecord(value) && typeof value.id === 'string' && typeof value.name === 'string'
    && (automaticStatus == null || isRecord(automaticStatus) && ['code', 'label', 'message'].every(key => typeof automaticStatus[key] === 'string'))
    && ['supplier', 'manualExpiresAt', 'manualExpiresAtDisplay'].every(key => value[key] === undefined || nullableString(value[key]))
    && (usage === undefined || isRecord(usage) && ['lastUsedAt', 'lastUsedAtDisplay', 'lastUsedAtFullDisplay'].every(key => usage[key] === undefined || nullableString(usage[key])))
    && nullableString(value.email) && nullableString(value.planType) && nullableString(value.proxy)
    && nullableString(value.accessTokenExpiresAt) && typeof value.enabled === 'boolean'
    && typeof value.notesValid === 'boolean' && typeof value.status === 'string'
    && Array.isArray(value.groups) && value.groups.every(group => isRecord(group) && typeof group.id === 'string' && typeof group.name === 'string')
}
function job(value: unknown): value is Job {
  return isRecord(value) && typeof value.requestId === 'string' && typeof value.accountId === 'string'
    && typeof value.message === 'string' && typeof value.step === 'string'
    && typeof value.status === 'string' && ['queued', 'running', 'success', 'failed', 'review', 'interrupted', 'cancelled'].includes(value.status)
    && nullableTime(value.startedAt) && nullableTime(value.finishedAt)
    && (value.workspaceChoices === undefined || Array.isArray(value.workspaceChoices) && value.workspaceChoices.length <= 30 && value.workspaceChoices.every(w => isRecord(w) && typeof w.id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(w.id)))
    && (value.forceWorkspaceId === undefined || nullableString(value.forceWorkspaceId))
    && (value.newAccount === undefined || typeof value.newAccount === 'boolean')
    && (value.implementationVersion === undefined || typeof value.implementationVersion === 'string')
    && (value.importInfo === undefined || isRecord(value.importInfo) && Number.isInteger(value.importInfo.line) && (value.importInfo.line as number) > 0 && typeof value.importInfo.email === 'string'
      && (value.importInfo.rtUpdate === undefined || typeof value.importInfo.rtUpdate === 'boolean'))
    && (value.automatic === undefined || typeof value.automatic === 'boolean')
}
export function parseAccounts(value: unknown): AccountsState {
  if (!isRecord(value) || !Array.isArray(value.accounts) || !value.accounts.every(account))
    throw new Error('插件账号列表格式无效')
  if (value.complete !== undefined && typeof value.complete !== 'boolean')
    throw new Error('插件账号列表补全状态格式无效')
  return { accounts: value.accounts, complete: value.complete !== false }
}
export function parseJobs(value: unknown): JobsState {
  if (!isRecord(value) || !Array.isArray(value.jobs) || !value.jobs.every(job))
    throw new Error('插件任务列表格式无效')
  if (value.automation !== undefined && (!isRecord(value.automation) || typeof value.automation.enabled !== 'boolean'))
    throw new Error('自动授权状态格式无效')
  if (value.loginFailures !== undefined && (!Array.isArray(value.loginFailures) || !value.loginFailures.every(id => typeof id === 'string')))
    throw new Error('登录失败标记格式无效')
  if (value.loginFailureDetails !== undefined && (!isRecord(value.loginFailureDetails) || !Object.values(value.loginFailureDetails).every(detail => isRecord(detail)
    && ['email_verification', 'account_banned', 'other'].includes(detail.category as string) && typeof detail.message === 'string'
    && typeof detail.failedAt === 'number' && nullableTime(detail.failedAt))))
    throw new Error('登录失败原因格式无效')
  if (value.batchSummary !== undefined && value.batchSummary !== null && !batchSummary(value.batchSummary))
    throw new Error('批次统计格式无效')
  if (value.latestOutcomes !== undefined && (!isRecord(value.latestOutcomes) || !Object.values(value.latestOutcomes).every(outcome)))
    throw new Error('账号授权结果格式无效')
  if (value.concurrency !== undefined && (typeof value.concurrency !== 'number' || !Number.isInteger(value.concurrency) || value.concurrency < 1 || value.concurrency > 16))
    throw new Error('并发设置格式无效')
  return {
    jobs: value.jobs,
    ...(value.loginFailures !== undefined ? { loginFailures: value.loginFailures as string[] } : {}),
    ...(value.loginFailureDetails !== undefined ? { loginFailureDetails: value.loginFailureDetails as Record<string, LoginFailureDetail> } : {}),
    ...(value.batchSummary !== undefined ? { batchSummary: value.batchSummary as BatchSummary | null } : {}),
    ...(value.latestOutcomes !== undefined ? { latestOutcomes: value.latestOutcomes as Record<string, AccountOutcome> } : {}),
    ...(isRecord(value.automation) ? { automation: { enabled: value.automation.enabled as boolean } } : {}),
    ...(typeof value.concurrency === 'number' ? { concurrency: value.concurrency } : {}),
  }
}
export function parseTick(value: unknown): { ok: true } {
  if (!isRecord(value) || value.ok !== true) throw new Error('插件任务推进结果无效')
  return { ok: true }
}
export function parseDeletion(value: unknown): JobsState & { deletedAccountIds: string[] } {
  if (!isRecord(value) || !Array.isArray(value.deletedAccountIds) || !value.deletedAccountIds.length
    || !value.deletedAccountIds.every(id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id))
    || new Set(value.deletedAccountIds).size !== value.deletedAccountIds.length)
    throw new Error('插件删除结果格式无效，请刷新账号列表核对')
  return { deletedAccountIds: value.deletedAccountIds, ...parseJobs(value) }
}
function outcome(value: unknown): value is AccountOutcome {
  return isRecord(value)
    && typeof value.requestId === 'string'
    && (value.batchId === undefined || typeof value.batchId === 'string')
    && typeof value.status === 'string' && outcomeStatus.includes(value.status)
    && typeof value.step === 'string'
    && (value.category === undefined || (typeof value.category === 'string' && failureCategory.includes(value.category)))
    && typeof value.at === 'number' && nullableTime(value.at)
    && (value.automatic === undefined || typeof value.automatic === 'boolean')
    && (value.message === undefined || typeof value.message === 'string')
}
function batchSummary(value: unknown): value is BatchSummary {
  return isRecord(value)
    && typeof value.requestId === 'string'
    && nullableTime(value.submittedAt)
    && ['total', 'queued', 'running', 'success', 'failed', 'review', 'interrupted', 'cancelled'].every(key => nonNegInt(value[key]))
    && isRecord(value.results)
    && Object.values(value.results).every(status => typeof status === 'string' && outcomeStatus.includes(status))
}
export function parseEnablement(value: unknown): JobsState & { enabledAccountIds: string[] } {
  if (!isRecord(value) || !Array.isArray(value.enabledAccountIds) || !value.enabledAccountIds.length
    || !value.enabledAccountIds.every(id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id))
    || new Set(value.enabledAccountIds).size !== value.enabledAccountIds.length)
    throw new Error('插件启用结果格式无效，请刷新账号列表核对')
  return { enabledAccountIds: value.enabledAccountIds, ...parseJobs(value) }
}
