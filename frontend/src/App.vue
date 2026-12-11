<script setup lang="ts">
import { computed, ref, useId } from 'vue'
import { Activity, BadgeCheck, CircleAlert, CircleCheck, KeyRound, ListChecks, Power, RefreshCw, Search, Settings2, ShieldCheck, Square, Trash2, Upload, X } from '@lucide/vue'
import { ZButton } from '@codex-proxy/ui/button'
import { ZCheckbox } from '@codex-proxy/ui/checkbox'
import { ZDialog } from '@codex-proxy/ui/dialog'
import { ZIconButton } from '@codex-proxy/ui/icon-button'
import { ZInput } from '@codex-proxy/ui/input'
import { ZPagination } from '@codex-proxy/ui/pagination'
import { ZSelect } from '@codex-proxy/ui/select'
import { ZTable, ZTableColumnSettings, type TableColumn } from '@codex-proxy/ui/table'
import { ZTag } from '@codex-proxy/ui/tag'
import { ZTextarea } from '@codex-proxy/ui/textarea'
import { authorizationResult, displayTime, isActive, planLabel, planType, statusText } from './format'
import { useReauthManager } from './useReauthManager'
import type { Account } from './types'
import { useAccountColumns } from './useAccountColumns'

const {
  lastUpdated, refreshWarning, directoryPartialWarning, directoryActionsReady, directoryCompleting,
  batchProgressText, importLineCount, importsByResult, importView, importsActive, showImport, importText,
  importError, openImport, closeImport, submitImport, automationEnabled, automationBusy, automationLoaded,
  setAutomation, concurrencyBusy, concurrencyOptions, concurrencySelection, accounts, jobs, jobsLoaded, loading,
  busy, deleting, enabling, showEnableConfirm, notice, error, search, plan, accountFilter, authFilter,
  accountStatusOptions, authStatusOptions, accountSelection, authSelection, authPlaceholder, page, pageSize,
  jobOf, resultOf, outcomeOf, ready, active, failed, rsErrorDisplay, activeDisplay, successDisplay,
  failedDisplay, readyToEnableDisplay, planOptions, supplier, supplierOptions, loginFailed, failureOf,
  failureLabel, filtered, visible, accountEmptyText, pageSelected, pageIndeterminate, allSelected,
  allIndeterminate, selected, selectedIds, chosen, reauthChosen, enableChosen, enableTargets, selectOne,
  selectPage, selectAll, showResults, load, submit, cancel, deleteSelected, openEnableConfirm,
  closeEnableConfirm, confirmEnableSelected, pageCandidates, showForce, forceTarget, forceSource,
  forceWorkspace, forceConfirmed, canForce, openForce, submitForce, canFreeFallback, submitFreeFallback,
} = useReauthManager()

