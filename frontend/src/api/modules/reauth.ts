import { request } from '../request'
import { parseAccounts, parseDeletion, parseEnablement, parseJobs, parseTick } from '../schemas/reauth'

export const api = {
  importLine: (line: string, requestId: string, groupIds: string[] = []) => request('POST', 'api/import-line', { line, requestId, groupIds }).then(parseJobs),
  accounts: () => request('GET', 'api/accounts').then(parseAccounts),
  accountErrors: () => request('GET', 'api/accounts-errors').then(parseAccounts),
  jobs: () => request('GET', 'api/jobs').then(parseJobs),
  deleteAccounts: (accountIds: string[]) => request('POST', 'api/delete', { accountIds }).then(parseDeletion),
  enableAccounts: (accountIds: string[]) => request('POST', 'api/enable', { accountIds, confirmation: 'enable_verified_accounts' }).then(parseEnablement),
  submit: (accountIds: string[], requestId: string) => request('POST', 'api/submit', { accountIds, requestId }).then(parseJobs),
  cancel: (requestId: string | null = null) => request('POST', 'api/cancel', { requestId }).then(parseJobs),
  automation: (enabled: boolean) => request('POST', 'api/automation', { enabled }).then(parseJobs),
  setConcurrency: (concurrency: number) => request('POST', 'api/concurrency', { concurrency }).then(parseJobs),
  tick: () => request('POST', 'api/tick', {}).then(parseTick),
  forceSubmit: (sourceRequestId: string, workspaceId: string, requestId: string) => request('POST', 'api/force-submit', { sourceRequestId, workspaceId, requestId, confirmation: 'replace_workspace_and_disable' }).then(parseJobs),
  freeFallback: (sourceRequestId: string, requestId: string) => request('POST', 'api/free-fallback', { sourceRequestId, requestId, confirmation: 'fallback_free_and_disable' }).then(parseJobs),
}
