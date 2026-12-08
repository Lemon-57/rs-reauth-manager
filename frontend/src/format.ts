import type { Account, AccountOutcome, Job } from './types'

export function resultMessage(job?: Pick<Job, 'message'>): string {
  const message = job?.message || ''
  if (message.includes('工作区授权身份校验失败，未更改账号或提交凭据')) return message.replaceAll('工作区授权身份校验失败，未更改账号或提交凭据', '历史授权核验未通过，请结合账号当前状态核对已保存结果')
  if (message === '2FA 验证未通过，请检查原账号备注') return '历史记录：2FA 流程未完成，未记录具体原因，不能据此判断密钥错误'
  if (message === '协议登录未完成，请检查账号或代理后重试') return '历史记录：协议登录未完成，未记录具体失败阶段'
  return message
}

export function importResult(job: Job, accounts: Account[], latest?: Job, readState: 'loading' | 'partial' | 'unavailable' | 'ready' = 'ready') {
  const account = accounts.find(a => !!job.accountId && a.id === job.accountId
    && !!a.email && a.email.toLowerCase() === job.importInfo?.email.toLowerCase())
  const matches = accounts.filter(a => !!a.email && a.email.toLowerCase() === job.importInfo?.email.toLowerCase())
  const existing = matches.length === 1 ? matches[0] : undefined
  const update = job.importInfo?.rtUpdate === true
  const saved = !!account && (!update || job.status === 'success')
  const waiting = job.status === 'queued' && job.step === 'queued'
  const failed = job.status === 'failed'
  const label = update ? ({ queued: '等待更新 RT', running: '正在更新 RT', success: 'RT 已更新', failed: 'RT 更新失败', cancelled: 'RT 更新已取消' } as Record<string, string>)[job.status] || 'RT 更新待核对'
    : saved ? (waiting ? '已入库，等待授权' : isActive(job) ? '已入库，授权处理中' : failed ? '已入库，授权失败' : '已入库')
    : failed ? (job.accountId ? '导入授权失败' : '导入失败')
    : job.status === 'cancelled' ? '导入已取消'
    : existing ? '同邮箱账号已存在，原导入待核对'
    : waiting ? '已排队，等待导入'
    : readState === 'loading' ? '正在读取账号状态' : readState === 'partial' ? '正在补全账号状态' : readState === 'unavailable' ? '账号状态读取失败'
    : isActive(job) ? '导入处理中' : job.status === 'success' ? '历史导入已完成' : '导入结果待核对'
  const tone = account ? account.status === 'error' ? 'danger' : account.enabled && account.status === 'normal' ? 'success' : ''
    : isUnfinished(job) ? 'danger' : ''
  const current = account ? `账号状态：${planLabel(account.planType || 'unknown')} · ${statusText(account)} · ${account.groups.map(g => g.name).join(' / ') || '未分组'}`
    : update ? (existing ? `原账号：${planLabel(existing.planType || 'unknown')} · ${statusText(existing)}` : '原账号状态尚未确认')
    : existing ? `同邮箱账号：${planLabel(existing.planType || 'unknown')} · ${statusText(existing)}；原导入记录尚未确认关联，不要重复导入`
    : waiting ? '后台将按顺序处理，本行尚未开始'
    : readState === 'loading' ? '账号列表尚未读取完成，暂不能判断入库结果'
    : readState === 'partial' ? '账号列表正在补全，暂不能判断入库结果'
    : readState === 'unavailable' ? '账号列表读取失败，暂不能核对入库结果，请刷新核对'
    : isActive(job) ? '后台正在处理，账号状态尚未读回' : '当前完整列表未找到对应账号，请核对原始结果，不要重复导入'
  const original = `${displayTime(job.finishedAt || job.startedAt)}${job.implementationVersion ? ` · ${job.implementationVersion}` : ''} · ${progress(job)}：${resultMessage(job) || '未记录具体结果'}`
  const followup = latest && latest.requestId !== job.requestId
    ? `${displayTime(latest.finishedAt || latest.startedAt)} · ${progress(latest)}：${resultMessage(latest) || '未记录具体结果'}` : ''
  const note = isActive(job) ? '' : latest?.status === 'success' && latest.requestId !== job.requestId
    ? '后续授权任务已完成，原始记录保留' : saved && isUnfinished(job) ? '原导入任务的后续核验未完成，原始记录保留' : ''
  const issue = isUnfinished(job) ? resultMessage(job) : ''
  return { saved, label, tone, current, original, followup, note, issue }
}

export function visibleImportJobs(jobs: Job[]): Job[] {
  const imports = jobs.filter(job => job.importInfo)
  const batch = (job: Job) => job.requestId.split(':', 1)[0]
  const latest = imports.at(-1)
  if (!latest) return []
  const visible = new Set(imports.filter(isActive).map(batch))
  visible.add(batch(latest))
  return imports.filter(job => visible.has(batch(job)))
}

