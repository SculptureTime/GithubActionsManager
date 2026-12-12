/**
 * Core domain models, storage contracts, and cross-platform UI/Host bridge definitions.
 */

export interface GitHubAccount {
  id: string
  login: string
  name?: string
  avatarUrl?: string
  apiBaseUrl: string
  credentialRef: string
  createdAt: string
  updatedAt: string
}

export interface RepositoryConfig {
  id: string
  accountId: string
  repositoryId: number
  owner: string
  name: string
  fullName: string
  defaultBranch: string
  isPrivate: boolean
  isFork: boolean
  archived: boolean
  htmlUrl: string
  favorite: boolean
  monitoringEnabled: boolean
}

export interface DiscoveredRepository {
  repositoryId: number
  owner: string
  name: string
  fullName: string
  defaultBranch: string
  isPrivate: boolean
  isFork: boolean
  archived: boolean
  htmlUrl: string
  updatedAt: string
}

export type WorkflowState =
  | 'active'
  | 'deleted'
  | 'disabled_fork'
  | 'disabled_inactivity'
  | 'disabled_manually'
  | string

export interface WorkflowSummary {
  id: number
  nodeId: string
  name: string
  path: string
  state: WorkflowState
  htmlUrl: string
  createdAt: string
  updatedAt: string
  favorite?: boolean
  hasWorkflowDispatch?: boolean
  schedules?: WorkflowScheduleEntry[]
  triggers?: string[]
  latestRun?: WorkflowRunItem | null
}

export type WorkflowInputType = 'string' | 'boolean' | 'number' | 'choice' | 'environment'

export interface WorkflowInputDefinition {
  name: string
  description: string
  type: WorkflowInputType
  required: boolean
  defaultValue?: string | number | boolean
  options?: string[]
}

export interface WorkflowScheduleEntry {
  cron: string
  timezone: string
}

export interface ParsedWorkflowYaml {
  name?: string
  triggers: string[]
  hasWorkflowDispatch: boolean
  inputs: WorkflowInputDefinition[]
  schedules: WorkflowScheduleEntry[]
  schemaHash: string
  rawYaml: string
  parseError?: string
}

export interface WorkflowPreset {
  id: string
  name: string
  accountId: string
  repositoryId: number
  workflowId: number
  ref: string
  inputs: Record<string, string | number | boolean>
  schemaHash: string
  updatedAt: string
}

export type NormalizedRunState =
  | 'queued'
  | 'pending'
  | 'in_progress'
  | 'waiting'
  | 'success'
  | 'failure'
  | 'cancelled'
  | 'timed_out'
  | 'skipped'
  | 'action_required'
  | 'unknown'

export interface WorkflowRunItem {
  id: number
  runNumber: number
  runAttempt: number
  workflowId: number
  name: string
  displayTitle: string
  event: string
  status: string
  conclusion: string | null
  normalizedState: NormalizedRunState
  headBranch: string
  headSha: string
  actorLogin: string
  actorAvatarUrl?: string
  htmlUrl: string
  createdAt: string
  updatedAt: string
  runStartedAt?: string
  durationSeconds?: number
}

export interface WorkflowStepItem {
  number: number
  name: string
  status: string
  conclusion: string | null
  normalizedState: NormalizedRunState
  startedAt?: string | null
  completedAt?: string | null
  durationSeconds?: number
}

export interface WorkflowJobItem {
  id: number
  runId: number
  runAttempt: number
  name: string
  status: string
  conclusion: string | null
  normalizedState: NormalizedRunState
  runnerName?: string | null
  htmlUrl: string
  startedAt?: string | null
  completedAt?: string | null
  durationSeconds?: number
  steps: WorkflowStepItem[]
}

export interface WorkflowRunDetail {
  run: WorkflowRunItem
  jobs: WorkflowJobItem[]
}

export interface StepLogSlice {
  stepNumber: number
  stepName: string
  status: string
  conclusion: string | null
  content: string
  lineCount: number
  matchedBy: 'group_or_timestamp' | 'fallback_full' | 'empty'
}

