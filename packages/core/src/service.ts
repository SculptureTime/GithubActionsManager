import { randomUUID } from 'node:crypto'
import type {
  AttentionItem,
  CredentialStore,
  CronPreviewResult,
  DiscoveredRepository,
  DispatchWorkflowOutcome,
  DispatchWorkflowRequest,
  FailureAnalysisResult,
  GitHubAccount,
  GitHubActionsClientBridge,
  JobLogResult,
  LocalDispatchSchedule,
  ManagerSettings,
  OperationRecord,
  OverviewSnapshot,
  ParsedWorkflowYaml,
  PollingSettings,
  RateLimitSnapshot,
  RawHttpAdapter,
  RepositoryConfig,
  RepositorySecret,
  RepositoryVariable,
  ScheduleDiagnosticReport,
  VariableBatchDiffItem,
  VariableBatchUpdateResult,
  WorkflowPreset,
  WorkflowRunDetail,
  WorkflowRunItem,
  WorkflowRunsPageResult,
  WorkflowScheduleUpdateResult,
  WorkflowSummary,
} from './types/index.ts'
import { evaluateCronSchedule } from './diagnostics/cron.ts'
import { analyzeRunFailureLogs, cleanLogText, sliceJobLogsBySteps } from './diagnostics/log-analyzer.ts'
import { runScheduleDiagnostics } from './diagnostics/schedule-doctor.ts'
import { GitHubActionsApiClient, type AccountContext } from './github/client.ts'
import { GitHubRestTransport } from './github/transport.ts'
import { parseWorkflowYaml, updateWorkflowScheduleYaml } from './github/yaml-inputs.ts'
import { isSensitiveFieldName, redactSensitiveText } from './security/sealed-box.ts'
import { LocalDataStore } from './security/storage.ts'

const MAX_RENDERED_LOG_CHARS = 500_000

/**
 * 解析用户输入的手写 "owner/repo" 或完整 GitHub URL。
 */
export function parseOwnerAndRepo(fullNameOrUrl: string): { owner: string; repo: string } {
  const trimmed = fullNameOrUrl.trim()
  let candidate = trimmed
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    const parsed = new URL(trimmed)
    candidate = parsed.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '')
  }
  const parts = candidate.split('/').filter((s) => s.length > 0)
  if (parts.length < 2 || !parts[0] || !parts[1]) {
    throw new Error(`无效的仓库标识 "${fullNameOrUrl}"，请输入 owner/repo 或完整 GitHub 仓库链接`)
  }
  return { owner: parts[0], repo: parts[1] }
}

/**
 * 跨宿主复用的 GitHub Actions 核心业务服务。
 * 不依赖任何 DSH 或 Hanako 专属 SDK，所有宿主差异由 RawHttpAdapter、CredentialStore 与 LocalDataStore 注入。
 */
export class GitHubActionsManagerService implements GitHubActionsClientBridge {
  private readonly store: LocalDataStore
  private readonly credentials: CredentialStore
  private readonly transport: GitHubRestTransport
  private readonly client: GitHubActionsApiClient
  private schedulerTimer: ReturnType<typeof setInterval> | null = null
  private readonly firedMinuteKeys = new Map<string, string>()

  constructor(options: {
    dataDir: string
    httpAdapter: RawHttpAdapter
    credentialStore: CredentialStore
  }) {
    this.store = new LocalDataStore(options.dataDir)
    this.credentials = options.credentialStore
    this.transport = new GitHubRestTransport(options.httpAdapter, options.credentialStore)
    this.client = new GitHubActionsApiClient(this.transport)
  }

  /**
   * 初始化读取插件设置、审计历史与 API 配额快照。
   */
  async getBootstrap(): Promise<{
    settings: ManagerSettings
    operations: OperationRecord[]
    rateLimits: RateLimitSnapshot[]
  }> {
    const [settings, operations] = await Promise.all([
      this.store.loadSettings(),
      this.store.loadOperations(),
    ])
    return {
      settings,
      operations,
      rateLimits: this.transport.getRateLimits(),
    }
  }

  /**
   * 更新界面语言、主题、代理、轮询间隔与当前选中的账号/仓库上下文。
   */
  async updatePreferences(patch: {
    language?: 'zh' | 'en'
    theme?: 'system' | 'light' | 'dark'
    proxyUrl?: string
    notificationsEnabled?: boolean
    activeAccountId?: string | null
    activeRepoId?: string | null
    polling?: Partial<PollingSettings>
  }): Promise<ManagerSettings> {
    return this.store.updateSettings((current) => ({
      ...current,
      language: patch.language ?? current.language,
      theme: patch.theme ?? current.theme,
      proxyUrl: patch.proxyUrl !== undefined ? patch.proxyUrl.trim() : current.proxyUrl,
      notificationsEnabled: patch.notificationsEnabled ?? current.notificationsEnabled,
      activeAccountId: patch.activeAccountId !== undefined ? patch.activeAccountId : current.activeAccountId,
      activeRepoId: patch.activeRepoId !== undefined ? patch.activeRepoId : current.activeRepoId,
      polling: {
        ...current.polling,
        ...(patch.polling ?? {}),
      },
    }))
  }

  /**
   * 验证并添加新的 GitHub 账号，Token 独立写入安全凭证库，与账号 ID 严格绑定。
   */
  async addAccount(input: { token: string; apiBaseUrl?: string }): Promise<{ account: GitHubAccount; settings: ManagerSettings }> {
    const rawToken = input.token.trim()
    if (rawToken.length === 0) {
      throw new Error('请输入有效的 GitHub Personal Access Token')
    }
    let apiBaseUrl = 'https://api.github.com'
    if (input.apiBaseUrl && input.apiBaseUrl.trim().length > 0) {
      apiBaseUrl = input.apiBaseUrl.trim().replace(/\/+$/, '')
    }
    if (!apiBaseUrl.startsWith('https://')) {
      throw new Error('GitHub API 地址必须使用 HTTPS 协议，禁止通过明文 HTTP 发送 Personal Access Token')
    }

    const initialSettings = await this.store.loadSettings()
    const profile = await this.transport.verifyTokenUser(
      rawToken,
      apiBaseUrl,
      initialSettings.polling.requestTimeoutMs,
      initialSettings.proxyUrl || undefined,
    )

    const accountHolder: { value: GitHubAccount | null } = { value: null }
    // 网络验证完成后，在串行写队列内基于最新磁盘配置合并写入，避免覆盖验证期间保存的其他配置
    const saved = await this.store.updateSettings(async (settings) => {
      const now = new Date().toISOString()
      const existingIdx = settings.accounts.findIndex(
        (acc) => acc.login.toLowerCase() === profile.login.toLowerCase() && acc.apiBaseUrl === apiBaseUrl,
      )
      let account: GitHubAccount
      if (existingIdx >= 0) {
        const prev = settings.accounts[existingIdx] as GitHubAccount
        await this.credentials.set(prev.credentialRef, rawToken)
        this.transport.clearAccountCache(prev.id)
        account = {
          ...prev,
          login: profile.login,
          name: profile.name,
          avatarUrl: profile.avatar_url,
          updatedAt: now,
        }
        settings.accounts[existingIdx] = account
      } else {
        const id = `acc-${randomUUID().slice(0, 8)}`
        const credentialRef = `gat-token-${id}`
        await this.credentials.set(credentialRef, rawToken)
        account = {
          id,
          login: profile.login,
          name: profile.name,
          avatarUrl: profile.avatar_url,
          apiBaseUrl,
          credentialRef,
          createdAt: now,
          updatedAt: now,
        }
        settings.accounts.push(account)
      }
      settings.activeAccountId = account.id
      accountHolder.value = account
      return settings
    })
    if (!accountHolder.value) {
      throw new Error('保存账号配置失败')
    }
    const finalAccount = accountHolder.value
    await this.store.appendOperation({
      operation: 'account.upsert',
      accountId: finalAccount.id,
      resource: finalAccount.login,
      source: 'ui',
      result: 'success',
    })
    return { account: finalAccount, settings: saved }
  }