export const isActive = (job?: Job) => !!job && ['queued', 'running'].includes(job.status)
export const needsReauth = (account: Account) => account.status === 'error'
export const isUnfinished = (job?: Job) => !!job && ['failed', 'review', 'interrupted'].includes(job.status)
export function planKey(value: string | null) { return value?.trim().toLowerCase() || 'unknown' }
export function planLabel(value: string) { return ({ team: 'Team', business: 'Business', plus: 'Plus', pro: 'Pro', prolite: 'ProLite', promax: 'ProMax', go: 'Go', enterprise: 'Enterprise', education: 'Education', free: 'Free', unknown: '未知' } as Record<string, string>)[planKey(value)] || value }
export function planType(value: string | null): 'success' | 'info' | 'primary' | 'default' {
  const plan = value?.trim().toLowerCase()
  return plan === 'team' || plan === 'business' ? 'success' : plan === 'plus' ? 'info' : plan?.startsWith('pro') ? 'primary' : 'default'
}
export function displayTime(value?: number | string | null) {
  if (value == null) return '-'
  const date = new Date(value)
  return Number.isFinite(date.getTime()) ? date.toLocaleString('zh-CN', { hour12: false }) : '-'
}
export function statusText(a: Account) { return !a.enabled ? (a.status === 'error' ? '异常（已停用）' : '已停用') : ({ normal: '正常', error: '异常', quota_exhausted: '额度耗尽', rate_limited: '限流' } as Record<string, string>)[a.status] || a.status }
export function progress(job?: Job) { return !job ? '未执行' : ({ queued: '等待处理', preparing: '核对资料', session: '建立会话', session_restart: '重建登录会话', login: '协议登录', mfa: '验证 2FA', mailshop_rt: '获取 GMX RT', saving: '写回授权', verify_refresh: '验证本次 RT', success: '已写回', free: '登录成功', failed: '登录失败', login_rejected: '登录失败', workspace: '工作区不匹配', review: '需要核对', mailshop_no_rt: '需要核对', interrupted: '已中断', cancelled: '已取消' } as Record<string, string>)[job.step] || '登录中' }

export function failureCategoryFromMessage(message?: string | null): 'email_verification' | 'account_banned' | 'other' {
  const text = message || ''
  if (text.includes('账号已被封禁或停用，上游拒绝继续登录')) return 'account_banned'
  if (['上游要求邮箱验证码', '上游未能发送邮箱验证码', '上游拒绝邮箱验证码', '邮箱验证流程未完成'].some(reason => text.includes(reason)))
    return 'email_verification'
  return 'other'
}

function failureCategoryLabel(category?: string) {
  if (category === 'email_verification') return '邮箱验证'
  if (category === 'account_banned') return '账号封禁'
  return '登录失败'
}

export function authorizationResult(
  account: Pick<Account, 'status' | 'enabled' | 'automaticStatus'>,
  job?: Job,
  failure?: { label: string; message: string; failedAt: number },
  outcome?: AccountOutcome,
) {
  const jobTime = job ? job.finishedAt ?? job.startedAt ?? null : null
  const outcomeTime = outcome ? outcome.at : null
  const useOutcome = !isActive(job) && !!outcome && (jobTime == null || (outcomeTime != null && outcomeTime >= jobTime && job?.requestId !== outcome.requestId))
  const effectiveStatus = useOutcome ? outcome.status : job?.status
  const effectiveStep = useOutcome ? outcome.step : job?.step
  const effectiveMessage = useOutcome ? (outcome.message || '') : (job?.message || '')
  const effectiveTime = useOutcome ? outcomeTime : jobTime
  const effectiveTimeLabel = useOutcome ? '上次结束：' : job ? (job.finishedAt != null ? '本次结束：' : '开始于：') : ''
  const effectiveCategory = useOutcome ? outcome.category : (job?.status === 'failed' ? failureCategoryFromMessage(job.message) : undefined)

  if (account.status === 'normal' && !isActive(job) && effectiveStatus && effectiveStatus !== 'success') {
    return {
      label: '无需重新授权',
      tone: '',
      history: '',
      detail: '',
      time: null,
      timeLabel: '',
    }
  }
  const failureIsLatest = !!failure && account.status !== 'normal' && !isActive(job)
    && effectiveStatus !== 'success'
    && (effectiveTime == null || failure.failedAt > effectiveTime)
  if (failureIsLatest) {
    return {
      label: failure.label,
      tone: 'danger',
      history: '',
      detail: resultMessage({ message: failure.message }),
      time: failure.failedAt,
      timeLabel: '上次结束：',
    }
  }
  if (account.status === 'error' && effectiveStatus === 'success') {
    return {
      label: account.enabled ? '当前异常' : '当前异常（已停用）',
      tone: 'danger',
      history: `上次：${effectiveStep === 'free' ? '登录成功' : '已写回'}`,
      detail: '',
      time: effectiveTime,
      timeLabel: '上次结束：',
    }
  }
  if (effectiveStatus === 'success') {
    const base = effectiveStep === 'free' ? '登录成功' : '已写回'
    return {
      label: account.enabled ? base : `${base}（未启用）`,
      tone: 'success',
      history: '',
      detail: account.enabled ? '' : '原为停用，未自动启用',
      time: effectiveTime,
      timeLabel: effectiveTimeLabel,
    }
  }
  if (effectiveStatus === 'failed') {
    return {
      label: failureCategoryLabel(effectiveCategory),
      tone: 'danger',
      history: '',
      detail: resultMessage({ message: effectiveMessage }),
      time: effectiveTime,
      timeLabel: effectiveTimeLabel,
    }
  }
  const label = useOutcome
    ? progress({ step: outcome.step } as Job)
    : job ? progress(job) : account.status === 'normal' ? '无需重新授权' : account.automaticStatus?.label || '未执行'
  const tone = effectiveStatus === 'review' || effectiveStatus === 'interrupted' ? 'danger' : ''
  return {
    label,
    tone,
    history: '',
    detail: effectiveMessage ? resultMessage({ message: effectiveMessage }) : '',
    time: effectiveTime,
    timeLabel: effectiveTimeLabel,
  }
}