export interface JobLogResult {
  jobId: number
  jobName: string
  archived: boolean
  message?: string
  rawText: string
  redactedText: string
  truncated: boolean
  stepSlices: StepLogSlice[]
}

export interface FailureStepFinding {
  jobId: number
  jobName: string
  stepNumber: number
  stepName: string
  errorLines: string[]
  excerpt: string
}

export interface FailureAnalysisResult {
  runId: number
  workflowName: string
  headBranch: string
  conclusion: string | null
  summary: string
  rootCauseHints: string[]
  findings: FailureStepFinding[]
  aiDiagnosticPrompt: string
}

export interface RepositoryVariable {
  name: string
  value: string
  createdAt: string
  updatedAt: string
}

export interface VariableBatchDiffItem {
  name: string
  action: 'create' | 'update' | 'unchanged'
  beforeValue: string | null
  afterValue: string
}

export interface VariableBatchUpdateResult {
  succeeded: string[]
  failed: Array<{ name: string; error: string }>
}

export interface RepositorySecret {
  name: string
  createdAt: string
  updatedAt: string
}

export type ScheduleCheckStatus = 'pass' | 'warn' | 'fail' | 'unknown'

export type ScheduleVerdict = 'healthy' | 'confirmed_issue' | 'suspected_missed' | 'inconclusive'

export interface ScheduleCheckItem {
  step: string
  title: string
  status: ScheduleCheckStatus
  summary: string
  evidence: string
}

export interface CronPreviewResult {
  expression: string
  timezone: string
  valid: boolean
  error?: string
  description: string
  highCollisionWarning?: string
  estimatedIntervalMinutes?: number
  nextRunsIso: string[]
  previousExpectedIso?: string
}

export interface ScheduleDiagnosticReport {
  repositoryFullName: string
  defaultBranch: string
  comparedRef?: string
  workflowId: number
  workflowName: string
  workflowPath: string
  workflowState: WorkflowState
  verdict: ScheduleVerdict
  verdictTitle: string
  verdictSummary: string
  canQuickEnable: boolean
  lastScheduleRun?: WorkflowRunItem | null
  cronPreviews: CronPreviewResult[]
  checks: ScheduleCheckItem[]
  recommendations: string[]
  diagnosedAt: string
}

export interface OperationRecord {
  id: string
  operation: string
  accountId: string
  repository?: string
  resource: string
  source: 'ui' | 'ai-tool'
  result: 'success' | 'failure' | 'unknown'
  detail?: string
  timestamp: string
}

export interface PollingSettings {
  activeRunIntervalSec: number
  backgroundRunIntervalSec: number
  overviewIntervalSec: number
  requestTimeoutMs: number
}

export interface LocalDispatchSchedule {
  id: string
  name: string
  repoConfigId: string
  workflowId: number
  workflowName: string
  ref: string
  inputs: Record<string, string | number | boolean>
  cron: string
  timezone: string
  enabled: boolean
  lastTriggeredAt?: string
  lastRunId?: number
  lastRunUrl?: string
  lastError?: string
  createdAt: string
  updatedAt: string
}

export interface ManagerSettings {
  schemaVersion: 1
  activeAccountId: string | null
  activeRepoId: string | null
  language: 'zh' | 'en'
  theme: 'system' | 'light' | 'dark'
  proxyUrl: string
  notificationsEnabled: boolean
  polling: PollingSettings
  accounts: GitHubAccount[]
  repositories: RepositoryConfig[]
  favoriteWorkflowKeys: string[]
  presets: WorkflowPreset[]
  localSchedules: LocalDispatchSchedule[]
}

export interface RateLimitSnapshot {
  accountId: string
  limit: number
  remaining: number
  resetAt: string
  updatedAt: string
}

export interface AttentionItem {
  id: string
  kind: 'failed_run' | 'schedule_warning' | 'disabled_inactivity'
  repositoryId: string
  repositoryFullName: string
  workflowId: number
  workflowName: string
  runId?: number
  title: string
  detail: string
  timestamp: string
}

