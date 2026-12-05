export interface AccountGroup { id: string; name: string }
export interface AutomaticStatus { code: string; label: string; message: string }
export interface Account { automaticStatus?: AutomaticStatus | null; supplier?: string | null; manualExpiresAt?: string | null; manualExpiresAtDisplay?: string | null; usage?: { lastUsedAt?: string | null; lastUsedAtDisplay?: string | null; lastUsedAtFullDisplay?: string | null };  id: string; name: string; email: string | null; enabled: boolean; planType: string | null; status: string; accessTokenExpiresAt: string | null; proxy: string | null; notesValid: boolean; groups: AccountGroup[] }
export interface Job { newAccount?: boolean; implementationVersion?: string; importInfo?: { line: number; email: string; rtUpdate?: boolean }; requestId: string; accountId: string; status: string; step: string; message: string; startedAt: number | null; finishedAt: number | null; workspaceChoices?: { id: string }[]; forceWorkspaceId?: string | null; automatic?: boolean }
export interface LoginFailureDetail { category: 'email_verification' | 'account_banned' | 'other'; message: string; failedAt: number }
export interface AccountOutcome {
  requestId: string
  batchId?: string
  status: 'success' | 'failed' | 'review' | 'interrupted' | 'cancelled'
  step: string
  category?: 'email_verification' | 'account_banned' | 'other'
  at: number
  automatic?: boolean
  message?: string
}
export interface BatchSummary {
  requestId: string
  submittedAt: number | null
  total: number
  queued: number
  running: number
  success: number
  failed: number
  review: number
  interrupted: number
  cancelled: number
  results: Record<string, string>
}
export interface JobsState {
  jobs: Job[]
  loginFailures?: string[]
  loginFailureDetails?: Record<string, LoginFailureDetail>
  batchSummary?: BatchSummary | null
  latestOutcomes?: Record<string, AccountOutcome>
  automation?: { enabled: boolean }
  concurrency?: number
}
export interface AccountsState { accounts: Account[]; complete: boolean }
export interface Bridge { readonly version: 2; readonly theme: 'light' | 'dark'; request(input: { method: 'GET' | 'POST'; path: string; contentType?: string; body?: string }): Promise<{ status: number; contentType: string; body: ArrayBuffer }> }
declare global { interface Window { codexProxyPlugin?: Bridge } }