const queueSummary = computed(() => {
  if (!jobsLoaded.value) return ''
  if (!active.value) return '当前空闲'
  const running = jobs.value.filter(job => job.status === 'running').length
  return `执行中 ${running} · 排队 ${active.value - running}`
})
const counters = computed(() => [
  { filter: 'error' as const, label: 'RS 异常', icon: CircleAlert, value: rsErrorDisplay.value, tone: 'error', active: accountFilter.value === 'error' && authFilter.value === 'all', detail: '需要检查的账号' },
  { filter: 'queue' as const, label: '授权队列', icon: Activity, value: activeDisplay.value, tone: 'queue', active: authFilter.value === 'queue', detail: queueSummary.value },
  { filter: 'batch_success' as const, label: '最近批次成功', icon: BadgeCheck, value: successDisplay.value, tone: 'success', active: authFilter.value === 'batch_success', detail: '已完成授权写回' },
  { filter: 'batch_unfinished' as const, label: '最近批次未完成', icon: ListChecks, value: failedDisplay.value, tone: 'failed', active: authFilter.value === 'batch_unfinished', detail: '失败或需要核对' },
  { filter: 'auth_success_disabled' as const, label: '已换 RT · 未启用', icon: Power, value: readyToEnableDisplay.value, tone: 'enable', active: authFilter.value === 'auth_success_disabled', detail: '等待管理员启用' },
])
const importFilters = [
  { value: 'all', label: '全部' },
  { value: 'success', label: '成功' },
  { value: 'failed', label: '失败' },
] as const
const importFilter = ref<(typeof importFilters)[number]['value']>()
const importListId = useId()
const shownImports = computed(() => importFilter.value ? importsByResult.value[importFilter.value] : [])
const authorizationRows = computed(() => new Map(visible.value.map(row => {
  const job = resultOf(row)
  const hasFailure = loginFailed(row)
  const failure = loginFailed(row)
    ? { label: failureLabel(row), message: failureOf(row)?.message || '历史登录失败记录未保存具体原因', failedAt: failureOf(row)?.failedAt ?? 0 }
    : undefined
  const view = authorizationResult(row, job, failure, outcomeOf(row))
  const detail = view.detail || (row.status !== 'normal' && !job && !hasFailure ? row.automaticStatus?.message : '') || ''
  const source = job && (view.history || !hasFailure || isActive(job))
    ? job.importInfo ? '批量导入' : job.newAccount ? '新增账号授权' : job.automatic ? '自动重新授权' : '手动重新授权'
    : ''
  return [row.id, { ...view, detail, source }] as const
})))
function authorizationView(row: Account) {
  return authorizationRows.value.get(row.id)!
}
const columns: TableColumn<Account>[] = [
  { key: 'select', label: '', kind: 'selection', hideable: false },
  { key: 'identity', label: '账号', kind: 'identity', minWidth: 272, hideable: false },
  { key: 'plan', label: '订阅', kind: 'status', width: 92 },
  { key: 'groups', label: '分组', kind: 'meta', width: 132 },
  { key: 'status', label: '账号状态', kind: 'status', width: 116 },
  { key: 'supplier', label: '供应商', kind: 'meta', width: 125 },
  { key: 'manualExpiry', label: '到期时间', kind: 'datetime', width: 148 },
  { key: 'lastUsed', label: '最后使用', width: 102 },
  { key: 'result', label: '授权结果', kind: 'custom', minWidth: 270 },
  { key: 'actions', label: '操作', kind: 'actions', width: 92, align: 'center', hideable: false },
]
const { visibleColumns, columnOptions, setColumnVisible, setColumnOrder, resetColumns } = useAccountColumns(columns, 'reauth-manager-accounts')
</script>