  /**
   * 更新已有账号的 Personal Access Token，校验登录名一致以防串号。
   */
  async updateAccountToken(input: { accountId: string; token: string }): Promise<GitHubAccount> {
    const rawToken = input.token.trim()
    if (rawToken.length === 0) {
      throw new Error('Token 不能为空')
    }
    const initialSettings = await this.store.loadSettings()
    const initialAccount = initialSettings.accounts.find((a) => a.id === input.accountId)
    if (!initialAccount) {
      throw new Error(`未找到账号 ${input.accountId}`)
    }
    const profile = await this.transport.verifyTokenUser(
      rawToken,
      initialAccount.apiBaseUrl,
      initialSettings.polling.requestTimeoutMs,
      initialSettings.proxyUrl || undefined,
    )
    if (profile.login.toLowerCase() !== initialAccount.login.toLowerCase()) {
      throw new Error(`新 Token 所属用户为 "${profile.login}"，与当前账号 "${initialAccount.login}" 不一致，请通过新增账号添加`)
    }
    const updatedHolder: { value: GitHubAccount | null } = { value: null }
    await this.store.updateSettings(async (settings) => {
      const account = settings.accounts.find((a) => a.id === input.accountId)
      if (!account) {
        throw new Error(`未找到账号 ${input.accountId}`)
      }
      await this.credentials.set(account.credentialRef, rawToken)
      this.transport.clearAccountCache(account.id)
      account.avatarUrl = profile.avatar_url
      account.name = profile.name
      account.updatedAt = new Date().toISOString()
      updatedHolder.value = { ...account }
      return settings
    })
    if (!updatedHolder.value) {
      throw new Error(`未找到账号 ${input.accountId}`)
    }
    const finalAccount = updatedHolder.value
    await this.store.appendOperation({
      operation: 'account.token_refresh',
      accountId: finalAccount.id,
      resource: finalAccount.login,
      source: 'ui',
      result: 'success',
    })
    return finalAccount
  }

  /**
   * 移除账号并清理其绑定的安全凭证、关注仓库、预设与内存缓存。
   */
  async removeAccount(input: { accountId: string }): Promise<ManagerSettings> {
    return this.store.updateSettings(async (settings) => {
      const account = settings.accounts.find((a) => a.id === input.accountId)
      if (account) {
        await this.credentials.remove(account.credentialRef)
        this.transport.clearAccountCache(account.id)
      }
      const removedRepoIds = new Set(settings.repositories.filter((r) => r.accountId === input.accountId).map((r) => r.id))
      settings.accounts = settings.accounts.filter((a) => a.id !== input.accountId)
      settings.repositories = settings.repositories.filter((r) => r.accountId !== input.accountId)
      settings.presets = settings.presets.filter((p) => p.accountId !== input.accountId)
      settings.localSchedules = settings.localSchedules.filter((s) => !removedRepoIds.has(s.repoConfigId))
      if (settings.activeAccountId === input.accountId) {
        settings.activeAccountId = settings.accounts[0]?.id ?? null
      }
      if (settings.activeRepoId && !settings.repositories.some((r) => r.id === settings.activeRepoId)) {
        settings.activeRepoId = settings.repositories[0]?.id ?? null
      }
      return settings
    })
  }

  /**
   * 自动发现指定账号有权访问的仓库。
   */
  async discoverRepositories(input: { accountId: string; query?: string }): Promise<DiscoveredRepository[]> {
    const { ctx } = await this.resolveAccountContext(input.accountId)
    return this.client.listAccessibleRepos(ctx, input.query)
  }

  /**
   * 通过手动输入 owner/repo 或 GitHub 链接将仓库加入关注列表。
   */
  async addWatchedRepository(input: { accountId: string; fullNameOrUrl: string }): Promise<{ repo: RepositoryConfig; settings: ManagerSettings }> {
    const { owner, repo: repoName } = parseOwnerAndRepo(input.fullNameOrUrl)
    const { ctx } = await this.resolveAccountContext(input.accountId)
    const remote = await this.client.getRepository(ctx, owner, repoName)
    const configId = `${input.accountId}:${String(remote.repositoryId)}`

    const repoConfig: RepositoryConfig = {
      id: configId,
      accountId: input.accountId,
      repositoryId: remote.repositoryId,
      owner: remote.owner,
      name: remote.name,
      fullName: remote.fullName,
      defaultBranch: remote.defaultBranch,
      isPrivate: remote.isPrivate,
      isFork: remote.isFork,
      archived: remote.archived,
      htmlUrl: remote.htmlUrl,
      favorite: true,
      monitoringEnabled: true,
    }

    const saved = await this.store.updateSettings((settings) => {
      if (!settings.accounts.some((a) => a.id === input.accountId)) {
        throw new Error(`关联账号 ${input.accountId} 已被移除，已取消添加关注仓库`)
      }
      const existingIdx = settings.repositories.findIndex((r) => r.id === configId)
      if (existingIdx >= 0) {
        settings.repositories[existingIdx] = repoConfig
      } else {
        settings.repositories.push(repoConfig)
      }
      settings.activeRepoId = repoConfig.id
      return settings
    })
    return { repo: repoConfig, settings: saved }
  }

  /**
   * 在仓库发现列表中一键勾选或取消关注仓库。
   */
  async toggleWatchRepository(input: { accountId: string; repo: DiscoveredRepository; watch: boolean }): Promise<ManagerSettings> {
    const configId = `${input.accountId}:${String(input.repo.repositoryId)}`
    return this.store.updateSettings((settings) => {
      if (input.watch) {
        const exists = settings.repositories.some((r) => r.id === configId)
        if (!exists) {
          settings.repositories.push({
            id: configId,
            accountId: input.accountId,
            repositoryId: input.repo.repositoryId,
            owner: input.repo.owner,
            name: input.repo.name,
            fullName: input.repo.fullName,
            defaultBranch: input.repo.defaultBranch,
            isPrivate: input.repo.isPrivate,
            isFork: input.repo.isFork,
            archived: input.repo.archived,
            htmlUrl: input.repo.htmlUrl,
            favorite: true,
            monitoringEnabled: true,
          })
        }
        if (!settings.activeRepoId) {
          settings.activeRepoId = configId
        }
      } else {
        settings.repositories = settings.repositories.filter((r) => r.id !== configId)
        settings.localSchedules = settings.localSchedules.filter((s) => s.repoConfigId !== configId)
        if (settings.activeRepoId === configId) {
          settings.activeRepoId = settings.repositories[0]?.id ?? null
        }
      }
      return settings
    })
  }