export interface OverviewSnapshot {
  watchedRepoCount: number
  runningCount: number
  todaySuccessCount: number
  todayFailureCount: number
  attentionItems: AttentionItem[]
  recentRuns: Array<WorkflowRunItem & { repositoryFullName: string; repoConfigId: string }>
  repoStatuses: Array<{
    repo: RepositoryConfig
    latestRun: WorkflowRunItem | null
    runningCount: number
    error?: string
  }>
  rateLimits: RateLimitSnapshot[]
  fetchedAt: string
}

export interface DispatchWorkflowRequest {
  repoConfigId: string
  workflowId: number
  ref: string
  inputs: Record<string, string | number | boolean>
  expectedSchemaHash?: string
  source?: 'ui' | 'ai-tool'
}

export interface DispatchWorkflowOutcome {
  status: 'dispatched_with_id' | 'dispatched_no_id' | 'unknown_timeout'
  workflowRunId?: number
  runUrl?: string
  htmlUrl?: string
  message: string
}

export interface TransportFetchRequest {
  url: string
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  headers: Record<string, string>
  body?: string
  timeoutMs: number
  maxResponseBytes?: number
  redirect?: 'manual' | 'follow'
  proxyUrl?: string
  signal?: AbortSignal
}

export interface TransportFetchResponse {
  status: number
  headers: Record<string, string>
  bodyBytes: Uint8Array
  text(): string
}

export interface RawHttpAdapter {
  fetch(request: TransportFetchRequest): Promise<TransportFetchResponse>
}

export interface CredentialStore {
  get(credentialRef: string): Promise<string | null>
  set(credentialRef: string, token: string): Promise<void>
  remove(credentialRef: string): Promise<void>
}

export interface WorkflowRunsPageResult {
  runs: WorkflowRunItem[]
  totalCount: number
  page: number
  perPage: number
}

export interface WorkflowScheduleUpdateResult {
  dryRun: boolean
  branch: string
  path: string
  fileSha: string
  beforeYaml: string
  afterYaml: string
  schedules: WorkflowScheduleEntry[]
  commitSha?: string
  htmlUrl?: string
}

