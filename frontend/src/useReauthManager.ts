import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { api } from './api'
import { failureCategoryFromMessage, importResult, isActive, isUnfinished, needsReauth, planKey, planLabel, resultMessage, visibleImportJobs } from './format'
import type { Account, AccountOutcome, BatchSummary, Job, JobsState, LoginFailureDetail } from './types'
import { supplierOptions as makeSupplierOptions, supplierMatches } from './suppliers'
import { validateImportLine } from './importInput'

export type AccountFilter = 'error' | 'normal' | 'quota_exhausted' | 'disabled' | 'all'
export type AuthFilter = 'all' | 'queue' | 'auth_success' | 'auth_success_disabled' | 'email_verification' | 'account_banned' | 'other_unfinished' | 'batch_success' | 'batch_unfinished'

const MAX_ENABLE_BATCH = 100
const MAX_DELETE_BATCH = 100

export function useReauthManager() {
  const importLineCount = computed(() => importText.value.split(/\r?\n/).filter(line => line.trim()).length)
  const showImport = ref(false), importText = ref(''), importError = ref('')
  function openImport() { importText.value = ''; importError.value = ''; showImport.value = true }
  function closeImport() { if (!busy.value) { importText.value = ''; importError.value = ''; showImport.value = false } }
  async function submitImport() {
    if (busy.value) return
    let line: string
    try { line = validateImportLine(importText.value) } catch (e) { importError.value = (e as Error).message; return }
    const requestId = crypto.randomUUID()
    busy.value = true; importError.value = ''; error.value = ''; notice.value = ''; batchId.value = requestId; batchJobs.value = []
    // No local/session storage, clipboard reads or logging. Clear the editor before sending.
    importText.value = ''
    try {
      const state = await api.importLine(line, requestId)
      receiveState(state)
      showImport.value = false
      notice.value = '已加入导入队列，后台将按当前并发数并行处理'
      if (['batch_success', 'batch_unfinished'].includes(authFilter.value)) { accountFilter.value = 'error'; authFilter.value = 'all' }
      await api.tick()
    } catch (e) {
      importError.value = `${(e as Error).message}，未自动重新提交，请先核对账号与任务`
      error.value = importError.value
      try { receiveState(await api.jobs()) } catch { /* Read back only; never replay a submitted RT. */ }
    } finally {
      line = ''
      try { await readAccounts() } catch { error.value ||= '导入后列表读取未确认，请刷新核对' }
      busy.value = false
    }
  }
  watch(showImport, open => { if (!open) { importText.value = ''; importError.value = '' } })
  const accounts = ref<Account[]>([]), jobs = ref<Job[]>([]), selected = ref<string[]>([])
  const confirmedDeletedIds = new Set<string>()
  const accountReadState = ref<'loading' | 'partial' | 'unavailable' | 'ready'>('loading')
  const directoryComplete = computed(() => accountReadState.value === 'ready')
  const directoryCompleting = ref(false), directoryWarning = ref('')
  const jobsLoaded = ref(false)
  const batchSummary = ref<BatchSummary | null>(null)
  const latestOutcomes = ref<Record<string, AccountOutcome>>({})
  let lastAccountsRead = 0
  let fullAccountsRequest: Promise<void> | null = null
  const accountRefreshInterval = 5 * 60 * 1000
  const statusPollInterval = 15 * 1000
  const hasDocument = typeof document !== 'undefined'
  const pageHidden = () => hasDocument && document.visibilityState === 'hidden'
  function applyAccounts(result: { accounts: Account[]; complete: boolean }) {
    accounts.value = result.accounts.filter(account => !confirmedDeletedIds.has(account.id))
    accountReadState.value = result.complete ? 'ready' : 'partial'
    lastAccountsRead = Date.now()
  }
  function readFullAccounts(): Promise<void> {
    if (fullAccountsRequest) return fullAccountsRequest
    directoryCompleting.value = true
    lastAccountsRead = Date.now()
    fullAccountsRequest = api.accounts()
      .then(result => {
        if (destroyed) return
        if (!result.complete) throw new Error('未收到完整账号目录')
        applyAccounts(result)
        directoryWarning.value = ''
      })
      .catch((e) => {
        if (!destroyed) {
          if (accountReadState.value === 'loading') accountReadState.value = 'unavailable'
          directoryWarning.value = `完整账号目录读取失败，请刷新重试：${(e as Error).message}`
        }
        throw e
      })
      .finally(() => {
        directoryCompleting.value = false
        fullAccountsRequest = null
      })
    return fullAccountsRequest
  }
  async function readAccounts() {
    if (fullAccountsRequest) {
      try { await fullAccountsRequest } catch { /* Read again after the account change. */ }
    }
    if (!destroyed) await readFullAccounts()
  }
  const loginFailureIds = ref<string[]>([])
  const loginFailureDetails = ref<Record<string, LoginFailureDetail>>({})
  const latestByAccount = computed(() => {
    const map = new Map<string, Job>()
    for (const job of jobs.value) {
      if (job.accountId) map.set(job.accountId, job)
    }
    return map
  })
  const latestFinishedJobByAccount = computed(() => {
    const map = new Map<string, Job>()
    for (const job of jobs.value) {
      if (!job.accountId || isActive(job)) continue
      if (job.status === 'cancelled' && job.startedAt == null && map.has(job.accountId)) continue
      const previous = map.get(job.accountId)
      const currentAt = job.finishedAt ?? job.startedAt ?? 0
      const previousAt = previous ? (previous.finishedAt ?? previous.startedAt ?? 0) : -1
      if (!previous || currentAt >= previousAt) map.set(job.accountId, job)
    }
    return map
  })
  const latestJobOf = (account: Account) => latestByAccount.value.get(account.id)
  const outcomeOf = (account: Account): AccountOutcome | undefined => {
    const persisted = latestOutcomes.value[account.id]
    const endedJob = latestFinishedJobByAccount.value.get(account.id)
    const endedAt = endedJob ? (endedJob.finishedAt ?? endedJob.startedAt ?? 0) : -1
    if (endedJob && (!persisted || endedAt > persisted.at || (endedAt === persisted.at && endedJob.requestId !== persisted.requestId))) {
      return {
        requestId: endedJob.requestId,
        batchId: endedJob.requestId.includes(':') ? endedJob.requestId.split(':', 1)[0] : endedJob.requestId,
        status: endedJob.status as AccountOutcome['status'],
        step: endedJob.step,
        category: endedJob.status === 'failed' ? failureCategoryFromMessage(endedJob.message) : undefined,
        at: endedAt,
        automatic: endedJob.automatic,
        message: endedJob.status === 'success' ? '' : endedJob.message,
      }
    }
    return persisted
  }
  const failureOf = (account: Account) => loginFailureDetails.value[account.id]
  const effectiveFailureCategory = (account: Account): 'email_verification' | 'account_banned' | 'other' | null => {
    if (account.status === 'normal') return null
    const outcome = outcomeOf(account)
    if (outcome) {
      if (outcome.status === 'success') return null
      if (outcome.status === 'failed') return outcome.category || failureCategoryFromMessage(outcome.message)
      if (outcome.status === 'review' || outcome.status === 'interrupted') return 'other'
    }
    const legacy = failureOf(account)
    if (legacy && loginFailureIds.value.includes(account.id)) return legacy.category
    return null
  }
  const loginFailed = (account: Account) => effectiveFailureCategory(account) !== null
  const failureLabel = (account: Account) => {
    const category = effectiveFailureCategory(account) ?? failureOf(account)?.category
    return category === 'email_verification' ? '邮箱验证' : category === 'account_banned' ? '账号封禁' : '登录失败'
  }
  const failureMessage = (account: Account) => {
    const outcome = outcomeOf(account)
    if (outcome && outcome.status !== 'success' && outcome.message) return resultMessage({ message: outcome.message })
    return resultMessage({ message: failureOf(account)?.message || '历史登录失败记录未保存具体原因' })
  }
  const isAuthSuccess = (account: Account) => outcomeOf(account)?.status === 'success'
  const isAuthSuccessDisabled = (account: Account) => !account.enabled && account.status !== 'error' && isAuthSuccess(account)
  const lastUpdated = ref<number | null>(null), readWarning = ref(''), tickWarning = ref('')
  const refreshWarning = computed(() => directoryWarning.value || readWarning.value || tickWarning.value)
  const loading = ref(false), busy = ref(false), error = ref(''), search = ref(''), plan = ref('all'), supplier = ref('')
  const accountFilter = ref<AccountFilter>('error')
  const authFilter = ref<AuthFilter>('all')
  const page = ref(1), pageSize = ref(20)
  const deleting = ref(false), enabling = ref(false), showEnableConfirm = ref(false)
  const notice = ref(''), automationEnabled = ref(false), automationBusy = ref(false), automationLoaded = ref(false)
  const concurrency = ref(6), concurrencyBusy = ref(false)
  let automationChange = 0
  let concurrencyChange = 0
  let jobsRevision = 0
  let jobsRequest: Promise<boolean> | null = null
  const concurrencyPresets = [1, 2, 4, 6, 8, 10, 12, 16]
  const concurrencyOptions = computed(() => {
    const values = concurrencyPresets.includes(concurrency.value)
      ? concurrencyPresets
      : [...concurrencyPresets, concurrency.value].sort((a, b) => a - b)
    return values.map(value => ({ value: String(value), label: `${value} 并发` }))
  })
  async function setConcurrency(nextValue: number) {
    if (concurrencyBusy.value || !Number.isInteger(nextValue) || nextValue < 1 || nextValue > 16 || nextValue === concurrency.value) return
    concurrencyChange++
    concurrencyBusy.value = true; error.value = ''
    try {
      const state = await api.setConcurrency(nextValue)
      if (state.concurrency !== nextValue) throw new Error('并发数设置未确认，请刷新核对')
      concurrency.value = state.concurrency
      receiveState(state)
      notice.value = `重新授权并发数已调整为 ${nextValue}（已有账号多并发执行，各账号独立固定代理；新增导入保持串行）`
    } catch (e) {
      error.value = (e as Error).message
      try {
        const state = await api.jobs()
        if (state.concurrency !== undefined) concurrency.value = state.concurrency
        receiveState(state)
      } catch { /* Preserve original error */ }
    } finally {
      concurrencyBusy.value = false
    }
  }
  const concurrencySelection = computed({
    get: () => String(concurrency.value),
    set: (value: string) => {
      const parsed = Number(value)
      if (Number.isInteger(parsed)) void setConcurrency(parsed)
    },
  })
  async function setAutomation(enabled: boolean) {
    if (automationBusy.value || !automationLoaded.value) return
    automationChange++
    automationBusy.value = true; error.value = ''
    try {
      const state = await api.automation(enabled)
      if (!state.automation || state.automation.enabled !== enabled) throw new Error('自动授权设置未确认，请刷新核对')
      automationEnabled.value = state.automation.enabled
      automationLoaded.value = true
      receiveState(state)
    } catch (e) {
      error.value = (e as Error).message
      try {
        const state = await api.jobs()
        if (!state.automation) throw new Error('自动授权设置未确认，请刷新核对')
        automationEnabled.value = state.automation.enabled; automationLoaded.value = true
        receiveState(state)
        if (state.automation.enabled === enabled) error.value = ''
        else error.value ||= '自动授权设置未确认，请刷新核对'
      } catch (e) { error.value ||= (e as Error).message }
    } finally {
      automationBusy.value = false
    }
  }
  const batchId = ref<string | null>(null), batchJobs = ref<Job[]>([])
  let timer: ReturnType<typeof setTimeout> | undefined, destroyed = false, polling = false, ticking = false
  const recentImports = computed(() => visibleImportJobs(jobs.value))
  const importsByResult = computed(() => ({
    all: recentImports.value,
    success: recentImports.value.filter(job => job.status === 'success'),
    failed: recentImports.value.filter(isUnfinished),
  }))
  const importViews = computed(() => new Map(recentImports.value.map(job => [job.requestId, importResult(job, accounts.value, latestByAccount.value.get(job.accountId), accountReadState.value)])))
  const importView = (job: Job) => importViews.value.get(job.requestId) || importResult(job, accounts.value, latestByAccount.value.get(job.accountId), accountReadState.value)
  const importsActive = computed(() => recentImports.value.some(isActive))
  const batchByAccount = computed(() => new Map(batchJobs.value.map(j => [j.accountId, j])))
  const jobOf = (a: Account) => {
    const job = latestByAccount.value.get(a.id)
    if (a.status === 'normal' && !isActive(job) && isUnfinished(job)) return undefined
    return job && (isActive(job) || isUnfinished(job) || job.automatic) ? job : undefined
  }
  const resultOf = (a: Account) => {
    const latest = latestByAccount.value.get(a.id)
    if (isActive(latest)) return latest
    const batchJob = batchByAccount.value.get(a.id)
    if (batchJob) return batchJob
    return jobOf(a)
  }
  const ready = (a: Account) => a.notesValid && !!a.proxy && !isActive(jobOf(a))
  const enableable = (a: Account) => !a.enabled && a.status !== 'error' && !!a.proxy && !isActive(latestJobOf(a))
  const showForce = ref(false), forceTarget = ref<Account>(), forceSource = ref<Job>(), forceWorkspace = ref(''), forceConfirmed = ref(false)
  const canForce = (a: Account) => { const j = jobOf(a); return ready(a) && j?.status === 'failed' && !!j.workspaceChoices?.length && (j.step === 'workspace' || j.message === '无法匹配原账号工作区，已停止写回') }
  function openForce(a: Account) { forceTarget.value = a; forceSource.value = jobOf(a); forceWorkspace.value = ''; forceConfirmed.value = false; showForce.value = true }
  const canFreeFallback = (a: Account) => { const j = jobOf(a); return ready(a) && j?.status === 'failed' && j.step === 'workspace' && !j.workspaceChoices?.length }
  async function submitFreeFallback(a: Account) {
    if (busy.value || !canFreeFallback(a)) return
    const source = jobOf(a)
    if (!source) return
    const requestId = crypto.randomUUID()
    busy.value = true; error.value = ''; batchId.value = requestId; batchJobs.value = []
    if (['batch_success', 'batch_unfinished'].includes(authFilter.value)) { accountFilter.value = 'error'; authFilter.value = 'all' }
    try {
      receiveState(await api.freeFallback(source.requestId, requestId))
      await api.tick()
      if (receiveState(await api.jobs())) await readAccounts()
    } catch (e) { error.value = (e as Error).message; try { receiveState(await api.jobs()) } catch { /* Preserve request error */ } }
    finally { busy.value = false }
  }
  async function submitForce() {
    const source = forceSource.value
    if (!source || !forceWorkspace.value || !forceConfirmed.value || busy.value) return
    const requestId = crypto.randomUUID()
    busy.value = true; error.value = ''
    try {
      const result = await api.forceSubmit(source.requestId, forceWorkspace.value, requestId)
      batchId.value = requestId; batchJobs.value = []; receiveState(result); showForce.value = false
      if (['batch_success', 'batch_unfinished'].includes(authFilter.value)) { accountFilter.value = 'error'; authFilter.value = 'all' }
      await api.tick()
    } catch (e) { error.value = (e as Error).message; try { receiveState(await api.jobs()) } catch { /* Preserve request error */ } }
    finally { busy.value = false }
  }
  const active = computed(() => jobs.value.filter(isActive).length)
  const success = computed(() => batchSummary.value ? batchSummary.value.success : batchJobs.value.filter(j => j.status === 'success').length)
  const failed = computed(() => batchSummary.value
    ? batchSummary.value.failed + batchSummary.value.review + batchSummary.value.interrupted
    : batchJobs.value.filter(isUnfinished).length)
  const eligibleCount = computed(() => accounts.value.filter(needsReauth).length)
  const readyToEnableCount = computed(() => accounts.value.filter(isAuthSuccessDisabled).length)
  const rsErrorDisplay = computed(() => {
    if (accountReadState.value === 'unavailable') return '—'
    return accountReadState.value === 'loading' ? '…' : String(eligibleCount.value)
  })
  const activeDisplay = computed(() => !jobsLoaded.value ? '…' : String(active.value))
  const successDisplay = computed(() => !jobsLoaded.value ? '…' : String(success.value))
  const failedDisplay = computed(() => !jobsLoaded.value ? '…' : String(failed.value))
  const readyToEnableDisplay = computed(() => {
    if (directoryComplete.value && jobsLoaded.value) return String(readyToEnableCount.value)
    return directoryWarning.value ? '—' : '…'
  })
  const batchProgressText = computed(() => {
    const summary = batchSummary.value
    if (!summary || summary.total <= 0) return ''
    const unfinished = summary.failed + summary.review + summary.interrupted
    const finished = summary.success + unfinished + summary.cancelled
    const cancelledPart = summary.cancelled ? ` · 已取消 ${summary.cancelled}` : ''
    if (summary.queued + summary.running > 0)
      return `当前批次进度：已结束 ${finished} / ${summary.total}（成功 ${summary.success} · 未完成 ${unfinished}${cancelledPart} · 执行中 ${summary.running} · 排队 ${summary.queued}）`
    return `最近批次汇总：总计 ${summary.total}（成功 ${summary.success} · 未完成 ${unfinished}${cancelledPart} · 刷新页面保留）`
  })
  const planOptions = computed(() => [{ value: 'all', label: '全部订阅' }, ...Array.from(new Set(accounts.value.map(a => planKey(a.planType)))).sort().map(value => ({ value, label: planLabel(value) }))])
  const accountStatusOptions = [
    { value: 'error', label: 'RS 异常' },
    { value: 'normal', label: '已启用正常' },
    { value: 'quota_exhausted', label: '已启用额度耗尽' },
    { value: 'disabled', label: '已停用' },
    { value: 'all', label: '全部账号状态' },
  ]
  const authStatusOptions = [
    { value: 'all', label: '全部授权状态' },
    { value: 'queue', label: '授权队列' },
    { value: 'auth_success_disabled', label: '授权成功·未启用' },
    { value: 'auth_success', label: '授权成功' },
    { value: 'email_verification', label: '邮箱验证' },
    { value: 'account_banned', label: '账号封禁' },
    { value: 'other_unfinished', label: '其他失败/待核对' },
  ]
  const accountSelection = computed({
    get: () => accountFilter.value,
    set: (value: string) => {
      if (accountStatusOptions.some(option => option.value === value))
        accountFilter.value = value as AccountFilter
    },
  })
  const authSelection = computed({
    get: () => authStatusOptions.some(option => option.value === authFilter.value) ? authFilter.value : '',
    set: (value: string) => {
      if (authStatusOptions.some(option => option.value === value)) {
        if (value !== 'all' && accountFilter.value === 'error') accountFilter.value = 'all'
        authFilter.value = value as AuthFilter
      }
    },
  })
  const authPlaceholder = computed(() => authFilter.value === 'batch_success' ? '最近批次成功' : authFilter.value === 'batch_unfinished' ? '最近批次未完成' : '插件授权状态')
  const requiresFullDirectory = computed(() => accountFilter.value !== 'error' || authFilter.value !== 'all')
  const directoryActionsReady = computed(() => directoryComplete.value || (accountReadState.value === 'partial' && !requiresFullDirectory.value))
  const directoryPartialWarning = computed(() => {
    if (directoryCompleting.value && !directoryComplete.value && requiresFullDirectory.value)
      return '正在补全完整账号列表，当前仅显示已加载部分…'
    return ''
  })
  const supplierOptions = computed(() => makeSupplierOptions(accounts.value))
  const matchesAccountFilter = (a: Account) => {
    if (accountFilter.value === 'all') return true
    if (accountFilter.value === 'error') return needsReauth(a)
    if (accountFilter.value === 'disabled') return !a.enabled
    return a.enabled && a.status === accountFilter.value
  }
  const matchesBatchResult = (a: Account, mode: 'success' | 'unfinished') => {
    const summary = batchSummary.value
    if (summary) {
      const status = summary.results[a.id]
      if (mode === 'success') return status === 'success'
      return status === 'failed' || status === 'review' || status === 'interrupted'
    }
    const batchJob = batchByAccount.value.get(a.id)
    return mode === 'success' ? batchJob?.status === 'success' : isUnfinished(batchJob)
  }
  const matchesAuthFilter = (a: Account) => {
    if (authFilter.value === 'all') return true
    if (authFilter.value === 'queue') return isActive(latestJobOf(a))
    if (authFilter.value === 'auth_success') return isAuthSuccess(a)
    if (authFilter.value === 'auth_success_disabled') return isAuthSuccessDisabled(a)
    if (authFilter.value === 'batch_success') return matchesBatchResult(a, 'success')
    if (authFilter.value === 'batch_unfinished') return matchesBatchResult(a, 'unfinished')
    const category = effectiveFailureCategory(a)
    if (authFilter.value === 'email_verification') return category === 'email_verification'
    if (authFilter.value === 'account_banned') return category === 'account_banned'
    if (authFilter.value === 'other_unfinished') return category === 'other'
    return false
  }
  const filtered = computed(() => accounts.value.filter(a => {
    if (!supplierMatches(a, supplier.value)) return false
    if (plan.value !== 'all' && planKey(a.planType) !== plan.value) return false
    if (search.value && !`${a.id} ${a.name} ${a.email || ''} ${a.proxy || ''} ${a.groups.map(group => group.name).join(' ')}`.toLowerCase().includes(search.value.trim().toLowerCase())) return false
    return matchesAccountFilter(a) && matchesAuthFilter(a)
  }))
  const visible = computed(() => filtered.value.slice((page.value - 1) * pageSize.value, page.value * pageSize.value))
  const accountEmptyText = computed(() => {
    if (loading.value) return '正在读取账号'
    if (!directoryComplete.value && directoryCompleting.value) return '正在补全账号列表'
    if (!directoryActionsReady.value) return '账号目录读取失败，请刷新重试'
    return '没有匹配的 OAuth 账号'
  })
  const pageCandidates = computed(() => visible.value)
  const selectedIds = computed(() => new Set(selected.value))
  const pageSelected = computed(() => !!pageCandidates.value.length && pageCandidates.value.every(a => selectedIds.value.has(a.id)))
  const pageIndeterminate = computed(() => !pageSelected.value && pageCandidates.value.some(a => selectedIds.value.has(a.id)))
  const allSelected = computed(() => !!filtered.value.length && filtered.value.every(a => selectedIds.value.has(a.id)))
  const allIndeterminate = computed(() => !allSelected.value && filtered.value.some(a => selectedIds.value.has(a.id)))
  const chosen = computed(() => accounts.value.filter(a => selectedIds.value.has(a.id)))
  const reauthChosen = computed(() => chosen.value.filter(ready))
  const enableChosen = computed(() => chosen.value.filter(enableable))
  const enableTargets = computed(() => enableChosen.value.slice(0, MAX_ENABLE_BATCH))
  watch([search, plan, supplier, accountFilter, authFilter, pageSize], () => page.value = 1)
  watch(() => filtered.value.length, n => { page.value = Math.min(page.value, Math.max(1, Math.ceil(n / pageSize.value))) })
  function updateSelection(ids: string[], checked: boolean) {
    if (busy.value || !directoryActionsReady.value) return
    const next = new Set(selectedIds.value)
    for (const id of ids) {
      if (checked) next.add(id)
      else next.delete(id)
    }
    selected.value = [...next]
  }
  function selectOne(id: string, checked: boolean) { updateSelection([id], checked) }
  function selectPage(checked: boolean) { updateSelection(pageCandidates.value.map(account => account.id), checked) }
  function selectAll(checked: boolean) { updateSelection(filtered.value.map(account => account.id), checked) }
  function receiveJobs(next: Job[]) {
    const activeIds = new Set(jobs.value.filter(isActive).map(job => job.requestId))
    const changed = next.some(job => !isActive(job) && activeIds.has(job.requestId))
    jobs.value = next
    jobsLoaded.value = true
    lastUpdated.value = Date.now()
    if (batchId.value) {
      // Keep this page's outcomes even if another submission trims server history.
      const records = new Map(batchJobs.value.map(j => [j.requestId, j]))
      for (const job of next) if (job.requestId.startsWith(`${batchId.value}:`)) records.set(job.requestId, job)
      batchJobs.value = [...records.values()]
    }
    return changed
  }
  function receiveState(state: JobsState, updateConcurrency = true) {
    jobsRevision++
    if (state.loginFailures !== undefined) loginFailureIds.value = state.loginFailures
    if (state.loginFailureDetails !== undefined) loginFailureDetails.value = state.loginFailureDetails
    if (state.batchSummary !== undefined) batchSummary.value = state.batchSummary
    if (state.latestOutcomes !== undefined) latestOutcomes.value = state.latestOutcomes
    if (updateConcurrency && state.concurrency !== undefined && !concurrencyBusy.value) concurrency.value = state.concurrency
    return receiveJobs(state.jobs)
  }
  function readJobStatus(): Promise<boolean> {
    if (jobsRequest) return jobsRequest
    const revision = jobsRevision
    const settingChange = automationChange
    const currentConcurrencyChange = concurrencyChange
    jobsRequest = api.jobs().then(state => {
      if (destroyed || busy.value || revision !== jobsRevision) return false
      if (state.automation && !automationBusy.value && settingChange === automationChange) {
        automationEnabled.value = state.automation.enabled
        automationLoaded.value = true
      }
      readWarning.value = ''
      return receiveState(state, currentConcurrencyChange === concurrencyChange)
    }).catch(e => {
      if (!destroyed && revision === jobsRevision) readWarning.value = `授权状态读取失败，正在重试：${(e as Error).message}`
      return false
    }).finally(() => { jobsRequest = null })
    return jobsRequest
  }
  function showResults(value: 'error' | 'queue' | 'batch_success' | 'batch_unfinished' | 'auth_success_disabled' | 'success' | 'failed') {
    search.value = ''; plan.value = 'all'; supplier.value = ''; page.value = 1
    if (value === 'error') {
      accountFilter.value = 'error'
      authFilter.value = 'all'
      return
    }
    accountFilter.value = 'all'
    authFilter.value = value === 'success' ? 'batch_success' : value === 'failed' ? 'batch_unfinished' : value
  }
  async function loadInitial() {
    loading.value = true
    void readJobStatus().finally(() => schedulePoll())
    try {
      const result = await api.accountErrors()
      if (!destroyed && !directoryComplete.value) applyAccounts(result)
    } catch {
      // The full read can still populate the list if the error-only read fails.
    } finally {
      loading.value = false
    }
    if (!destroyed) void readFullAccounts().catch(() => { /* Directory warning is set by the reader. */ })
  }
  async function load() {
    if (destroyed || busy.value || loading.value || directoryCompleting.value) return
    loading.value = true
    error.value = ''
    const status = readJobStatus()
    try { await readFullAccounts() } catch { /* Directory warning is set by the reader. */ }
    finally { loading.value = false }
    await status
  }
  async function deleteSelected() {
    if (destroyed || busy.value || !directoryActionsReady.value || !chosen.value.length) return
    const ids = [...new Set(chosen.value.map(account => account.id))]
    const batchCount = Math.ceil(ids.length / MAX_DELETE_BATCH)
    let confirmedCount = 0
    busy.value = true; deleting.value = true; error.value = ''; notice.value = ''
    try {
      while (confirmedCount < ids.length && !destroyed) {
        const batch = ids.slice(confirmedCount, confirmedCount + MAX_DELETE_BATCH)
        const batchIds = new Set(batch)
        const result = await api.deleteAccounts(batch)
        if (result.deletedAccountIds.length !== batch.length || result.deletedAccountIds.some(id => !batchIds.has(id)))
          throw new Error('删除结果与本批账号不一致')
        for (const id of batch) confirmedDeletedIds.add(id)
        accounts.value = accounts.value.filter(account => !batchIds.has(account.id))
        selected.value = selected.value.filter(id => !batchIds.has(id))
        batchJobs.value = batchJobs.value.filter(job => !batchIds.has(job.accountId))
        receiveState(result)
        if (forceTarget.value && batchIds.has(forceTarget.value.id)) showForce.value = false
        confirmedCount += batch.length
      }
      if (!destroyed) notice.value = `已从 RS 网关删除 ${confirmedCount} 个账号`
    } catch (e) {
      const failedBatch = Math.floor(confirmedCount / MAX_DELETE_BATCH) + 1
      error.value = `已确认删除 ${confirmedCount} 个账号，第 ${failedBatch}/${batchCount} 批失败：${(e as Error).message}，请核对当前列表，未自动重复删除或继续提交`
    } finally {
      try {
        if (!destroyed) {
          await readAccounts()
          const currentIds = directoryComplete.value ? new Set(accounts.value.map(account => account.id)) : null
          if (currentIds) selected.value = selected.value.filter(id => currentIds.has(id))
          if (!destroyed) {
            receiveState(await api.jobs())
            if (currentIds) batchJobs.value = batchJobs.value.filter(job => currentIds.has(job.accountId))
          }
        }
      } catch {
        error.value ||= '删除请求已结束，但最新列表读取失败，请手动刷新核对'
      }
      busy.value = false; deleting.value = false
    }
  }
  function openEnableConfirm() {
    if (busy.value || !directoryActionsReady.value || !enableTargets.value.length) return
    error.value = ''
    showEnableConfirm.value = true
  }
  function closeEnableConfirm() {
    if (!busy.value) showEnableConfirm.value = false
  }
  async function confirmEnableSelected() {
    if (busy.value || !directoryActionsReady.value || !enableTargets.value.length) return
    const ids = enableTargets.value.map(a => a.id)
    const remaining = Math.max(0, enableChosen.value.length - ids.length)
    busy.value = true; enabling.value = true; error.value = ''; notice.value = ''
    try {
      const result = await api.enableAccounts(ids)
      if (result.enabledAccountIds.length !== ids.length || result.enabledAccountIds.some(id => !ids.includes(id)))
        throw new Error('启用结果与所选账号不一致，请刷新核对')
      showEnableConfirm.value = false
      selected.value = selected.value.filter(id => !ids.includes(id))
      receiveState(result)
      notice.value = remaining
        ? `已启用 ${ids.length} 个账号参与调度，其余 ${remaining} 个已停用账号仍保持勾选，可继续分批启用`
        : `已启用 ${ids.length} 个账号参与调度`
    } catch (e) {
      error.value = `${(e as Error).message}，请核对当前列表，未自动重复启用`
    } finally {
      try {
        await readAccounts()
        receiveState(await api.jobs())
      } catch {
        error.value ||= '启用请求已结束，但最新列表读取失败，请手动刷新核对'
      }
      busy.value = false; enabling.value = false
    }
  }
  async function submit(rows: Account[]) {
    if (busy.value || !directoryActionsReady.value) return
    const requested = new Set(rows.map(a => a.id))
    const accountIds = accounts.value.filter(a => requested.has(a.id) && ready(a)).map(a => a.id)
    if (!accountIds.length) return
    const requestId = crypto.randomUUID()
    busy.value = true; error.value = ''; batchId.value = requestId; batchJobs.value = []
    if (['batch_success', 'batch_unfinished'].includes(authFilter.value)) { accountFilter.value = 'error'; authFilter.value = 'all' }
    try {
      receiveState(await api.submit(accountIds, requestId))
      selected.value = selected.value.filter(id => !accountIds.includes(id))
      await api.tick()
      if (receiveState(await api.jobs())) await readAccounts()
    } catch (e) {
      error.value = (e as Error).message
      // A failed response does not prove the submission was rejected; read, never replay it.
      try { receiveState(await api.jobs()) } catch { /* Preserve the original submission error. */ }
    } finally { busy.value = false }
  }
  async function cancel(job?: Job) { busy.value = true; error.value = ''; try { receiveState(await api.cancel(job?.requestId || null)); const state = await api.jobs(); if (state.automation) automationEnabled.value = state.automation.enabled; receiveState(state) } catch (e) { error.value = (e as Error).message } finally { busy.value = false } }
  function schedulePoll(delay = statusPollInterval) {
    clearTimeout(timer)
    timer = undefined
    if (destroyed || pageHidden()){
      return
    }
    timer = setTimeout(poll, delay)
  }
  async function poll() {
    if (destroyed || polling || pageHidden()) return
    polling = true
    try {
      if (!busy.value && !automationBusy.value) {
        // Progress is a separate request: a conflict or a slow tick must never block reads.
        if (active.value && !ticking) {
          ticking = true
          void api.tick().then(() => { tickWarning.value = '' })
            .catch(e => { if (!destroyed) tickWarning.value = (e as Error).message })
            .finally(() => { ticking = false })
        }
        const ended = await readJobStatus()
        if (destroyed || busy.value) return
        const accountsDue = !loading.value && Date.now() - lastAccountsRead >= accountRefreshInterval
        if (ended) {
          void readAccounts().catch(() => { /* Directory warning is set by the reader. */ })
        } else if (accountsDue) {
          void readFullAccounts().catch(() => { /* Directory warning is set by the reader. */ })
        }
      }
    } finally { polling = false; schedulePoll() }
  }
  function onVisibilityChange() {
    if (destroyed) return
    if (pageHidden()) {
      clearTimeout(timer)
      timer = undefined
      return
    }
    clearTimeout(timer)
    timer = undefined
    void poll()
  }
  onMounted(() => {
    if (hasDocument) document.addEventListener('visibilitychange', onVisibilityChange)
    void loadInitial()
  })
  onUnmounted(() => {
    importText.value = ''
    destroyed = true
    clearTimeout(timer)
    if (hasDocument) document.removeEventListener('visibilitychange', onVisibilityChange)
  })
  return { lastUpdated, refreshWarning, directoryPartialWarning, directoryActionsReady, batchProgressText, batchSummary, latestOutcomes, jobsLoaded, directoryComplete, importLineCount, importsByResult, importView, importsActive, showImport, importText, importError, openImport, closeImport, submitImport, automationEnabled, automationBusy, automationLoaded, setAutomation, concurrency, concurrencyBusy, concurrencyOptions, concurrencySelection, setConcurrency, accounts, jobs, selected, selectedIds, loading, busy, deleting, enabling, showEnableConfirm, notice, error, search, plan, accountFilter, authFilter, accountStatusOptions, authStatusOptions, accountSelection, authSelection, authPlaceholder, page, pageSize, jobOf, resultOf, outcomeOf, ready, enableable, active, success, failed, eligibleCount, readyToEnableCount, rsErrorDisplay, activeDisplay, successDisplay, failedDisplay, readyToEnableDisplay, planOptions, supplier, supplierOptions, loginFailed, failureOf, failureLabel, failureMessage, filtered, visible, accountEmptyText, directoryCompleting, pageCandidates, pageSelected, pageIndeterminate, allSelected, allIndeterminate, chosen, reauthChosen, enableChosen, enableTargets, selectOne, selectPage, selectAll, showResults, load, submit, cancel, deleteSelected, openEnableConfirm, closeEnableConfirm, confirmEnableSelected, showForce, forceTarget, forceSource, forceWorkspace, forceConfirmed, canForce, openForce, submitForce, canFreeFallback, submitFreeFallback }
}