  /**
   * 修改已关注仓库的收藏置顶或监控开关。
   */
  async updateRepositoryConfig(input: { repoConfigId: string; favorite?: boolean; monitoringEnabled?: boolean }): Promise<ManagerSettings> {
    return this.store.updateSettings((settings) => {
      const target = settings.repositories.find((r) => r.id === input.repoConfigId)
      if (!target) {
        throw new Error(`未找到关注仓库 ${input.repoConfigId}`)
      }
      if (input.favorite !== undefined) {
        target.favorite = input.favorite
      }
      if (input.monitoringEnabled !== undefined) {
        target.monitoringEnabled = input.monitoringEnabled
      }
      return settings
    })
  }

  /**
   * 仅汇总已加入关注列表的仓库执行状态，避免对账号下数百个无关仓库发起请求。
   */
  async getOverview(input?: { forceRefresh?: boolean }): Promise<OverviewSnapshot> {
    const settings = await this.store.loadSettings()
    const watched = settings.repositories.filter((r) => r.monitoringEnabled)
    const todayStartMs = new Date().setHours(0, 0, 0, 0)

    let runningCount = 0
    let todaySuccessCount = 0
    let todayFailureCount = 0
    const attentionItems: AttentionItem[] = []
    const recentRuns: Array<WorkflowRunItem & { repositoryFullName: string; repoConfigId: string }> = []
    const repoStatuses: OverviewSnapshot['repoStatuses'] = []

    await Promise.all(
      watched.map(async (repo) => {
        const account = settings.accounts.find((a) => a.id === repo.accountId)
        if (!account) {
          return
        }
        const ctx: AccountContext = {
          account,
          timeoutMs: settings.polling.requestTimeoutMs,
          proxyUrl: settings.proxyUrl || undefined,
        }
        try {
          const [runs, workflows] = await Promise.all([
            this.client.listWorkflowRuns(ctx, repo.owner, repo.name, {
              perPage: 15,
              bypassCache: input?.forceRefresh === true,
            }),
            this.client.listWorkflows(ctx, repo.owner, repo.name),
          ])

          let repoRunning = 0
          for (const run of runs) {
            if (run.normalizedState === 'in_progress' || run.normalizedState === 'queued' || run.normalizedState === 'pending' || run.normalizedState === 'waiting') {
              runningCount += 1
              repoRunning += 1
            }
            const createdMs = Date.parse(run.createdAt)
            if (!Number.isNaN(createdMs) && createdMs >= todayStartMs) {
              if (run.normalizedState === 'success') {
                todaySuccessCount += 1
              } else if (run.normalizedState === 'failure' || run.normalizedState === 'timed_out') {
                todayFailureCount += 1
              }
            }
            recentRuns.push({
              ...run,
              repositoryFullName: repo.fullName,
              repoConfigId: repo.id,
            })
          }

          const latestFailure = runs.find((r) => r.normalizedState === 'failure' || r.normalizedState === 'timed_out')
          if (latestFailure && runs[0]?.id === latestFailure.id) {
            attentionItems.push({
              id: `fail-${repo.id}-${String(latestFailure.id)}`,
              kind: 'failed_run',
              repositoryId: repo.id,
              repositoryFullName: repo.fullName,
              workflowId: latestFailure.workflowId,
              workflowName: latestFailure.name,
              runId: latestFailure.id,
              title: `${repo.fullName} · ${latestFailure.name}`,
              detail: `最近一次运行 #${String(latestFailure.runNumber)} 执行失败（分支 ${latestFailure.headBranch}）`,
              timestamp: latestFailure.updatedAt,
            })
          }

          for (const wf of workflows) {
            if (wf.state === 'disabled_inactivity') {
              attentionItems.push({
                id: `inact-${repo.id}-${String(wf.id)}`,
                kind: 'disabled_inactivity',
                repositoryId: repo.id,
                repositoryFullName: repo.fullName,
                workflowId: wf.id,
                workflowName: wf.name,
                title: `${repo.fullName} · ${wf.name}`,
                detail: '因 60 天无仓库活动已被 GitHub 自动停用定时调度',
                timestamp: wf.updatedAt,
              })
            }
          }

          repoStatuses.push({
            repo,
            latestRun: runs[0] ?? null,
            runningCount: repoRunning,
          })
        } catch (error) {
          let errMsg = String(error)
          if (error instanceof Error) {
            errMsg = error.message
          }
          repoStatuses.push({
            repo,
            latestRun: null,
            runningCount: 0,
            error: redactSensitiveText(errMsg),
          })
        }
      }),
    )

    recentRuns.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    repoStatuses.sort((a, b) => Number(b.repo.favorite) - Number(a.repo.favorite))

    return {
      watchedRepoCount: watched.length,
      runningCount,
      todaySuccessCount,
      todayFailureCount,
      attentionItems: attentionItems.slice(0, 50),
      recentRuns: recentRuns.slice(0, 60),
      repoStatuses,
      rateLimits: this.transport.getRateLimits(),
      fetchedAt: new Date().toISOString(),
    }
  }

  /**
   * 获取指定关注仓库的分支与 Tag 列表。
   */
  async listBranchesAndTags(input: { repoConfigId: string; query?: string }): Promise<{ defaultBranch: string; branches: string[]; tags: string[] }> {
    const { repo, ctx } = await this.resolveRepoContext(input.repoConfigId)
    const { branches, tags } = await this.client.listBranchesAndTags(ctx, repo.owner, repo.name)
    if (!branches.includes(repo.defaultBranch)) {
      branches.unshift(repo.defaultBranch)
    }
    if (input.query && input.query.trim().length > 0) {
      const kw = input.query.trim().toLowerCase()
      return {
        defaultBranch: repo.defaultBranch,
        branches: branches.filter((b) => b.toLowerCase().includes(kw)),
        tags: tags.filter((t) => t.toLowerCase().includes(kw)),
      }
    }
    return {
      defaultBranch: repo.defaultBranch,
      branches,
      tags,
    }
  }

  /**
   * 获取指定仓库下的所有工作流，并附带最新运行状态与默认分支触发器摘要。
   */
  async listWorkflows(input: { repoConfigId: string; includeYamlMetadata?: boolean }): Promise<WorkflowSummary[]> {
    const { settings, repo, ctx } = await this.resolveRepoContext(input.repoConfigId)
    const [workflows, recentRuns] = await Promise.all([
      this.client.listWorkflows(ctx, repo.owner, repo.name),
      this.client.listWorkflowRuns(ctx, repo.owner, repo.name, { perPage: 40 }),
    ])

    const latestByWorkflow = new Map<number, WorkflowRunItem>()
    for (const run of recentRuns) {
      if (!latestByWorkflow.has(run.workflowId)) {
        latestByWorkflow.set(run.workflowId, run)
      }
    }

    const enriched = await Promise.all(
      workflows.map(async (wf) => {
        const favKey = `${repo.id}:${String(wf.id)}`
        const base: WorkflowSummary = {
          ...wf,
          favorite: settings.favoriteWorkflowKeys.includes(favKey),
          latestRun: latestByWorkflow.get(wf.id) ?? null,
        }
        if (input.includeYamlMetadata === false) {
          return base
        }
        try {
          const yamlText = await this.client.getWorkflowYamlText(ctx, repo.owner, repo.name, wf.path, repo.defaultBranch)
          const parsed = parseWorkflowYaml(yamlText)
          return {
            ...base,
            hasWorkflowDispatch: parsed.hasWorkflowDispatch,
            schedules: parsed.schedules,
            triggers: parsed.triggers,
          }
        } catch {
          return base
        }
      }),
    )

    enriched.sort((a, b) => Number(Boolean(b.favorite)) - Number(Boolean(a.favorite)))
    return enriched
  }