export interface GitHubActionsClientBridge {
  getBootstrap(): Promise<{
    settings: ManagerSettings
    operations: OperationRecord[]
    rateLimits: RateLimitSnapshot[]
  }>
  updatePreferences(patch: {
    language?: 'zh' | 'en'
    theme?: 'system' | 'light' | 'dark'
    proxyUrl?: string
    notificationsEnabled?: boolean
    activeAccountId?: string | null
    activeRepoId?: string | null
    polling?: Partial<PollingSettings>
  }): Promise<ManagerSettings>
  addAccount(input: { token: string; apiBaseUrl?: string }): Promise<{ account: GitHubAccount; settings: ManagerSettings }>
  updateAccountToken(input: { accountId: string; token: string }): Promise<GitHubAccount>
  removeAccount(input: { accountId: string }): Promise<ManagerSettings>
  discoverRepositories(input: { accountId: string; query?: string }): Promise<DiscoveredRepository[]>
  addWatchedRepository(input: { accountId: string; fullNameOrUrl: string }): Promise<{ repo: RepositoryConfig; settings: ManagerSettings }>
  toggleWatchRepository(input: { accountId: string; repo: DiscoveredRepository; watch: boolean }): Promise<ManagerSettings>
  updateRepositoryConfig(input: { repoConfigId: string; favorite?: boolean; monitoringEnabled?: boolean }): Promise<ManagerSettings>
  getOverview(input?: { forceRefresh?: boolean }): Promise<OverviewSnapshot>
  listBranchesAndTags(input: { repoConfigId: string; query?: string }): Promise<{ defaultBranch: string; branches: string[]; tags: string[] }>
  listWorkflows(input: { repoConfigId: string; includeYamlMetadata?: boolean }): Promise<WorkflowSummary[]>
  toggleFavoriteWorkflow(input: { repoConfigId: string; workflowId: number }): Promise<ManagerSettings>
  getWorkflowSchema(input: { repoConfigId: string; workflowId: number; ref?: string }): Promise<{
    workflow: WorkflowSummary
    ref: string
    parsed: ParsedWorkflowYaml
    presets: WorkflowPreset[]
  }>
  saveWorkflowPreset(input: {
    repoConfigId: string
    workflowId: number
    name: string
    ref: string
    inputs: Record<string, string | number | boolean>
    schemaHash: string
  }): Promise<ManagerSettings>
  deleteWorkflowPreset(input: { presetId: string }): Promise<ManagerSettings>
  dispatchWorkflow(input: DispatchWorkflowRequest): Promise<DispatchWorkflowOutcome>
  setWorkflowEnabled(input: { repoConfigId: string; workflowId: number; enabled: boolean; source?: 'ui' | 'ai-tool' }): Promise<void>
  listWorkflowRuns(input: {
    repoConfigId: string
    workflowId?: number
    branch?: string
    event?: string
    status?: string
    page?: number
    perPage?: number
  }): Promise<WorkflowRunItem[]>
  listWorkflowRunsPage(input: {
    repoConfigId: string
    workflowId?: number
    branch?: string
    event?: string
    status?: string
    page?: number
    perPage?: number
  }): Promise<WorkflowRunsPageResult>
  getRunDetail(input: { repoConfigId: string; runId: number }): Promise<WorkflowRunDetail>
  cancelRun(input: { repoConfigId: string; runId: number; source?: 'ui' | 'ai-tool' }): Promise<void>
  rerunWorkflow(input: { repoConfigId: string; runId: number; failedOnly: boolean; source?: 'ui' | 'ai-tool' }): Promise<void>
  getJobLogs(input: { repoConfigId: string; runId: number; jobId: number }): Promise<JobLogResult>
  analyzeRunFailure(input: { repoConfigId: string; runId: number }): Promise<FailureAnalysisResult>
  diagnoseSchedule(input: { repoConfigId: string; workflowId: number; compareRef?: string }): Promise<ScheduleDiagnosticReport>
  updateWorkflowSchedule(input: {
    repoConfigId: string
    workflowId: number
    schedules: Array<{ cron: string; timezone?: string }>
    commitMessage?: string
    dryRun?: boolean
    source?: 'ui' | 'ai-tool'
  }): Promise<WorkflowScheduleUpdateResult>
  previewCron(input: { cron: string; timezone?: string }): Promise<CronPreviewResult>
  saveLocalSchedule(input: {
    id?: string
    name: string
    repoConfigId: string
    workflowId: number
    ref: string
    inputs?: Record<string, string | number | boolean>
    cron: string
    timezone?: string
    enabled?: boolean
  }): Promise<{ schedule: LocalDispatchSchedule; settings: ManagerSettings }>
  toggleLocalSchedule(input: { scheduleId: string; enabled: boolean }): Promise<ManagerSettings>
  deleteLocalSchedule(input: { scheduleId: string }): Promise<ManagerSettings>
  triggerLocalScheduleNow(input: { scheduleId: string }): Promise<{ outcome: DispatchWorkflowOutcome; settings: ManagerSettings }>
  listVariables(input: { repoConfigId: string }): Promise<RepositoryVariable[]>
  saveVariable(input: { repoConfigId: string; name: string; value: string; isNew: boolean }): Promise<void>
  previewBatchVariables(input: { repoConfigId: string; entries: Record<string, string> }): Promise<VariableBatchDiffItem[]>
  applyBatchVariables(input: { repoConfigId: string; entries: Record<string, string> }): Promise<VariableBatchUpdateResult>
  deleteVariable(input: { repoConfigId: string; name: string }): Promise<void>
  listSecrets(input: { repoConfigId: string }): Promise<RepositorySecret[]>
  saveSecret(input: { repoConfigId: string; name: string; plaintextValue: string }): Promise<void>
  deleteSecret(input: { repoConfigId: string; name: string }): Promise<void>
}
