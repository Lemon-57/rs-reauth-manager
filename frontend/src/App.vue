<script setup lang="ts">
import { computed, ref, useId } from 'vue'
import { Search, RefreshCw, KeyRound, Square, X, AlertTriangle, CircleCheck, Trash2, Upload, Power } from '@lucide/vue'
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

const { lastUpdated, refreshWarning, directoryPartialWarning, batchProgressText, importLineCount, importsByResult, importView, importsActive, showImport, importText, importError, openImport, closeImport, submitImport, automationEnabled, automationBusy, automationLoaded, setAutomation, concurrencyBusy, concurrencyOptions, concurrencySelection, accounts, selected, loading, busy, deleting, enabling, showEnableConfirm, notice, error, search, plan, accountFilter, authFilter, accountStatusOptions, authStatusOptions, accountSelection, authSelection, authPlaceholder, page, pageSize, jobOf, resultOf, outcomeOf, ready, active, failed, rsErrorDisplay, activeDisplay, successDisplay, failedDisplay, readyToEnableDisplay, planOptions, supplier, supplierOptions, loginFailed, failureOf, failureLabel, filtered, visible, accountEmptyText, directoryCompleting, pageSelected, pageIndeterminate, allSelected, allIndeterminate, chosen, reauthChosen, enableChosen, enableTargets, selectOne, selectPage, selectAll, showResults, load, submit, cancel, deleteSelected, openEnableConfirm, closeEnableConfirm, confirmEnableSelected, pageCandidates, showForce, forceTarget, forceSource, forceWorkspace, forceConfirmed, canForce, openForce, submitForce, canFreeFallback, submitFreeFallback } = useReauthManager()
const importFilters = [
  { value: 'all', label: '全部' },
  { value: 'success', label: '成功' },
  { value: 'failed', label: '失败' },
] as const
const importFilter = ref<(typeof importFilters)[number]['value']>()
const importListId = useId()
const shownImports = computed(() => importFilter.value ? importsByResult.value[importFilter.value] : [])
const authorizationView = (row: Account) => {
  const failure = loginFailed(row)
    ? { label: failureLabel(row), message: failureOf(row)?.message || '历史登录失败记录未保存具体原因', failedAt: failureOf(row)?.failedAt ?? 0 }
    : undefined
  return authorizationResult(row, resultOf(row), failure, outcomeOf(row))
}
const columns: TableColumn<Account>[] = [
 { key: 'select', label: '', kind: 'selection', align: 'center', hideable: false },
 { key: 'identity', label: '账号', kind: 'identity', width: 300, align: 'center', hideable: false },
 { key: 'status', label: '状态', width: 110, align: 'center' },
 { key: 'plan', label: '订阅', width: 85, align: 'center' },
 { key: 'groups', label: '分组', kind: 'meta', width: 140, align: 'center' },
 { key: 'supplier', label: '供应商', width: 160, align: 'center' },
 { key: 'manualExpiry', label: '到期时间', width: 175, align: 'center' },
 { key: 'lastUsed', label: '最后使用', width: 150, align: 'center' },
 { key: 'result', label: '重新授权', kind: 'custom', minWidth: 210, align: 'center' },
 { key: 'actions', label: '操作', kind: 'actions', width: 86, align: 'center', hideable: false }
]
const { visibleColumns, columnOptions, setColumnVisible, setColumnOrder, resetColumns } = useAccountColumns(columns, 'reauth-manager-accounts')
</script>