  /**
   * 收藏或取消收藏某个工作流。
   */
  async toggleFavoriteWorkflow(input: { repoConfigId: string; workflowId: number }): Promise<ManagerSettings> {
    const key = `${input.repoConfigId}:${String(input.workflowId)}`
    return this.store.updateSettings((settings) => {
      if (settings.favoriteWorkflowKeys.includes(key)) {
        settings.favoriteWorkflowKeys = settings.favoriteWorkflowKeys.filter((k) => k !== key)
      } else {
        settings.favoriteWorkflowKeys.push(key)
      }
      return settings
    })
  }

  /**
   * 按选定分支读取并解析工作流 YAML 的动态 Inputs Schema 及匹配的本地运行预设。
   */
  async getWorkflowSchema(input: { repoConfigId: string; workflowId: number; ref?: string }): Promise<{
    workflow: WorkflowSummary
    ref: string
    parsed: ParsedWorkflowYaml
    presets: WorkflowPreset[]
  }> {
    const { settings, repo, ctx } = await this.resolveRepoContext(input.repoConfigId)
    const workflow = await this.client.getWorkflow(ctx, repo.owner, repo.name, input.workflowId)
    const targetRef = (input.ref && input.ref.trim().length > 0) ? input.ref.trim() : repo.defaultBranch
    const yamlText = await this.client.getWorkflowYamlText(ctx, repo.owner, repo.name, workflow.path, targetRef)
    const parsed = parseWorkflowYaml(yamlText)
    const presets = settings.presets.filter(
      (p) => p.accountId === repo.accountId && p.repositoryId === repo.repositoryId && p.workflowId === workflow.id,
    )
    return { workflow, ref: targetRef, parsed, presets }
  }

  /**
   * 保存工作流非敏感常用参数预设。
   */
  async saveWorkflowPreset(input: {
    repoConfigId: string
    workflowId: number
    name: string
    ref: string
    inputs: Record<string, string | number | boolean>
    schemaHash: string
  }): Promise<ManagerSettings> {
    for (const key of Object.keys(input.inputs)) {
      if (isSensitiveFieldName(key)) {
        throw new Error(`参数 "${key}" 疑似包含敏感凭证或密钥名称，运行模板禁止持久化保存敏感字段`)
      }
    }
    const { repo } = await this.resolveRepoContext(input.repoConfigId)
    const preset: WorkflowPreset = {
      id: `preset-${randomUUID().slice(0, 8)}`,
      name: input.name.trim() || `${input.ref} 预设`,
      accountId: repo.accountId,
      repositoryId: repo.repositoryId,
      workflowId: input.workflowId,
      ref: input.ref.trim(),
      inputs: input.inputs,
      schemaHash: input.schemaHash,
      updatedAt: new Date().toISOString(),
    }
    return this.store.updateSettings((settings) => {
      settings.presets.push(preset)
      return settings
    })
  }

  /**
   * 删除本地运行预设。
   */
  async deleteWorkflowPreset(input: { presetId: string }): Promise<ManagerSettings> {
    return this.store.updateSettings((settings) => {
      settings.presets = settings.presets.filter((p) => p.id !== input.presetId)
      return settings
    })
  }

  /**
   * 触发前校验目标分支上的最新 Inputs Schema，再执行 workflow_dispatch 并记录操作审计。
   */
  async dispatchWorkflow(input: DispatchWorkflowRequest): Promise<DispatchWorkflowOutcome> {
    const { repo, ctx } = await this.resolveRepoContext(input.repoConfigId)
    const workflow = await this.client.getWorkflow(ctx, repo.owner, repo.name, input.workflowId)
    const yamlText = await this.client.getWorkflowYamlText(ctx, repo.owner, repo.name, workflow.path, input.ref)
    const parsed = parseWorkflowYaml(yamlText)

    if (!parsed.hasWorkflowDispatch) {
      throw new Error(`分支 "${input.ref}" 下的工作流 "${workflow.name}" 未配置 workflow_dispatch，不支持手动触发`)
    }
    if (input.expectedSchemaHash && input.expectedSchemaHash !== parsed.schemaHash) {
      throw new Error(`分支 "${input.ref}" 上的工作流参数定义已发生变更，请刷新参数表单后重新确认提交`)
    }

    for (const def of parsed.inputs) {
      const provided = input.inputs[def.name]
      if (def.required && (provided === undefined || provided === '')) {
        if (def.defaultValue === undefined || def.defaultValue === '') {
          throw new Error(`必填参数 "${def.name}" 不能为空`)
        }
      }
      if (def.type === 'choice' && provided !== undefined && def.options && def.options.length > 0) {
        if (!def.options.includes(String(provided))) {
          throw new Error(`参数 "${def.name}" 的值 "${String(provided)}" 不在允许的选项列表中`)
        }
      }
    }

    const source = input.source ?? 'ui'
    try {
      const outcome = await this.client.dispatchWorkflow(ctx, repo.owner, repo.name, input.workflowId, input.ref, input.inputs)
      let auditResult: OperationRecord['result'] = 'success'
      if (outcome.status === 'unknown_timeout') {
        auditResult = 'unknown'
      }
      await this.store.appendOperation({
        operation: 'workflow.dispatch',
        accountId: repo.accountId,
        repository: repo.fullName,
        resource: `${workflow.name}@${input.ref}`,
        source,
        result: auditResult,
        detail: outcome.workflowRunId ? `Run ID #${String(outcome.workflowRunId)}` : outcome.status,
      })
      return outcome
    } catch (error) {
      await this.store.appendOperation({
        operation: 'workflow.dispatch',
        accountId: repo.accountId,
        repository: repo.fullName,
        resource: `${workflow.name}@${input.ref}`,
        source,
        result: 'failure',
        detail: error instanceof Error ? error.message : String(error),
      })
      throw error
    }
  }

  /**
   * 启用或禁用指定工作流并写入操作审计。
   */
  async setWorkflowEnabled(input: { repoConfigId: string; workflowId: number; enabled: boolean; source?: 'ui' | 'ai-tool' }): Promise<void> {
    const { repo, ctx } = await this.resolveRepoContext(input.repoConfigId)
    const opName = input.enabled ? 'workflow.enable' : 'workflow.disable'
    const source = input.source ?? 'ui'
    try {
      await this.client.setWorkflowEnabled(ctx, repo.owner, repo.name, input.workflowId, input.enabled)
      await this.store.appendOperation({
        operation: opName,
        accountId: repo.accountId,
        repository: repo.fullName,
        resource: `workflow:${String(input.workflowId)}`,
        source,
        result: 'success',
      })
    } catch (error) {
      await this.store.appendOperation({
        operation: opName,
        accountId: repo.accountId,
        repository: repo.fullName,
        resource: `workflow:${String(input.workflowId)}`,
        source,
        result: 'failure',
        detail: error instanceof Error ? error.message : String(error),
      })
      throw error
    }
  }

  /**
   * 查询指定仓库的工作流运行列表。
   */
  async listWorkflowRuns(input: {
    repoConfigId: string
    workflowId?: number
    branch?: string
    event?: string
    status?: string
    page?: number
    perPage?: number
  }): Promise<WorkflowRunItem[]> {
    const { repo, ctx } = await this.resolveRepoContext(input.repoConfigId)
    return this.client.listWorkflowRuns(ctx, repo.owner, repo.name, {
      workflowId: input.workflowId,
      branch: input.branch,
      event: input.event,
      status: input.status,
      page: input.page,
      perPage: input.perPage,
    })
  }