<template>
  <main class="reauth-page">
    <header class="page-header">
      <ZButton variant="text" :disabled="loading || directoryCompleting || busy" @click="load">
        <template #icon><RefreshCw :size="16" :class="{ spin: loading || directoryCompleting }" /></template>
        刷新账户
      </ZButton>
    </header>

    <div class="counters" role="group" aria-label="授权状态统计">
      <ZButton v-for="metric in counters" :key="metric.filter" variant="text" class="counter" :class="`metric-${metric.tone}`" :aria-pressed="metric.active" :aria-label="`显示${metric.label}账号`" :title="metric.detail" @click="showResults(metric.filter)">
        <span class="metric-heading"><span class="metric-icon"><component :is="metric.icon" :size="16" /></span>{{ metric.label }}</span>
        <b>{{ metric.value }}</b><small>{{ metric.detail }}</small>
      </ZButton>
    </div>

    <section class="settings-panel" aria-label="授权设置">
      <div class="settings-heading"><span class="panel-icon"><Settings2 :size="17" /></span><div><h2>授权设置</h2><span class="muted">通过 RS 原生 OAuth 更新原账号</span></div></div>
      <div class="settings-controls">
        <div class="automation-setting"><ZCheckbox class="account-checkbox" :model-value="automationEnabled" :disabled="!automationLoaded || automationBusy" :label="automationLoaded ? '自动重新授权' : '自动重新授权（状态未读取）'" @change="setAutomation" /><small>确认凭据失效后发起一次任务，失败后等待人工处理</small></div>
        <div class="concurrency-control" title="已有账号并行授权数为 1–16，每个账号保留各自固定代理；新增导入保持串行"><span>并发执行</span><ZSelect v-model="concurrencySelection" class="concurrency-select" :options="concurrencyOptions" :disabled="concurrencyBusy" aria-label="重新授权并发数" /></div>
      </div>
      <p class="policy-note"><ShieldCheck :size="15" />重新授权会保留原账号代理和启停策略；原停用账号授权成功后仍需管理员手动启用。手动和自动授权都会退出其他设备，退出验证未完成时保持暂停。</p>
    </section>

    <p v-if="batchProgressText" class="batch-progress" role="status">{{ batchProgressText }}</p>
    <section class="accounts-panel" aria-label="账号列表">
      <div class="toolbar">
        <div class="filters">
          <ZInput v-model="search" class="search" placeholder="搜索邮箱、分组或代理" clearable aria-label="搜索账号"><template #prefix><Search :size="16" /></template></ZInput>
          <ZSelect v-model="plan" class="filter" :options="planOptions" aria-label="按订阅类型筛选" />
          <ZSelect v-model="accountSelection" class="filter" :options="accountStatusOptions" aria-label="按 RS 账号状态筛选" />
          <ZSelect v-model="authSelection" class="filter filter-wide" :options="authStatusOptions" :placeholder="authPlaceholder" aria-label="按插件授权状态筛选" />
          <ZSelect v-model="supplier" class="filter" :options="supplierOptions" filterable aria-label="按供应商筛选" />
        </div>
        <div class="toolbar-actions"><ZButton :disabled="busy" @click="openImport"><template #icon><Upload :size="16" /></template>导入账号</ZButton></div>
      </div>
      <div class="selection-bar">
        <div class="selection-summary">
          <ZCheckbox class="account-checkbox" :model-value="allSelected" :indeterminate="allIndeterminate" :disabled="!filtered.length || busy || !directoryActionsReady" label="全选筛选结果" title="选择当前筛选结果的全部账号，包含其他页" @change="selectAll" />
          <span>已选 <b>{{ chosen.length }}</b><span class="muted"> / {{ filtered.length }}</span></span>
          <ZIconButton v-if="selected.length" size="small" title="清空选择" aria-label="清空选择" :disabled="busy" @click="selected = []"><X :size="14" /></ZIconButton>
        </div>
        <div class="bulk-actions">
          <ZButton v-if="active" size="small" :disabled="busy" @click="cancel()"><template #icon><Square :size="14" /></template>停止队列</ZButton>
          <ZButton size="small" type="success" :loading="enabling" :disabled="busy || !directoryActionsReady || !enableChosen.length" title="仅启用已停用、非异常、已绑定固定代理且已换原生 RT 的账号，每次最多 100 个" @click="openEnableConfirm"><template #icon><Power :size="15" /></template>启用所选<span v-if="enableChosen.length">（{{ enableChosen.length }}）</span></ZButton>
          <ZButton size="small" type="danger" :loading="deleting" :disabled="busy || !directoryActionsReady || !chosen.length" title="直接从 RS 网关删除所选账号" @click="deleteSelected"><template #icon><Trash2 :size="15" /></template>删除<span v-if="chosen.length">（{{ chosen.length }}）</span></ZButton>
          <ZButton size="small" type="primary" :disabled="busy || !directoryActionsReady || !reauthChosen.length" @click="submit(reauthChosen)"><template #icon><KeyRound :size="16" /></template>重新授权<span v-if="reauthChosen.length">（{{ reauthChosen.length }}）</span></ZButton>
        </div>
      </div>
      <div v-if="notice" class="message success" role="status"><CircleCheck :size="16" /><span>{{ notice }}</span><ZIconButton title="关闭提示" aria-label="关闭成功提示" @click="notice = ''"><X :size="14" /></ZIconButton></div>
      <div v-if="error" class="message danger" role="alert"><CircleAlert :size="16" /><span>{{ error }}</span><ZIconButton title="关闭提示" aria-label="关闭提示" @click="error = ''"><X :size="14" /></ZIconButton></div>
      <details v-if="importsByResult.all.length" class="import-results">
        <summary><span>导入记录</span><span class="muted">{{ importsByResult.all.length }} 条<span v-if="importsActive"> · 后台处理中</span></span></summary>
        <div class="import-results-content">
          <div class="import-results-filters" role="group" aria-label="按导入结果筛选">
          <ZButton v-for="filter in importFilters" :key="filter.value" size="small"
            :type="importFilter === filter.value ? 'primary' : 'default'" variant="plain"
            :aria-pressed="importFilter === filter.value" :aria-controls="importListId"
            @click="importFilter = importFilter === filter.value ? undefined : filter.value">
            {{ filter.label }} {{ importsByResult[filter.value].length }}
          </ZButton>
          </div>
          <div v-show="importFilter" :id="importListId">
            <ol v-if="shownImports.length" :key="importFilter" role="list">
              <li v-for="job in shownImports" :key="job.requestId" :class="importView(job).tone">
                <span>第 {{ job.importInfo?.line }} 行 · {{ job.importInfo?.email }}</span>
                <span>{{ importView(job).label }}</span>
                <ZIconButton v-if="isActive(job)" :aria-label="`取消第 ${job.importInfo?.line} 行后续处理`" title="停止该行后续处理，保留已入库账号" :disabled="busy" @click="cancel(job)"><Square :size="14" /></ZIconButton>
                <small v-if="importView(job).issue" class="danger"><strong>失败原因</strong> {{ importView(job).issue }}</small>
                <small>{{ importView(job).current }}</small>
                <small v-if="importView(job).action" class="muted">{{ importView(job).action }}</small>
                <small v-if="importView(job).note" class="muted">{{ importView(job).note }}</small>
                <details class="import-history muted">
                  <summary>查看原始导入与后续授权记录</summary>
                  <p>原始导入：{{ importView(job).original }}</p>
                  <p v-if="importView(job).followup">后续授权：{{ importView(job).followup }}</p>
                </details>
              </li>
            </ol>
            <p v-else-if="importFilter" class="import-results-empty muted">{{ importFilter === 'failed' ? '没有导入失败的记录' : '没有导入成功的记录' }}</p>
          </div>
        </div>
      </details>
      <div class="list-meta">
        <p class="refresh-status" role="status"><span v-if="directoryPartialWarning">{{ directoryPartialWarning }}</span><span v-else-if="directoryCompleting">完整账号目录读取中</span><span v-else-if="refreshWarning">{{ refreshWarning }}</span><span v-else-if="lastUpdated">状态更新于 {{ displayTime(lastUpdated) }}</span><span v-else>正在读取授权状态</span></p>
        <ZTableColumnSettings :options="columnOptions" @change="setColumnVisible" @reorder="setColumnOrder" @reset="resetColumns" />
      </div>
    <ZTable class="account-table" :columns="visibleColumns" :data="visible" :row-key="a => a.id" :loading="loading && !accounts.length" :empty-text="accountEmptyText">
      <template #header-select><ZCheckbox class="account-checkbox" :model-value="pageSelected" :indeterminate="pageIndeterminate" :disabled="!pageCandidates.length || busy || !directoryActionsReady" aria-label="选择当前页" title="选择当前页" @change="selectPage" /></template>
      <template #select="{ row }"><ZCheckbox class="account-checkbox" :model-value="selectedIds.has(row.id)" :disabled="busy || !directoryActionsReady" :aria-label="`选择 ${row.email || row.name}`" @change="selectOne(row.id, $event)" /></template>
      <template #identity="{ row }"><div class="identity" :title="`${row.name}\n${row.id}`"><span class="avatar" :class="{ green: row.planType === 'team' }">{{ (row.email || row.name).slice(0, 1).toUpperCase() }}</span><div class="identity-text"><span class="email" :title="row.email || row.name">{{ row.email || row.name }}</span><div class="mobile-details"><span>分组：{{ row.groups.map(group => group.name).join(" / ") || "未分组" }}</span><span><ZTag :type="planType(row.planType)" size="small">{{ planLabel(row.planType || 'unknown') }}</ZTag> <span :class="{ danger: row.status === 'error' }">{{ statusText(row) }}</span></span><span :class="{ danger: !row.proxy || !row.notesValid }">{{ !row.proxy ? '未绑定代理' : !row.notesValid ? '备注待检查' : row.proxy }}</span><span><span :class="authorizationView(row).tone">{{ authorizationView(row).label }}</span><span v-if="authorizationView(row).history" class="muted"> · {{ authorizationView(row).history }}<template v-if="authorizationView(row).time != null"> · {{ displayTime(authorizationView(row).time) }}</template></span><span v-if="authorizationView(row).detail" class="muted" :title="authorizationView(row).detail"> · {{ authorizationView(row).detail }}</span></span></div></div></div></template>
      <template #supplier="{ row }"><span class="supplier-name" :title="row.supplier || undefined">{{ row.supplier || '—' }}</span></template>
      <template #manualExpiry="{ row }"><span class="date" :title="row.manualExpiresAt || undefined">{{ row.manualExpiresAtDisplay || displayTime(row.manualExpiresAt) }}</span></template>
      <template #lastUsed="{ row }"><span class="date" :title="row.usage?.lastUsedAtFullDisplay || row.usage?.lastUsedAt || undefined">{{ row.usage?.lastUsedAtDisplay || (row.usage?.lastUsedAt ? displayTime(row.usage.lastUsedAt) : '从未使用') }}</span></template>
      <template #plan="{ row }"><ZTag :type="planType(row.planType)" size="small">{{ planLabel(row.planType || 'unknown') }}</ZTag></template>
      <template #groups="{ row }"><div v-if="row.groups.length" class="group-tags"><ZTag v-for="group in row.groups" :key="group.id" size="small" :title="group.name">{{ group.name }}</ZTag></div><span v-else class="muted">未分组</span></template>
      <template #status="{ row }"><span class="status" :class="{ danger: row.status === 'error', muted: !row.enabled, success: row.enabled && row.status === 'normal' }"><i></i>{{ statusText(row) }}</span></template>
      <template #credentials="{ row }"><span :class="row.notesValid ? 'success' : 'danger'">{{ row.notesValid ? '资料齐全' : '备注待检查' }}</span></template>
      <template #proxy="{ row }"><span class="proxy" :title="row.proxy || '未绑定代理'">{{ row.proxy || '未绑定代理' }}</span></template>
      <template #expiry="{ row }"><span class="date">{{ displayTime(row.accessTokenExpiresAt) }}</span></template>
      <template #result="{ row }"><div class="result" :class="authorizationView(row).tone"><span :title="authorizationView(row).detail || undefined"><RefreshCw v-if="isActive(resultOf(row))" class="spin" :size="13" /><CircleCheck v-else-if="authorizationView(row).tone === 'success'" :size="14" />{{ authorizationView(row).label }}</span><small v-if="authorizationView(row).history || authorizationView(row).source" class="muted">{{ authorizationView(row).history || authorizationView(row).source }}</small><small v-if="authorizationView(row).detail" class="muted" :title="authorizationView(row).detail">{{ authorizationView(row).detail }}</small>
        <time v-if="authorizationView(row).time != null">{{ authorizationView(row).timeLabel }}{{ displayTime(authorizationView(row).time) }}</time>
      </div></template>
      <template #actions="{ row }"><ZButton v-if="canForce(row)" size="small" type="danger" :disabled="busy || !directoryActionsReady" @click="openForce(row)">强制写回</ZButton><ZButton v-else-if="canFreeFallback(row)" size="small" type="warning" :disabled="busy || !directoryActionsReady" title="退回同一用户的 Free 并停止该账号调度" @click="submitFreeFallback(row)">退回 Free</ZButton><ZIconButton v-else-if="isActive(jobOf(row))" title="取消该账号" :aria-label="`取消 ${row.email || row.name}`" :disabled="busy" @click="cancel(jobOf(row))"><Square :size="15" /></ZIconButton><ZIconButton v-else title="重新授权并写回原账号" :aria-label="`重新授权 ${row.email || row.name}`" :disabled="!ready(row) || busy || !directoryActionsReady" @click="submit([row])"><KeyRound :size="17" /></ZIconButton></template>
    </ZTable>
      <div class="list-footer"><ZPagination v-model:current-page="page" v-model:page-size="pageSize" :total="filtered.length" :page-sizes="[10, 20, 50, 100]" /></div>
    </section>
    <ZDialog :draggable="false" v-model="showImport" title="导入账号" width="38rem" :show-close="!busy" :close-on-click-modal="!busy" :close-on-press-escape="!busy">
      <p>每行输入一个账号，可混合以下格式，单批最高支持 1000 行（最多 2 MiB），整批校验后按右上角并发数并行导入</p>
      <p v-if="active" class="muted">已有任务正在处理或排队，本次导入将等待前序任务完成，不会打断它们。</p>
      <p class="import-formats">邮箱----密码----2FA<br>邮箱----密码----2FA----RT<br>邮箱----密码----邮箱密码----2FA<br>邮箱----密码----邮箱密码----2FA----RT<br>outlook邮箱----gpt密码----邮箱id----outlook邮箱rt----2FA[----RT]</p>
      <p class="muted">新增账号提供 RT 时先验证并保存 RT，否则通过插件获取授权。未指定分组时，GMX Free 默认入 GPT Free，Outlook Free 默认入 ChatGPT Image</p>
      <p class="muted">已有账号无在途请求即可用含 RT 的格式更新，不受账号状态限制。保留备注、固定代理和启停状态</p>
      <label class="import-label" for="account-import">账号资料</label>
      <ZTextarea id="account-import" v-model="importText" class="import-input" :rows="8" :disabled="busy" autocomplete="off" autocapitalize="off" spellcheck="false" :placeholder="'邮箱----密码----2FA\n邮箱----密码----邮箱密码----2FA----RT'" />
      <p class="muted">新账号的备注不含 RT，提交或关闭后清空输入框</p>
      <p v-if="importError" class="danger" role="alert">{{ importError }}</p>
      <template #footer><ZButton :disabled="busy" @click="closeImport">取消</ZButton><ZButton type="primary" :loading="busy" :disabled="busy || !importText.trim()" @click="submitImport">{{ active ? '加入导入队列' : '开始导入' }}<span v-if="importLineCount">（{{ importLineCount }} 行）</span></ZButton></template>
    </ZDialog>
    <ZDialog v-model="showForce" title="强制写回其他工作区" width="34rem" :show-close="!busy" :close-on-click-modal="!busy" :close-on-press-escape="!busy">
      <p>{{ forceTarget?.email || forceTarget?.name }}</p>
      <template v-if="forceSource?.workspaceChoices?.length">
        <p>请选择要写入原账号的其他工作区</p>
        <ZSelect v-model="forceWorkspace" :options="forceSource.workspaceChoices.map(w => ({ value: w.id, label: w.id }))" aria-label="目标工作区" />
        <p class="danger">将重新登录并替换原账号的工作区及授权，套餐以新授权为准，写回前会停止该账号调度</p>
        <p class="muted">仍需验证同一邮箱和用户，保留分组、代理、备注及其他配置，不显示 RT</p>
        <ZCheckbox v-model="forceConfirmed" class="account-checkbox force-confirm" :disabled="busy" label="我确认使用所选工作区的 RT 替换原授权，并停止该账号调度" />
      </template>
      <p v-else class="muted">旧任务未记录可用工作区，请先重新检测，取得工作区列表后再选择并确认强制写回</p>
      <p v-if="error" class="danger" role="alert">{{ error }}</p>
      <template #footer><ZButton :disabled="busy" @click="showForce = false">取消</ZButton><ZButton v-if="!forceSource?.workspaceChoices?.length" :disabled="busy || !forceTarget" @click="showForce = false; forceTarget && submit([forceTarget])">重新检测工作区</ZButton><ZButton v-else type="danger" :loading="busy" :disabled="busy || !forceConfirmed || !forceWorkspace" @click="submitForce">确认替换并停止调度</ZButton></template>
    </ZDialog>
    <ZDialog v-model="showEnableConfirm" title="确认启用所选账号" width="34rem" :show-close="!busy" :close-on-click-modal="!busy" :close-on-press-escape="!busy">
      <p>本次将启用 <b>{{ enableTargets.length }}</b> 个已停用账号并立即参与 RS 调度<span v-if="enableChosen.length > enableTargets.length">（共勾选 {{ enableChosen.length }} 个，单次上限 100 个，剩余 {{ enableChosen.length - enableTargets.length }} 个会保留勾选）</span>。</p>
      <p class="muted">后端会在启用前逐个核验：必须为停用中、非异常、凭据就绪、无活动授权任务、已绑定固定代理且已完成原生 RT 授权（自动拒绝旧格式 xyhelpertoken），不修改分组、代理、并发或权重。</p>
      <p v-if="error" class="danger" role="alert">{{ error }}</p>
      <template #footer><ZButton :disabled="busy" @click="closeEnableConfirm">取消</ZButton><ZButton type="primary" :loading="enabling" :disabled="busy || !enableTargets.length" @click="confirmEnableSelected">确认启用（{{ enableTargets.length }}）</ZButton></template>
    </ZDialog>
  </main>
</template>