<template>
  <main>
    <div class="counters" role="status" aria-label="授权任务统计">
      <ZButton variant="text" class="counter" :aria-pressed="accountFilter === 'error' && authFilter === 'all'" aria-label="显示 RS 异常账号" title="仅统计 RS 当前状态为异常（error）的账号，不含已停用但正常的账号" @click="showResults('error')"><span>RS 异常</span><b>{{ rsErrorDisplay }}</b></ZButton>
      <ZButton variant="text" class="counter" :aria-pressed="authFilter === 'queue'" aria-label="显示授权队列中的账号" title="当前后台排队与执行中的授权任务总数，点击查看队列账号" @click="showResults('queue')"><span>授权队列</span><b>{{ activeDisplay }}</b></ZButton>
      <ZButton type="success" variant="text" class="counter" :aria-pressed="authFilter === 'batch_success'" aria-label="显示最近批次成功的账号" title="后端持久化的当前/最近一批重新授权成功数，刷新页面不归零；原停用账号不会自动启用" @click="showResults('batch_success')"><span>最近批次成功</span><b>{{ successDisplay }}</b></ZButton>
      <ZButton :type="failed ? 'danger' : 'default'" variant="text" class="counter" :aria-pressed="authFilter === 'batch_unfinished'" aria-label="显示最近批次未完成的账号" title="后端持久化的当前/最近一批失败、待核对或中断任务数，刷新页面不归零" @click="showResults('batch_unfinished')"><span>最近批次未完成</span><b>{{ failedDisplay }}</b></ZButton>
      <ZButton type="primary" variant="text" class="counter" :aria-pressed="authFilter === 'auth_success_disabled'" aria-label="显示授权成功但仍未启用的账号" title="已完成重新授权写回原生 RT、但保留停用状态尚未参与调度的账号；列表补全前不显示 0" @click="showResults('auth_success_disabled')"><span>已换RT·未启用</span><b>{{ readyToEnableDisplay }}</b></ZButton>
    </div>
    <p v-if="batchProgressText" class="batch-progress muted" role="status">{{ batchProgressText }}</p>
    <div class="selection settings-row" role="group" aria-label="自动重新授权与并发设置">
      <ZCheckbox class="account-checkbox" :model-value="automationEnabled" :disabled="!automationLoaded || automationBusy" :label="automationLoaded ? '自动重新授权' : '自动重新授权（状态未读取）'" @change="setAutomation" />
      <span class="muted">确认凭据失效后自动发起一次任务，保留固定代理，未完成不会自动重试</span>
      <div class="concurrency-control" title="已有账号并发执行重新授权的进程数（1-16），各账号严格使用独立固定代理；新增导入保持串行"><span class="muted">并发执行</span><ZSelect v-model="concurrencySelection" class="concurrency-select" :options="concurrencyOptions" :disabled="concurrencyBusy" aria-label="重新授权并发数" /></div>
    </div>
    <p class="muted">重新授权默认走 RS 原生 OAuth，并保留原账号固定代理与原启停状态；原停用账号授权成功后需经管理员手动启用才会进入可用调度池。</p>
    <div class="toolbar">
      <ZInput v-model="search" class="search" placeholder="搜索邮箱、分组或代理" clearable aria-label="搜索账号"><template #prefix><Search :size="16" /></template></ZInput>
      <ZSelect v-model="plan" class="filter" :options="planOptions" aria-label="按订阅类型筛选" />
      <ZSelect v-model="accountSelection" class="filter" :options="accountStatusOptions" aria-label="按 RS 账号状态筛选" />
      <ZSelect v-model="authSelection" class="filter filter-wide" :options="authStatusOptions" :placeholder="authPlaceholder" aria-label="按插件授权状态筛选" />
      <ZSelect v-model="supplier" class="filter" :options="supplierOptions" filterable aria-label="按供应商筛选" />
      <div class="commands"><ZButton :disabled="busy" @click="openImport"><template #icon><Upload :size="16" /></template>导入账号</ZButton><ZIconButton title="读取最新账号" aria-label="读取最新账号" :disabled="loading || directoryCompleting || busy" @click="load"><RefreshCw :size="17" :class="{ spin: loading || directoryCompleting }" /></ZIconButton><ZButton v-if="active" :disabled="busy" @click="cancel()"><template #icon><Square :size="14" /></template>停止队列</ZButton><ZButton type="success" :loading="enabling" :disabled="busy || !enableChosen.length" title="仅启用已停用、非异常、已绑定固定代理且已换原生 RT 的账号（每次最多 100 个）" @click="openEnableConfirm"><template #icon><Power :size="15" /></template>启用所选<span v-if="enableChosen.length">（{{ enableChosen.length }}）</span></ZButton><ZButton type="danger" :loading="deleting" :disabled="busy || !chosen.length" title="直接从 RS 网关删除所选账号" @click="deleteSelected"><template #icon><Trash2 :size="16" /></template>删除所选<span v-if="chosen.length">（{{ chosen.length }}）</span></ZButton><ZButton type="primary" :disabled="busy || !reauthChosen.length" @click="submit(reauthChosen)"><template #icon><KeyRound :size="17" /></template>重新授权所选<span v-if="reauthChosen.length">（{{ reauthChosen.length }}）</span></ZButton></div>
    </div>
    <div class="selection"><ZCheckbox class="account-checkbox" :model-value="allSelected" :indeterminate="allIndeterminate" :disabled="!filtered.length || busy" label="全选" title="选择当前筛选结果的全部账号（包含所有页）" @change="selectAll" /><span>已选 {{ chosen.length }} / {{ filtered.length }} 个账号</span><ZIconButton v-if="selected.length" size="small" title="清空选择" aria-label="清空选择" :disabled="busy" @click="selected = []"><X :size="14" /></ZIconButton></div>
    <div v-if="notice" class="message success" role="status"><CircleCheck :size="16" /><span>{{ notice }}</span><ZIconButton title="关闭提示" aria-label="关闭成功提示" @click="notice = ''"><X :size="14" /></ZIconButton></div>
    <div v-if="error" class="message danger" role="alert"><AlertTriangle :size="16" /><span>{{ error }}</span><ZIconButton title="关闭提示" aria-label="关闭提示" @click="error = ''"><X :size="14" /></ZIconButton></div>
    <section v-if="importsByResult.all.length" class="import-results" aria-label="导入记录">
      <div class="import-results-header">
        <span>导入记录 · {{ importsActive ? '后台处理中' : '处理已结束' }}</span>
        <div class="import-results-filters" role="group" aria-label="按导入结果筛选">
          <ZButton v-for="filter in importFilters" :key="filter.value" size="small"
            :type="importFilter === filter.value ? 'primary' : 'default'" variant="plain"
            :aria-pressed="importFilter === filter.value" :aria-controls="importListId"
            @click="importFilter = importFilter === filter.value ? undefined : filter.value">
            {{ filter.label }} {{ importsByResult[filter.value].length }}
          </ZButton>
        </div>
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
    </section>
    <p class="refresh-status muted" role="status"><span v-if="directoryPartialWarning">{{ directoryPartialWarning }}</span><span v-else-if="directoryCompleting">正在补全完整账号列表…</span><span v-else-if="refreshWarning">{{ refreshWarning }}</span><span v-else-if="lastUpdated">状态更新于 {{ displayTime(lastUpdated) }}</span></p>
    <div class="table-controls"><ZTableColumnSettings :options="columnOptions" @change="setColumnVisible" @reorder="setColumnOrder" @reset="resetColumns" /></div>
    <ZTable class="account-table" :columns="visibleColumns" :data="visible" :row-key="a => a.id" :loading="loading && !accounts.length" :empty-text="accountEmptyText">
      <template #header-select><ZCheckbox class="account-checkbox" :model-value="pageSelected" :indeterminate="pageIndeterminate" :disabled="!pageCandidates.length || busy" aria-label="选择当前页" title="选择当前页" @change="selectPage" /></template>
      <template #select="{ row }"><ZCheckbox class="account-checkbox" :model-value="selected.includes(row.id)" :disabled="busy" :aria-label="`选择 ${row.email || row.name}`" @change="selectOne(row.id, $event)" /></template>
      <template #identity="{ row }"><div class="identity" :title="`${row.name}\n${row.id}`"><span class="avatar" :class="{ green: row.planType === 'team' }">{{ (row.email || row.name).slice(0, 1).toUpperCase() }}</span><div class="identity-text"><span class="email">{{ row.email || row.name }}</span><div class="mobile-details"><span>分组：{{ row.groups.map(group => group.name).join(" / ") || "未分组" }}</span><span><ZTag :type="planType(row.planType)" size="small">{{ planLabel(row.planType || 'unknown') }}</ZTag> <span :class="{ danger: row.status === 'error' }">{{ statusText(row) }}</span></span><span :class="{ danger: !row.proxy || !row.notesValid }">{{ !row.proxy ? '未绑定代理' : !row.notesValid ? '备注待检查' : row.proxy }}</span><span><span :class="authorizationView(row).tone">{{ authorizationView(row).label }}</span><span v-if="authorizationView(row).history" class="muted"> · {{ authorizationView(row).history }}<template v-if="authorizationView(row).time != null"> · {{ displayTime(authorizationView(row).time) }}</template></span><span v-if="authorizationView(row).detail" class="muted" :title="authorizationView(row).detail"> · {{ authorizationView(row).detail }}</span></span></div></div></div></template>
      <template #supplier="{ row }"><span class="supplier-name" :title="row.supplier || undefined">{{ row.supplier || '—' }}</span></template>
      <template #manualExpiry="{ row }"><span class="date" :title="row.manualExpiresAt || undefined">{{ row.manualExpiresAtDisplay || displayTime(row.manualExpiresAt) }}</span></template>
      <template #lastUsed="{ row }"><span class="date" :title="row.usage?.lastUsedAtFullDisplay || row.usage?.lastUsedAt || undefined">{{ row.usage?.lastUsedAtDisplay || (row.usage?.lastUsedAt ? displayTime(row.usage.lastUsedAt) : '从未使用') }}</span></template>
      <template #plan="{ row }"><ZTag :type="planType(row.planType)" size="small">{{ planLabel(row.planType || 'unknown') }}</ZTag></template>
      <template #groups="{ row }"><div v-if="row.groups.length" class="group-tags"><ZTag v-for="group in row.groups" :key="group.id" size="small" :title="group.name">{{ group.name }}</ZTag></div><span v-else class="muted">未分组</span></template>
      <template #status="{ row }"><span class="status" :class="{ danger: row.status === 'error', muted: !row.enabled, success: row.enabled && row.status === 'normal' }"><i></i>{{ statusText(row) }}</span></template>
      <template #credentials="{ row }"><span :class="row.notesValid ? 'success' : 'danger'">{{ row.notesValid ? '资料齐全' : '备注待检查' }}</span></template>
      <template #proxy="{ row }"><span class="proxy" :title="row.proxy || '未绑定代理'">{{ row.proxy || '未绑定代理' }}</span></template>
      <template #expiry="{ row }"><span class="date">{{ displayTime(row.accessTokenExpiresAt) }}</span></template>
      <template #result="{ row }"><div class="result" :class="authorizationView(row).tone"><span :title="authorizationView(row).detail || undefined"><RefreshCw v-if="isActive(resultOf(row))" class="spin" :size="13" /><CircleCheck v-else-if="authorizationView(row).tone === 'success'" :size="14" />{{ authorizationView(row).label }}</span><small v-if="authorizationView(row).history" class="muted">{{ authorizationView(row).history }}</small><small v-if="row.status !== 'normal' && !resultOf(row) && !loginFailed(row) && row.automaticStatus" class="muted">{{ row.automaticStatus.message }}</small><small v-if="resultOf(row) && (authorizationView(row).history || !loginFailed(row) || isActive(resultOf(row)))" class="muted">{{ resultOf(row)?.importInfo ? '批量导入' : resultOf(row)?.newAccount ? '新增账号授权' : resultOf(row)?.automatic ? '自动重新授权' : '手动重新授权' }}</small><small v-if="authorizationView(row).detail" class="muted" :title="authorizationView(row).detail">{{ authorizationView(row).detail }}</small>
        <time v-if="authorizationView(row).time != null">{{ authorizationView(row).timeLabel }}{{ displayTime(authorizationView(row).time) }}</time>
      </div></template>
      <template #actions="{ row }"><ZButton v-if="canForce(row)" size="small" type="danger" :disabled="busy" @click="openForce(row)">强制写回</ZButton><ZButton v-else-if="canFreeFallback(row)" size="small" type="warning" :disabled="busy" title="退回同一用户的 Free 并停止该账号调度" @click="submitFreeFallback(row)">退回 Free</ZButton><ZIconButton v-else-if="isActive(jobOf(row))" title="取消该账号" :aria-label="`取消 ${row.email || row.name}`" :disabled="busy" @click="cancel(jobOf(row))"><Square :size="15" /></ZIconButton><ZIconButton v-else title="重新授权并写回原账号" :aria-label="`重新授权 ${row.email || row.name}`" :disabled="!ready(row) || busy" @click="submit([row])"><KeyRound :size="17" /></ZIconButton></template>
    </ZTable>
    <ZPagination v-model:current-page="page" v-model:page-size="pageSize" :total="filtered.length" :page-sizes="[10, 20, 50, 100]" />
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