  /**
   * 分页查询指定仓库的工作流运行列表（含总条数 totalCount）。
   */
  async listWorkflowRunsPage(input: {
    repoConfigId: string
    workflowId?: number
    branch?: string
    event?: string
    status?: string
    page?: number
    perPage?: number
  }): Promise<WorkflowRunsPageResult> {
    const { repo, ctx } = await this.resolveRepoContext(input.repoConfigId)
    return this.client.listWorkflowRunsPage(ctx, repo.owner, repo.name, {
      workflowId: input.workflowId,
      branch: input.branch,
      event: input.event,
      status: input.status,
      page: input.page,
      perPage: input.perPage,
    })
  }

  /**
   * 查询单次运行记录及其按当前 run_attempt 匹配的 Jobs / Steps 树。
   */
  async getRunDetail(input: { repoConfigId: string; runId: number }): Promise<WorkflowRunDetail> {
    const { repo, ctx } = await this.resolveRepoContext(input.repoConfigId)
    const run = await this.client.getWorkflowRun(ctx, repo.owner, repo.name, input.runId)
    const jobs = await this.client.listRunJobs(ctx, repo.owner, repo.name, run.id, run.runAttempt)
    return { run, jobs }
  }

  /**
   * 取消正在执行或排队的运行任务。
   */
  async cancelRun(input: { repoConfigId: string; runId: number; source?: 'ui' | 'ai-tool' }): Promise<void> {
    const { repo, ctx } = await this.resolveRepoContext(input.repoConfigId)
    const source = input.source ?? 'ui'
    try {
      await this.client.cancelRun(ctx, repo.owner, repo.name, input.runId)
      await this.store.appendOperation({
        operation: 'run.cancel',
        accountId: repo.accountId,
        repository: repo.fullName,
        resource: `run:${String(input.runId)}`,
        source,
        result: 'success',
      })
    } catch (error) {
      await this.store.appendOperation({
        operation: 'run.cancel',
        accountId: repo.accountId,
        repository: repo.fullName,
        resource: `run:${String(input.runId)}`,
        source,
        result: 'failure',
        detail: error instanceof Error ? error.message : String(error),
      })
      throw error
    }
  }

  /**
   * 重跑全部任务或仅重跑失败 Jobs。
   */
  async rerunWorkflow(input: { repoConfigId: string; runId: number; failedOnly: boolean; source?: 'ui' | 'ai-tool' }): Promise<void> {
    const { repo, ctx } = await this.resolveRepoContext(input.repoConfigId)
    const source = input.source ?? 'ui'
    const opName = input.failedOnly ? 'run.rerun_failed' : 'run.rerun_all'
    try {
      await this.client.rerunWorkflow(ctx, repo.owner, repo.name, input.runId, input.failedOnly)
      await this.store.appendOperation({
        operation: opName,
        accountId: repo.accountId,
        repository: repo.fullName,
        resource: `run:${String(input.runId)}`,
        source,
        result: 'success',
      })
    } catch (error) {
      await this.store.appendOperation({
        operation: opName,
        accountId: repo.accountId,
        repository: repo.fullName,
        resource: `run:${String(input.runId)}`,
        source,
        result: 'failure',
        detail: error instanceof Error ? error.message : String(error),
      })
      throw error
    }
  }

  /**
   * 获取指定 Job 的日志并在本地切分出各 Step 日志与脱敏副本。
   */
  async getJobLogs(input: { repoConfigId: string; runId: number; jobId: number }): Promise<JobLogResult> {
    const { repo, ctx } = await this.resolveRepoContext(input.repoConfigId)
    const run = await this.client.getWorkflowRun(ctx, repo.owner, repo.name, input.runId)
    const jobs = await this.client.listRunJobs(ctx, repo.owner, repo.name, run.id, run.runAttempt)
    const job = jobs.find((j) => j.id === input.jobId)
    if (!job) {
      throw new Error(`在运行 #${String(input.runId)}（第 ${String(run.runAttempt)} 次尝试）中未找到 Job ${String(input.jobId)}`)
    }

    const downloaded = await this.client.downloadJobLogText(ctx, repo.owner, repo.name, job.id)
    if (!downloaded.archived) {
      let pendingMsg = '日志暂未归档（Job 执行结束后由 GitHub 生成完整日志归档）'
      if (job.status === 'completed') {
        pendingMsg = 'GitHub 返回 404：该 Job 可能在分配 Runner 前失败或日志已超过保留期过期'
      }
      return {
        jobId: job.id,
        jobName: job.name,
        archived: false,
        message: pendingMsg,
        rawText: '',
        redactedText: '',
        truncated: false,
        stepSlices: sliceJobLogsBySteps('', job.steps),
      }
    }

    const cleaned = cleanLogText(downloaded.text)
    const truncated = cleaned.length > MAX_RENDERED_LOG_CHARS
    const bounded = truncated ? cleaned.slice(cleaned.length - MAX_RENDERED_LOG_CHARS) : cleaned
    const redactedText = redactSensitiveText(bounded)
    const stepSlices = sliceJobLogsBySteps(bounded, job.steps)

    return {
      jobId: job.id,
      jobName: job.name,
      archived: true,
      rawText: redactedText,
      redactedText,
      truncated,
      stepSlices,
    }
  }

  /**
   * 自动拉取单次失败运行中所有失败 Job 的日志，完成脱敏、步骤切片及根因诊断提取。
   */
  async analyzeRunFailure(input: { repoConfigId: string; runId: number }): Promise<FailureAnalysisResult> {
    const { repo, ctx } = await this.resolveRepoContext(input.repoConfigId)
    const run = await this.client.getWorkflowRun(ctx, repo.owner, repo.name, input.runId)
    const jobs = await this.client.listRunJobs(ctx, repo.owner, repo.name, run.id, run.runAttempt)
    const failedJobs = jobs.filter((j) => j.normalizedState === 'failure' || j.normalizedState === 'timed_out').slice(0, 4)

    const rawLogsByJobId: Record<number, string> = {}
    await Promise.all(
      failedJobs.map(async (job) => {
        const res = await this.client.downloadJobLogText(ctx, repo.owner, repo.name, job.id)
        if (res.archived) {
          rawLogsByJobId[job.id] = res.text
        }
      }),
    )

    return analyzeRunFailureLogs(run, jobs, rawLogsByJobId)
  }

  /**
   * 对指定工作流执行 7 步定时任务（on.schedule）完整诊断。
   */
  async diagnoseSchedule(input: { repoConfigId: string; workflowId: number; compareRef?: string }): Promise<ScheduleDiagnosticReport> {
    const { repo, ctx } = await this.resolveRepoContext(input.repoConfigId)
    return runScheduleDiagnostics({
      client: this.client,
      accountCtx: ctx,
      repoConfig: repo,
      workflowId: input.workflowId,
      compareRef: input.compareRef,
    })
  }

  /**
   * 预览或提交修改工作流默认分支 YAML 中的 on.schedule（Cron 表达式与 IANA 时区）。
   */
  async updateWorkflowSchedule(input: {
    repoConfigId: string
    workflowId: number
    schedules: Array<{ cron: string; timezone?: string }>
    commitMessage?: string
    dryRun?: boolean
    source?: 'ui' | 'ai-tool'
  }): Promise<WorkflowScheduleUpdateResult> {
    const { repo, ctx } = await this.resolveRepoContext(input.repoConfigId)
    const workflow = await this.client.getWorkflow(ctx, repo.owner, repo.name, input.workflowId)
    const branch = repo.defaultBranch
    const file = await this.client.getWorkflowFileWithSha(ctx, repo.owner, repo.name, workflow.path, branch)
    const afterYaml = updateWorkflowScheduleYaml(file.content, input.schedules)
    const parsedAfter = parseWorkflowYaml(afterYaml)

    if (input.dryRun === true) {
      return {
        dryRun: true,
        branch,
        path: workflow.path,
        fileSha: file.sha,
        beforeYaml: file.content,
        afterYaml,
        schedules: parsedAfter.schedules,
      }
    }

    const source = input.source ?? 'ui'
    let commitMessage = `chore: update schedule cron for ${workflow.name}`
    if (typeof input.commitMessage === 'string' && input.commitMessage.trim().length > 0) {
      commitMessage = input.commitMessage.trim()
    }
    try {
      const committed = await this.client.updateWorkflowFile(
        ctx,
        repo.owner,
        repo.name,
        workflow.path,
        branch,
        afterYaml,
        file.sha,
        commitMessage,
      )
      const summary = parsedAfter.schedules.map((s) => `${s.cron} [${s.timezone}]`).join('; ') || '已移除定时调度'
      await this.store.appendOperation({
        operation: 'workflow.schedule_update',
        accountId: ctx.account.id,
        repository: repo.fullName,
        resource: `${workflow.name} (${workflow.path})`,
        source,
        result: 'success',
        detail: `${summary} · commit ${committed.commitSha.slice(0, 7)}`,
      })
      return {
        dryRun: false,
        branch,
        path: workflow.path,
        fileSha: file.sha,
        beforeYaml: file.content,
        afterYaml,
        schedules: parsedAfter.schedules,
        commitSha: committed.commitSha,
        htmlUrl: committed.htmlUrl,
      }
    } catch (error) {
      await this.store.appendOperation({
        operation: 'workflow.schedule_update',
        accountId: ctx.account.id,
        repository: repo.fullName,
        resource: `${workflow.name} (${workflow.path})`,
        source,
        result: 'failure',
        detail: redactSensitiveText(error instanceof Error ? error.message : String(error)),
      })
      throw error
    }
  }

  /**
   * 预览任意 5 段 Cron 与 IANA 时区的未来触发时间及拥堵警告。
   */
  async previewCron(input: { cron: string; timezone?: string }): Promise<CronPreviewResult> {
    return evaluateCronSchedule(input.cron, input.timezone ?? 'UTC', new Date(), 5)
  }

  /**
   * 启动本地定时调度器：每 30 秒检查一次已启用的本地调度规则，命中分钟点后通过 workflow_dispatch API 触发。
   */
  startLocalScheduler(): void {
    if (this.schedulerTimer !== null) {
      return
    }
    this.schedulerTimer = setInterval(() => {
      void this.runLocalSchedulerTick().catch(() => undefined)
    }, 30_000)
    if (typeof this.schedulerTimer.unref === 'function') {
      this.schedulerTimer.unref()
    }
  }

  /**
   * 停止本地定时调度器并释放定时器句柄。
   */
  stopLocalScheduler(): void {
    if (this.schedulerTimer !== null) {
      clearInterval(this.schedulerTimer)
      this.schedulerTimer = null
    }
  }

  /**
   * 执行单次本地调度分钟级扫描，命中则调用 workflow_dispatch 触发并持久化触发结果。
   */
  async runLocalSchedulerTick(now: Date = new Date()): Promise<number> {
    const settings = await this.store.loadSettings()
    const enabledItems = settings.localSchedules.filter((item) => item.enabled)
    if (enabledItems.length === 0) {
      return 0
    }

    const minuteStartMs = Math.floor(now.getTime() / 60000) * 60000
    const minuteIso = new Date(minuteStartMs).toISOString()
    const probeBefore = new Date(minuteStartMs - 1000)
    let triggeredCount = 0

    for (const sched of enabledItems) {
      if (this.firedMinuteKeys.get(sched.id) === minuteIso) {
        continue
      }
      if (sched.lastTriggeredAt && sched.lastTriggeredAt.slice(0, 16) === minuteIso.slice(0, 16)) {
        this.firedMinuteKeys.set(sched.id, minuteIso)
        continue
      }
      const preview = evaluateCronSchedule(sched.cron, sched.timezone, probeBefore, 1)
      if (!preview.valid || preview.nextRunsIso[0] !== minuteIso) {
        continue
      }
      this.firedMinuteKeys.set(sched.id, minuteIso)
      try {
        const execRes = await this.executeLocalSchedule(sched.id, now)
        if (execRes.outcome.status !== 'unknown_timeout') {
          triggeredCount += 1
        }
      } catch {
        // 单条调度异常已记录到该条规则的 lastError 与审计日志，不阻塞其他调度规则
      }
    }
    return triggeredCount
  }

  /**
   * 新增或更新本地 workflow_dispatch 定时触发规则。
   */
  async saveLocalSchedule(input: {
    id?: string
    name: string
    repoConfigId: string
    workflowId: number
    ref: string
    inputs?: Record<string, string | number | boolean>
    cron: string
    timezone?: string
    enabled?: boolean
  }): Promise<{ schedule: LocalDispatchSchedule; settings: ManagerSettings }> {
    const cron = input.cron.trim()
    const timezone = (input.timezone ?? 'Asia/Shanghai').trim() || 'UTC'
    const preview = evaluateCronSchedule(cron, timezone, new Date(), 1)
    if (!preview.valid) {
      throw new Error(`本地定时 Cron 配置无效：${preview.error ?? '语法错误'}`)
    }

    const { repo, ctx } = await this.resolveRepoContext(input.repoConfigId)
    const workflow = await this.client.getWorkflow(ctx, repo.owner, repo.name, input.workflowId)
    const ref = input.ref.trim() || repo.defaultBranch
    const safeInputs: Record<string, string | number | boolean> = {}
    for (const [k, v] of Object.entries(input.inputs ?? {})) {
      if (!isSensitiveFieldName(k)) {
        safeInputs[k] = v
      }
    }

    // 保存前校验目标分支 YAML 是否声明了 workflow_dispatch，以及全部输入参数是否合法，避免保存必然失败的配置
    const yamlText = await this.client.getWorkflowYamlText(ctx, repo.owner, repo.name, workflow.path, ref)
    const parsed = parseWorkflowYaml(yamlText)
    if (!parsed.hasWorkflowDispatch) {
      throw new Error(`工作流 "${workflow.name}" 在分支 "${ref}" 上未声明 on.workflow_dispatch，无法通过本地定时触发`)
    }
    const definedInputNames = new Set(parsed.inputs.map((item) => item.name))
    for (const key of Object.keys(safeInputs)) {
      if (!definedInputNames.has(key)) {
        throw new Error(`工作流 "${workflow.name}" 未声明参数 "${key}"，请移除多余参数`)
      }
    }
    for (const def of parsed.inputs) {
      const provided = safeInputs[def.name]
      const isBlank = provided === undefined || (typeof provided === 'string' && provided.trim().length === 0)
      if (def.required && isBlank) {
        if (def.defaultValue === undefined || def.defaultValue === '') {
          throw new Error(`工作流 "${workflow.name}" 缺少必填参数 "${def.name}"，请填写后再保存本地定时任务`)
        }
      }
      if (!isBlank) {
        if (def.type === 'choice' && def.options && def.options.length > 0) {
          if (!def.options.includes(String(provided))) {
            throw new Error(`参数 "${def.name}" 的值 "${String(provided)}" 不在允许的选项列表 [${def.options.join(', ')}] 中`)
          }
        } else if (def.type === 'number') {
          const numVal = typeof provided === 'number' ? provided : Number(provided)
          if (!Number.isFinite(numVal)) {
            throw new Error(`参数 "${def.name}" 必须为有效数字`)
          }
        } else if (def.type === 'boolean') {
          if (typeof provided !== 'boolean' && provided !== 'true' && provided !== 'false') {
            throw new Error(`参数 "${def.name}" 必须为布尔值`)
          }
        }
      }
    }

    const scheduleHolder: { value: LocalDispatchSchedule | null } = { value: null }
    const saved = await this.store.updateSettings((settings) => {
      // 并发防呆：网络校验期间若账号或关注仓库已被移除，拒绝写入孤立的定时任务
      if (!settings.accounts.some((a) => a.id === repo.accountId) || !settings.repositories.some((r) => r.id === repo.id)) {
        throw new Error('关联账号或关注仓库已被移除，已取消保存本地定时任务')
      }
      const now = new Date().toISOString()
      let schedule: LocalDispatchSchedule
      const existingIdx = input.id ? settings.localSchedules.findIndex((s) => s.id === input.id) : -1
      if (existingIdx >= 0) {
        const prev = settings.localSchedules[existingIdx] as LocalDispatchSchedule
        schedule = {
          ...prev,
          name: input.name.trim() || workflow.name,
          repoConfigId: repo.id,
          workflowId: workflow.id,
          workflowName: workflow.name,
          ref,
          inputs: safeInputs,
          cron,
          timezone,
          enabled: input.enabled ?? prev.enabled,
          updatedAt: now,
        }
        settings.localSchedules[existingIdx] = schedule
      } else {
        schedule = {
          id: `lsched-${randomUUID().slice(0, 8)}`,
          name: input.name.trim() || workflow.name,
          repoConfigId: repo.id,
          workflowId: workflow.id,
          workflowName: workflow.name,
          ref,
          inputs: safeInputs,
          cron,
          timezone,
          enabled: input.enabled ?? true,
          createdAt: now,
          updatedAt: now,
        }
        settings.localSchedules.push(schedule)
      }
      scheduleHolder.value = schedule
      return settings
    })
    if (!scheduleHolder.value) {
      throw new Error('保存本地定时任务失败')
    }
    const finalSchedule = scheduleHolder.value
    await this.store.appendOperation({
      operation: 'local_schedule.save',
      accountId: ctx.account.id,
      repository: repo.fullName,
      resource: `${finalSchedule.name} (${finalSchedule.cron} [${finalSchedule.timezone}])`,
      source: 'ui',
      result: 'success',
    })
    return { schedule: finalSchedule, settings: saved }
  }

  /**
   * 启用或暂停指定本地定时触发规则。
   */
  async toggleLocalSchedule(input: { scheduleId: string; enabled: boolean }): Promise<ManagerSettings> {
    return this.store.updateSettings((settings) => {
      const target = settings.localSchedules.find((s) => s.id === input.scheduleId)
      if (!target) {
        throw new Error(`未找到本地定时规则 ${input.scheduleId}`)
      }
      target.enabled = input.enabled
      target.updatedAt = new Date().toISOString()
      return settings
    })
  }

  /**
   * 删除指定本地定时触发规则。
   */
  async deleteLocalSchedule(input: { scheduleId: string }): Promise<ManagerSettings> {
    this.firedMinuteKeys.delete(input.scheduleId)
    return this.store.updateSettings((settings) => {
      settings.localSchedules = settings.localSchedules.filter((s) => s.id !== input.scheduleId)
      return settings
    })
  }

  /**
   * 立即试跑一次本地定时触发规则（调用 workflow_dispatch）。
   */
  async triggerLocalScheduleNow(input: { scheduleId: string }): Promise<{ outcome: DispatchWorkflowOutcome; settings: ManagerSettings }> {
    return this.executeLocalSchedule(input.scheduleId, new Date())
  }

  /**
   * 执行单条本地定时触发并更新其上次运行状态与审计记录。
   */
  private async executeLocalSchedule(scheduleId: string, now: Date): Promise<{ outcome: DispatchWorkflowOutcome; settings: ManagerSettings }> {
    const settings = await this.store.loadSettings()
    const target = settings.localSchedules.find((s) => s.id === scheduleId)
    if (!target) {
      throw new Error(`未找到本地定时规则 ${scheduleId}`)
    }
    try {
      const outcome = await this.dispatchWorkflow({
        repoConfigId: target.repoConfigId,
        workflowId: target.workflowId,
        ref: target.ref,
        inputs: target.inputs,
        source: 'ui',
      })
      const saved = await this.store.updateSettings((fresh) => {
        const item = fresh.localSchedules.find((s) => s.id === scheduleId)
        if (item) {
          item.lastTriggeredAt = now.toISOString()
          if (outcome.status === 'unknown_timeout') {
            item.lastRunId = undefined
            item.lastRunUrl = undefined
            item.lastError = outcome.message
          } else {
            item.lastRunId = outcome.workflowRunId
            item.lastRunUrl = outcome.htmlUrl
            item.lastError = undefined
          }
          item.updatedAt = now.toISOString()
        }
        return fresh
      })
      return { outcome, settings: saved }
    } catch (error) {
      const errMsg = redactSensitiveText(error instanceof Error ? error.message : String(error))
      await this.store.updateSettings((fresh) => {
        const item = fresh.localSchedules.find((s) => s.id === scheduleId)
        if (item) {
          item.lastTriggeredAt = now.toISOString()
          item.lastError = errMsg
          item.updatedAt = now.toISOString()
        }
        return fresh
      })
      throw error
    }
  }

  /**
   * 查询仓库级 Variables。
   */
  async listVariables(input: { repoConfigId: string }): Promise<RepositoryVariable[]> {
    const { repo, ctx } = await this.resolveRepoContext(input.repoConfigId)
    return this.client.listVariables(ctx, repo.owner, repo.name)
  }

  /**
   * 创建或更新单个仓库级 Variable 并记录审计。
   */
  async saveVariable(input: { repoConfigId: string; name: string; value: string; isNew: boolean }): Promise<void> {
    const { repo, ctx } = await this.resolveRepoContext(input.repoConfigId)
    const varName = input.name.trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(varName) || varName.toUpperCase().startsWith('GITHUB_')) {
      throw new Error(`不合法的 Variable 名称 "${varName}"（仅允许字母、数字、下划线且不得以 GITHUB_ 开头）`)
    }
    const opName = input.isNew ? 'variable.create' : 'variable.update'
    try {
      if (input.isNew) {
        await this.client.createVariable(ctx, repo.owner, repo.name, varName, input.value)
      } else {
        await this.client.updateVariable(ctx, repo.owner, repo.name, varName, input.value)
      }
      await this.store.appendOperation({
        operation: opName,
        accountId: repo.accountId,
        repository: repo.fullName,
        resource: varName,
        source: 'ui',
        result: 'success',
      })
    } catch (error) {
      await this.store.appendOperation({
        operation: opName,
        accountId: repo.accountId,
        repository: repo.fullName,
        resource: varName,
        source: 'ui',
        result: 'failure',
        detail: error instanceof Error ? error.message : String(error),
      })
      throw error
    }
  }

  /**
   * 生成批量修改仓库级 Variables 的变更前后对比预览。
   */
  async previewBatchVariables(input: { repoConfigId: string; entries: Record<string, string> }): Promise<VariableBatchDiffItem[]> {
    const existing = await this.listVariables({ repoConfigId: input.repoConfigId })
    const existingMap = new Map<string, string>()
    for (const item of existing) {
      existingMap.set(item.name.toUpperCase(), item.value)
    }

    const diffs: VariableBatchDiffItem[] = []
    for (const [rawName, afterValue] of Object.entries(input.entries)) {
      const name = rawName.trim()
      if (name.length === 0) {
        continue
      }
      const key = name.toUpperCase()
      if (!existingMap.has(key)) {
        diffs.push({
          name,
          action: 'create',
          beforeValue: null,
          afterValue,
        })
      } else {
        const beforeValue = existingMap.get(key) ?? ''
        diffs.push({
          name,
          action: beforeValue === afterValue ? 'unchanged' : 'update',
          beforeValue,
          afterValue,
        })
      }
    }
    return diffs
  }

  /**
   * 执行批量 Variables 更新，由于 GitHub 无跨变量事务接口，逐项捕获并如实报告部分成功与失败明细。
   */
  async applyBatchVariables(input: { repoConfigId: string; entries: Record<string, string> }): Promise<VariableBatchUpdateResult> {
    const { repo, ctx } = await this.resolveRepoContext(input.repoConfigId)
    const diffs = await this.previewBatchVariables(input)
    const succeeded: string[] = []
    const failed: Array<{ name: string; error: string }> = []

    for (const item of diffs) {
      if (item.action === 'unchanged') {
        continue
      }
      try {
        if (item.action === 'create') {
          await this.client.createVariable(ctx, repo.owner, repo.name, item.name, item.afterValue)
        } else {
          await this.client.updateVariable(ctx, repo.owner, repo.name, item.name, item.afterValue)
        }
        succeeded.push(item.name)
      } catch (error) {
        failed.push({
          name: item.name,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }

    await this.store.appendOperation({
      operation: 'variable.batch_apply',
      accountId: repo.accountId,
      repository: repo.fullName,
      resource: `succeeded:${String(succeeded.length)},failed:${String(failed.length)}`,
      source: 'ui',
      result: failed.length === 0 ? 'success' : 'failure',
    })

    return { succeeded, failed }
  }

  /**
   * 删除仓库级 Variable。
   */
  async deleteVariable(input: { repoConfigId: string; name: string }): Promise<void> {
    const { repo, ctx } = await this.resolveRepoContext(input.repoConfigId)
    await this.client.deleteVariable(ctx, repo.owner, repo.name, input.name)
    await this.store.appendOperation({
      operation: 'variable.delete',
      accountId: repo.accountId,
      repository: repo.fullName,
      resource: input.name,
      source: 'ui',
      result: 'success',
    })
  }

  /**
   * 查询仓库级 Secrets 元数据（名称与更新时间）。
   */
  async listSecrets(input: { repoConfigId: string }): Promise<RepositorySecret[]> {
    const { repo, ctx } = await this.resolveRepoContext(input.repoConfigId)
    return this.client.listSecrets(ctx, repo.owner, repo.name)
  }

  /**
   * 在宿主后端加密并写入仓库级 Secret。审计记录只保留 Secret 名称，绝不落盘明文值。
   */
  async saveSecret(input: { repoConfigId: string; name: string; plaintextValue: string }): Promise<void> {
    const { repo, ctx } = await this.resolveRepoContext(input.repoConfigId)
    const secretName = input.name.trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(secretName) || secretName.toUpperCase().startsWith('GITHUB_')) {
      throw new Error(`不合法的 Secret 名称 "${secretName}"（仅允许字母、数字、下划线且不得以 GITHUB_ 开头）`)
    }
    if (input.plaintextValue.length === 0) {
      throw new Error('Secret 明文内容不能为空')
    }
    try {
      await this.client.upsertSecret(ctx, repo.owner, repo.name, secretName, input.plaintextValue)
      await this.store.appendOperation({
        operation: 'secret.upsert',
        accountId: repo.accountId,
        repository: repo.fullName,
        resource: secretName,
        source: 'ui',
        result: 'success',
      })
    } catch (error) {
      await this.store.appendOperation({
        operation: 'secret.upsert',
        accountId: repo.accountId,
        repository: repo.fullName,
        resource: secretName,
        source: 'ui',
        result: 'failure',
        detail: error instanceof Error ? error.message : String(error),
      })
      throw error
    }
  }

  /**
   * 删除仓库级 Secret 并写入审计记录。
   */
  async deleteSecret(input: { repoConfigId: string; name: string }): Promise<void> {
    const { repo, ctx } = await this.resolveRepoContext(input.repoConfigId)
    await this.client.deleteSecret(ctx, repo.owner, repo.name, input.name)
    await this.store.appendOperation({
      operation: 'secret.delete',
      accountId: repo.accountId,
      repository: repo.fullName,
      resource: input.name,
      source: 'ui',
      result: 'success',
    })
  }

  /**
   * 供 AI Tools 根据 repoConfigId 或 "owner/repo" 模糊匹配已关注的仓库。
   */
  async findWatchedRepository(identifier: string): Promise<RepositoryConfig> {
    const settings = await this.store.loadSettings()
    const needle = identifier.trim().toLowerCase()
    const exactById = settings.repositories.find((r) => r.id.toLowerCase() === needle)
    if (exactById) {
      return exactById
    }
    const byFullName = settings.repositories.find((r) => r.fullName.toLowerCase() === needle)
    if (byFullName) {
      return byFullName
    }
    const byShortName = settings.repositories.filter((r) => r.name.toLowerCase() === needle)
    if (byShortName.length === 1 && byShortName[0]) {
      return byShortName[0]
    }
    if (byShortName.length > 1) {
      throw new Error(`存在多个同名关注仓库 "${identifier}"，请使用完整的 owner/repo 指定`)
    }
    throw new Error(`在已关注仓库列表中未找到 "${identifier}"，请先在插件界面添加关注该仓库`)
  }

  private async resolveAccountContext(accountId: string): Promise<{ settings: ManagerSettings; account: GitHubAccount; ctx: AccountContext }> {
    const settings = await this.store.loadSettings()
    const account = settings.accounts.find((a) => a.id === accountId)
    if (!account) {
      throw new Error(`未找到 GitHub 账号配置（${accountId}），请先在插件设置中添加 Token`)
    }
    return {
      settings,
      account,
      ctx: {
        account,
        timeoutMs: settings.polling.requestTimeoutMs,
        proxyUrl: settings.proxyUrl || undefined,
      },
    }
  }

  private async resolveRepoContext(repoConfigId: string): Promise<{
    settings: ManagerSettings
    repo: RepositoryConfig
    account: GitHubAccount
    ctx: AccountContext
  }> {
    const settings = await this.store.loadSettings()
    const repo = settings.repositories.find((r) => r.id === repoConfigId)
    if (!repo) {
      throw new Error(`未找到已关注的仓库配置（${repoConfigId}）`)
    }
    const account = settings.accounts.find((a) => a.id === repo.accountId)
    if (!account) {
      throw new Error(`仓库 ${repo.fullName} 绑定的账号（${repo.accountId}）不存在或已被移除`)
    }
    return {
      settings,
      repo,
      account,
      ctx: {
        account,
        timeoutMs: settings.polling.requestTimeoutMs,
        proxyUrl: settings.proxyUrl || undefined,
      },
    }
  }
}
