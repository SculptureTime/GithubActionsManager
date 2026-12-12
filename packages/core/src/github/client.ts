import { unzipSync } from 'fflate'
import type {
  DiscoveredRepository,
  DispatchWorkflowOutcome,
  GitHubAccount,
  NormalizedRunState,
  RepositorySecret,
  RepositoryVariable,
  WorkflowJobItem,
  WorkflowRunItem,
  WorkflowStepItem,
  WorkflowSummary,
} from '../types/index.ts'
import { encryptGitHubSecret } from '../security/sealed-box.ts'
import { GitHubApiError, GitHubRestTransport } from './transport.ts'

const MAX_ZIP_ENTRIES = 200
const MAX_UNCOMPRESSED_ZIP_BYTES = 80 * 1024 * 1024

export interface AccountContext {
  account: GitHubAccount
  timeoutMs: number
  proxyUrl?: string
}

/**
 * 将 GitHub 原始 status 与 conclusion 映射为统一的 11 态模型，不粗暴合并为成功/失败二态。
 */
export function normalizeRunState(status: string, conclusion: string | null): NormalizedRunState {
  const s = (status || '').toLowerCase()
  const c = (conclusion || '').toLowerCase()

  if (s === 'queued') {
    return 'queued'
  }
  if (s === 'requested' || s === 'pending') {
    return 'pending'
  }
  if (s === 'waiting') {
    return 'waiting'
  }
  if (s === 'in_progress') {
    return 'in_progress'
  }
  if (s === 'completed' || c.length > 0) {
    if (c === 'success' || c === 'neutral') {
      return 'success'
    }
    if (c === 'failure' || c === 'startup_failure') {
      return 'failure'
    }
    if (c === 'cancelled') {
      return 'cancelled'
    }
    if (c === 'timed_out') {
      return 'timed_out'
    }
    if (c === 'skipped') {
      return 'skipped'
    }
    if (c === 'action_required' || c === 'stale') {
      return 'action_required'
    }
  }
  return 'unknown'
}

function calcDurationSeconds(startedAt?: string | null, completedAt?: string | null, isRunning?: boolean): number | undefined {
  if (!startedAt) {
    return undefined
  }
  const startMs = Date.parse(startedAt)
  if (Number.isNaN(startMs)) {
    return undefined
  }
  let endMs = Date.now()
  if (completedAt) {
    const parsedEnd = Date.parse(completedAt)
    if (!Number.isNaN(parsedEnd)) {
      endMs = parsedEnd
    }
  } else if (!isRunning) {
    return undefined
  }
  return Math.max(0, Math.round((endMs - startMs) / 1000))
}

function mapWorkflowRun(raw: Record<string, unknown>): WorkflowRunItem {
  const status = String(raw['status'] ?? 'unknown')
  let conclusion: string | null = null
  if (typeof raw['conclusion'] === 'string') {
    conclusion = raw['conclusion']
  }
  const normalizedState = normalizeRunState(status, conclusion)
  const actor = (raw['actor'] as Record<string, unknown> | undefined) ?? {}
  const runStartedAt = typeof raw['run_started_at'] === 'string' ? raw['run_started_at'] : String(raw['created_at'] ?? '')
  let completedTimestamp: string | null = null
  if (status === 'completed' && typeof raw['updated_at'] === 'string') {
    completedTimestamp = raw['updated_at']
  }
  const durationSeconds = calcDurationSeconds(runStartedAt, completedTimestamp, normalizedState === 'in_progress')

  let displayTitle = String(raw['name'] ?? 'Workflow Run')
  if (typeof raw['display_title'] === 'string' && raw['display_title'].length > 0) {
    displayTitle = raw['display_title']
  }
  let actorAvatarUrl: string | undefined
  if (typeof actor['avatar_url'] === 'string') {
    actorAvatarUrl = actor['avatar_url']
  }

  return {
    id: Number(raw['id'] ?? 0),
    runNumber: Number(raw['run_number'] ?? 0),
    runAttempt: Number(raw['run_attempt'] ?? 1),
    workflowId: Number(raw['workflow_id'] ?? 0),
    name: String(raw['name'] ?? 'Workflow'),
    displayTitle,
    event: String(raw['event'] ?? 'unknown'),
    status,
    conclusion,
    normalizedState,
    headBranch: String(raw['head_branch'] ?? ''),
    headSha: String(raw['head_sha'] ?? ''),
    actorLogin: String(actor['login'] ?? 'unknown'),
    actorAvatarUrl,
    htmlUrl: String(raw['html_url'] ?? ''),
    createdAt: String(raw['created_at'] ?? ''),
    updatedAt: String(raw['updated_at'] ?? ''),
    runStartedAt,
    durationSeconds,
  }
}

/**
 * GitHub Actions 官方 REST API 客户端封装（遵循 2026-03-10 API 版本约定）。
 */
export class GitHubActionsApiClient {
  private readonly transport: GitHubRestTransport

  constructor(transport: GitHubRestTransport) {
    this.transport = transport
  }

  /**
   * 查询当前授权账号可访问的仓库列表（支持关键字本地过滤）。
   */
  async listAccessibleRepos(ctx: AccountContext, query?: string): Promise<DiscoveredRepository[]> {
    const all: DiscoveredRepository[] = []
    for (let page = 1; page <= 2; page += 1) {
      const res = await this.transport.requestJson<Array<Record<string, unknown>>>({
        accountId: ctx.account.id,
        credentialRef: ctx.account.credentialRef,
        apiBaseUrl: ctx.account.apiBaseUrl,
        method: 'GET',
        path: '/user/repos',
        query: {
          per_page: 100,
          page,
          sort: 'updated',
          affiliation: 'owner,collaborator,organization_member',
        },
        timeoutMs: ctx.timeoutMs,
        proxyUrl: ctx.proxyUrl,
      })
      if (!Array.isArray(res.data) || res.data.length === 0) {
        break
      }
      for (const item of res.data) {
        const ownerObj = (item['owner'] as Record<string, unknown> | undefined) ?? {}
        all.push({
          repositoryId: Number(item['id'] ?? 0),
          owner: String(ownerObj['login'] ?? ''),
          name: String(item['name'] ?? ''),
          fullName: String(item['full_name'] ?? ''),
          defaultBranch: String(item['default_branch'] ?? 'main'),
          isPrivate: item['private'] === true,
          isFork: item['fork'] === true,
          archived: item['archived'] === true,
          htmlUrl: String(item['html_url'] ?? ''),
          updatedAt: String(item['updated_at'] ?? ''),
        })
      }
      if (res.data.length < 100) {
        break
      }
    }

    if (query && query.trim().length > 0) {
      const kw = query.trim().toLowerCase()
      return all.filter((repo) => repo.fullName.toLowerCase().includes(kw))
    }
    return all
  }

  /**
   * 获取指定仓库元数据（含 default_branch、fork、archived 状态）。
   */
  async getRepository(ctx: AccountContext, owner: string, repo: string): Promise<DiscoveredRepository> {
    const res = await this.transport.requestJson<Record<string, unknown>>({
      accountId: ctx.account.id,
      credentialRef: ctx.account.credentialRef,
      apiBaseUrl: ctx.account.apiBaseUrl,
      method: 'GET',
      path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
      timeoutMs: ctx.timeoutMs,
      proxyUrl: ctx.proxyUrl,
    })
    const item = res.data
    const ownerObj = (item['owner'] as Record<string, unknown> | undefined) ?? {}
    return {
      repositoryId: Number(item['id'] ?? 0),
      owner: String(ownerObj['login'] ?? owner),
      name: String(item['name'] ?? repo),
      fullName: String(item['full_name'] ?? `${owner}/${repo}`),
      defaultBranch: String(item['default_branch'] ?? 'main'),
      isPrivate: item['private'] === true,
      isFork: item['fork'] === true,
      archived: item['archived'] === true,
      htmlUrl: String(item['html_url'] ?? ''),
      updatedAt: String(item['updated_at'] ?? ''),
    }
  }

  /**
   * 获取仓库级 Actions 启用状态（若 Token 具有管理权限则可读，无权限返回 null）。
   */
  async getRepositoryActionsPermissions(ctx: AccountContext, owner: string, repo: string): Promise<{ enabled: boolean; allowedActions?: string } | null> {
    try {
      const res = await this.transport.requestJson<Record<string, unknown>>({
        accountId: ctx.account.id,
        credentialRef: ctx.account.credentialRef,
        apiBaseUrl: ctx.account.apiBaseUrl,
        method: 'GET',
        path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/permissions`,
        timeoutMs: ctx.timeoutMs,
        proxyUrl: ctx.proxyUrl,
      })
      let allowedActions: string | undefined
      if (typeof res.data['allowed_actions'] === 'string') {
        allowedActions = res.data['allowed_actions']
      }
      return {
        enabled: res.data['enabled'] !== false,
        allowedActions,
      }
    } catch {
      return null
    }
  }

  /**
   * 获取分支与 Tag 列表（单页前 60 条，防止大仓库全量拉取阻塞弹窗）。
   */
  async listBranchesAndTags(ctx: AccountContext, owner: string, repo: string): Promise<{ branches: string[]; tags: string[] }> {
    const encodedOwner = encodeURIComponent(owner)
    const encodedRepo = encodeURIComponent(repo)
    const [branchesRes, tagsRes] = await Promise.all([
      this.transport.requestJson<Array<{ name?: string }>>({
        accountId: ctx.account.id,
        credentialRef: ctx.account.credentialRef,
        apiBaseUrl: ctx.account.apiBaseUrl,
        method: 'GET',
        path: `/repos/${encodedOwner}/${encodedRepo}/branches`,
        query: { per_page: 60 },
        timeoutMs: ctx.timeoutMs,
        proxyUrl: ctx.proxyUrl,
      }),
      this.transport.requestJson<Array<{ name?: string }>>({
        accountId: ctx.account.id,
        credentialRef: ctx.account.credentialRef,
        apiBaseUrl: ctx.account.apiBaseUrl,
        method: 'GET',
        path: `/repos/${encodedOwner}/${encodedRepo}/tags`,
        query: { per_page: 30 },
        timeoutMs: ctx.timeoutMs,
        proxyUrl: ctx.proxyUrl,
      }).catch(() => ({ status: 200, data: [] as Array<{ name?: string }> })),
    ])

    const branches: string[] = []
    for (const b of branchesRes.data ?? []) {
      if (typeof b.name === 'string' && b.name.length > 0) {
        branches.push(b.name)
      }
    }
    const tags: string[] = []
    for (const t of tagsRes.data ?? []) {
      if (typeof t.name === 'string' && t.name.length > 0) {
        tags.push(t.name)
      }
    }
    return { branches, tags }
  }

  /**
   * 获取仓库下的工作流列表。
   */
  async listWorkflows(ctx: AccountContext, owner: string, repo: string): Promise<WorkflowSummary[]> {
    const res = await this.transport.requestJson<{ workflows?: Array<Record<string, unknown>> }>({
      accountId: ctx.account.id,
      credentialRef: ctx.account.credentialRef,
      apiBaseUrl: ctx.account.apiBaseUrl,
      method: 'GET',
      path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/workflows`,
      query: { per_page: 100 },
      timeoutMs: ctx.timeoutMs,
      proxyUrl: ctx.proxyUrl,
    })
    const list: WorkflowSummary[] = []
    for (const item of res.data.workflows ?? []) {
      list.push({
        id: Number(item['id'] ?? 0),
        nodeId: String(item['node_id'] ?? ''),
        name: String(item['name'] ?? ''),
        path: String(item['path'] ?? ''),
        state: String(item['state'] ?? 'active'),
        htmlUrl: String(item['html_url'] ?? ''),
        createdAt: String(item['created_at'] ?? ''),
        updatedAt: String(item['updated_at'] ?? ''),
      })
    }
    return list
  }

  /**
   * 获取单个工作流详情。
   */
  async getWorkflow(ctx: AccountContext, owner: string, repo: string, workflowId: number): Promise<WorkflowSummary> {
    const res = await this.transport.requestJson<Record<string, unknown>>({
      accountId: ctx.account.id,
      credentialRef: ctx.account.credentialRef,
      apiBaseUrl: ctx.account.apiBaseUrl,
      method: 'GET',
      path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/workflows/${String(workflowId)}`,
      timeoutMs: ctx.timeoutMs,
      proxyUrl: ctx.proxyUrl,
    })
    const item = res.data
    return {
      id: Number(item['id'] ?? workflowId),
      nodeId: String(item['node_id'] ?? ''),
      name: String(item['name'] ?? ''),
      path: String(item['path'] ?? ''),
      state: String(item['state'] ?? 'active'),
      htmlUrl: String(item['html_url'] ?? ''),
      createdAt: String(item['created_at'] ?? ''),
      updatedAt: String(item['updated_at'] ?? ''),
    }
  }

  /**
   * 按分支或 Tag 读取工作流 YAML 文件原文及 Blob SHA。
   */
  async getWorkflowFileWithSha(ctx: AccountContext, owner: string, repo: string, filePath: string, ref: string): Promise<{ content: string; sha: string }> {
    const cleanPath = filePath.replace(/^\/+/, '').split('/').map((seg) => encodeURIComponent(seg)).join('/')
    const res = await this.transport.requestJson<{ content?: string; sha?: string; encoding?: string }>({
      accountId: ctx.account.id,
      credentialRef: ctx.account.credentialRef,
      apiBaseUrl: ctx.account.apiBaseUrl,
      method: 'GET',
      path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${cleanPath}`,
      query: { ref },
      timeoutMs: ctx.timeoutMs,
      proxyUrl: ctx.proxyUrl,
    })
    if (typeof res.data?.content === 'string') {
      const normalizedBase64 = res.data.content.replace(/\s+/g, '')
      let sha = ''
      if (typeof res.data.sha === 'string') {
        sha = res.data.sha
      }
      return {
        content: Buffer.from(normalizedBase64, 'base64').toString('utf8'),
        sha,
      }
    }
    throw new GitHubApiError(`无法读取分支 ${ref} 下的文件 ${filePath}`, 404, 'NOT_FOUND')
  }

  /**
   * 按分支或 Tag 读取工作流 YAML 文件原文。
   */
  async getWorkflowYamlText(ctx: AccountContext, owner: string, repo: string, filePath: string, ref: string): Promise<string> {
    const file = await this.getWorkflowFileWithSha(ctx, owner, repo, filePath, ref)
    return file.content
  }

  /**
   * 提交更新后的工作流 YAML 文件到指定分支（需 PAT 具备 Contents + Workflows 写权限）。
   */
  async updateWorkflowFile(
    ctx: AccountContext,
    owner: string,
    repo: string,
    filePath: string,
    branch: string,
    content: string,
    sha: string,
    commitMessage: string,
  ): Promise<{ commitSha: string; htmlUrl?: string }> {
    const cleanPath = filePath.replace(/^\/+/, '').split('/').map((seg) => encodeURIComponent(seg)).join('/')
    try {
      const res = await this.transport.requestJson<{ commit?: { sha?: string; html_url?: string } }>({
        accountId: ctx.account.id,
        credentialRef: ctx.account.credentialRef,
        apiBaseUrl: ctx.account.apiBaseUrl,
        method: 'PUT',
        path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${cleanPath}`,
        body: {
          message: commitMessage,
          content: Buffer.from(content, 'utf8').toString('base64'),
          sha,
          branch,
        },
        timeoutMs: ctx.timeoutMs,
        proxyUrl: ctx.proxyUrl,
      })
      return {
        commitSha: String(res.data?.commit?.sha ?? ''),
        htmlUrl: typeof res.data?.commit?.html_url === 'string' ? res.data.commit.html_url : undefined,
      }
    } catch (error) {
      if (error instanceof GitHubApiError && (error.status === 403 || error.status === 404)) {
        throw new GitHubApiError(
          `更新工作流文件失败（HTTP ${String(error.status)}）：修改 .github/workflows/*.yml 需要 PAT 同时具备 Contents (Read and write) 与 Workflows (Read and write) 权限，且分支 ${branch} 允许直接推送。`,
          error.status,
          error.code,
        )
      }
      throw error
    }
  }

  /**
   * 查询仓库默认分支最近一次提交时间及提交人信息，供 60 天不活跃与 GITHUB_TOKEN 诊断使用。
   */
  async getLatestCommitInfo(ctx: AccountContext, owner: string, repo: string, ref: string, filePath?: string): Promise<{
    sha: string
    committedAt: string
    authorLogin?: string
    committerName?: string
  } | null> {
    try {
      const res = await this.transport.requestJson<Array<Record<string, unknown>>>({
        accountId: ctx.account.id,
        credentialRef: ctx.account.credentialRef,
        apiBaseUrl: ctx.account.apiBaseUrl,
        method: 'GET',
        path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits`,
        query: {
          sha: ref,
          path: filePath,
          per_page: 1,
        },
        timeoutMs: ctx.timeoutMs,
        proxyUrl: ctx.proxyUrl,
      })
      const first = res.data?.[0]
      if (!first) {
        return null
      }
      const commitObj = (first['commit'] as Record<string, unknown> | undefined) ?? {}
      const committerObj = (commitObj['committer'] as Record<string, unknown> | undefined) ?? {}
      const authorUser = (first['author'] as Record<string, unknown> | undefined) ?? {}
      let authorLogin: string | undefined
      if (typeof authorUser['login'] === 'string') {
        authorLogin = authorUser['login']
      }
      let committerName: string | undefined
      if (typeof committerObj['name'] === 'string') {
        committerName = committerObj['name']
      }
      return {
        sha: String(first['sha'] ?? ''),
        committedAt: String(committerObj['date'] ?? ''),
        authorLogin,
        committerName,
      }
    } catch {
      return null
    }
  }

  /**
   * 手动触发 workflow_dispatch。
   * 在 2026-03-10 API 版本下不传已废弃的 return_run_details 参数，直接读取服务端返回的 workflow_run_id；
   * 若遇旧版企业端返回 204 无响应体，则标记已提交但不盲猜最新 Run ID。
   */
  async dispatchWorkflow(
    ctx: AccountContext,
    owner: string,
    repo: string,
    workflowId: number,
    ref: string,
    inputs: Record<string, string | number | boolean>,
  ): Promise<DispatchWorkflowOutcome> {
    const bodyPayload: Record<string, unknown> = { ref }
    if (Object.keys(inputs).length > 0) {
      bodyPayload['inputs'] = inputs
    }

    try {
      const res = await this.transport.requestJson<Record<string, unknown> | undefined>({
        accountId: ctx.account.id,
        credentialRef: ctx.account.credentialRef,
        apiBaseUrl: ctx.account.apiBaseUrl,
        method: 'POST',
        path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/workflows/${String(workflowId)}/dispatches`,
        body: bodyPayload,
        timeoutMs: ctx.timeoutMs,
        proxyUrl: ctx.proxyUrl,
      })

      if (res.data && typeof res.data['workflow_run_id'] === 'number') {
        let runUrl: string | undefined
        if (typeof res.data['run_url'] === 'string') {
          runUrl = res.data['run_url']
        }
        let htmlUrl: string | undefined
        if (typeof res.data['html_url'] === 'string') {
          htmlUrl = res.data['html_url']
        }
        return {
          status: 'dispatched_with_id',
          workflowRunId: res.data['workflow_run_id'],
          runUrl,
          htmlUrl,
          message: `已成功触发工作流，Run ID #${String(res.data['workflow_run_id'])}`,
        }
      }

      return {
        status: 'dispatched_no_id',
        message: '工作流触发请求已被服务端接收（未返回精确 Run ID，请稍后刷新运行记录核实）',
      }
    } catch (error) {
      if (error instanceof GitHubApiError && error.code === 'UNKNOWN_WRITE_OUTCOME') {
        return {
          status: 'unknown_timeout',
          message: error.message,
        }
      }
      throw error
    }
  }

  /**
   * 启用或禁用工作流。
   */
  async setWorkflowEnabled(ctx: AccountContext, owner: string, repo: string, workflowId: number, enabled: boolean): Promise<void> {
    let action = 'disable'
    if (enabled) {
      action = 'enable'
    }
    await this.transport.requestJson<undefined>({
      accountId: ctx.account.id,
      credentialRef: ctx.account.credentialRef,
      apiBaseUrl: ctx.account.apiBaseUrl,
      method: 'PUT',
      path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/workflows/${String(workflowId)}/${action}`,
      timeoutMs: ctx.timeoutMs,
      proxyUrl: ctx.proxyUrl,
    })
  }

  /**
   * 查询工作流运行历史记录。
   */
  async listWorkflowRuns(
    ctx: AccountContext,
    owner: string,
    repo: string,
    options?: {
      workflowId?: number
      branch?: string
      event?: string
      status?: string
      page?: number
      perPage?: number
      bypassCache?: boolean
    },
  ): Promise<WorkflowRunItem[]> {
    const pageResult = await this.listWorkflowRunsPage(ctx, owner, repo, options)
    return pageResult.runs
  }

  /**
   * 分页查询仓库或工作流运行记录，附带 GitHub 返回的总条数 total_count。
   */
  async listWorkflowRunsPage(
    ctx: AccountContext,
    owner: string,
    repo: string,
    options?: {
      workflowId?: number
      branch?: string
      event?: string
      status?: string
      page?: number
      perPage?: number
      bypassCache?: boolean
    },
  ): Promise<{ runs: WorkflowRunItem[]; totalCount: number; page: number; perPage: number }> {
    const encodedOwner = encodeURIComponent(owner)
    const encodedRepo = encodeURIComponent(repo)
    let path = `/repos/${encodedOwner}/${encodedRepo}/actions/runs`
    if (options?.workflowId !== undefined) {
      path = `/repos/${encodedOwner}/${encodedRepo}/actions/workflows/${String(options.workflowId)}/runs`
    }

    const page = Math.max(1, options?.page ?? 1)
    const perPage = Math.max(1, Math.min(100, options?.perPage ?? 30))
    const res = await this.transport.requestJson<{ total_count?: number; workflow_runs?: Array<Record<string, unknown>> }>({
      accountId: ctx.account.id,
      credentialRef: ctx.account.credentialRef,
      apiBaseUrl: ctx.account.apiBaseUrl,
      method: 'GET',
      path,
      query: {
        branch: options?.branch,
        event: options?.event,
        status: options?.status,
        page,
        per_page: perPage,
      },
      timeoutMs: ctx.timeoutMs,
      proxyUrl: ctx.proxyUrl,
      bypassCache: options?.bypassCache,
    })

    const runs: WorkflowRunItem[] = []
    for (const raw of res.data.workflow_runs ?? []) {
      runs.push(mapWorkflowRun(raw))
    }
    return {
      runs,
      totalCount: Number(res.data.total_count ?? runs.length),
      page,
      perPage,
    }
  }

  /**
   * 获取单次运行详情。
   */
  async getWorkflowRun(ctx: AccountContext, owner: string, repo: string, runId: number, bypassCache = false): Promise<WorkflowRunItem> {
    const res = await this.transport.requestJson<Record<string, unknown>>({
      accountId: ctx.account.id,
      credentialRef: ctx.account.credentialRef,
      apiBaseUrl: ctx.account.apiBaseUrl,
      method: 'GET',
      path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs/${String(runId)}`,
      timeoutMs: ctx.timeoutMs,
      proxyUrl: ctx.proxyUrl,
      bypassCache,
    })
    return mapWorkflowRun(res.data)
  }

  /**
   * 获取单次运行下的所有 Job 与 Step 列表（按当前 run_attempt 查询，确保重跑批次准确）。
   */
  async listRunJobs(ctx: AccountContext, owner: string, repo: string, runId: number, runAttempt?: number, bypassCache = false): Promise<WorkflowJobItem[]> {
    const encodedOwner = encodeURIComponent(owner)
    const encodedRepo = encodeURIComponent(repo)
    let path = `/repos/${encodedOwner}/${encodedRepo}/actions/runs/${String(runId)}/jobs`
    if (runAttempt && runAttempt > 1) {
      path = `/repos/${encodedOwner}/${encodedRepo}/actions/runs/${String(runId)}/attempts/${String(runAttempt)}/jobs`
    }
    const res = await this.transport.requestJson<{ jobs?: Array<Record<string, unknown>> }>({
      accountId: ctx.account.id,
      credentialRef: ctx.account.credentialRef,
      apiBaseUrl: ctx.account.apiBaseUrl,
      method: 'GET',
      path,
      query: { per_page: 100 },
      timeoutMs: ctx.timeoutMs,
      proxyUrl: ctx.proxyUrl,
      bypassCache,
    })

    const jobs: WorkflowJobItem[] = []
    for (const rawJob of res.data.jobs ?? []) {
      const jobStatus = String(rawJob['status'] ?? 'unknown')
      let jobConclusion: string | null = null
      if (typeof rawJob['conclusion'] === 'string') {
        jobConclusion = rawJob['conclusion']
      }
      const jobState = normalizeRunState(jobStatus, jobConclusion)
      const jobStartedAt = typeof rawJob['started_at'] === 'string' ? rawJob['started_at'] : null
      const jobCompletedAt = typeof rawJob['completed_at'] === 'string' ? rawJob['completed_at'] : null

      const steps: WorkflowStepItem[] = []
      if (Array.isArray(rawJob['steps'])) {
        for (const rawStep of rawJob['steps'] as Array<Record<string, unknown>>) {
          const stepStatus = String(rawStep['status'] ?? 'unknown')
          let stepConclusion: string | null = null
          if (typeof rawStep['conclusion'] === 'string') {
            stepConclusion = rawStep['conclusion']
          }
          const stepState = normalizeRunState(stepStatus, stepConclusion)
          const stepStarted = typeof rawStep['started_at'] === 'string' ? rawStep['started_at'] : null
          const stepCompleted = typeof rawStep['completed_at'] === 'string' ? rawStep['completed_at'] : null
          steps.push({
            number: Number(rawStep['number'] ?? steps.length + 1),
            name: String(rawStep['name'] ?? `Step ${String(steps.length + 1)}`),
            status: stepStatus,
            conclusion: stepConclusion,
            normalizedState: stepState,
            startedAt: stepStarted,
            completedAt: stepCompleted,
            durationSeconds: calcDurationSeconds(stepStarted, stepCompleted, stepState === 'in_progress'),
          })
        }
      }

      let runnerName: string | null = null
      if (typeof rawJob['runner_name'] === 'string') {
        runnerName = rawJob['runner_name']
      }

      jobs.push({
        id: Number(rawJob['id'] ?? 0),
        runId: Number(rawJob['run_id'] ?? runId),
        runAttempt: Number(rawJob['run_attempt'] ?? runAttempt ?? 1),
        name: String(rawJob['name'] ?? 'Job'),
        status: jobStatus,
        conclusion: jobConclusion,
        normalizedState: jobState,
        runnerName,
        htmlUrl: String(rawJob['html_url'] ?? ''),
        startedAt: jobStartedAt,
        completedAt: jobCompletedAt,
        durationSeconds: calcDurationSeconds(jobStartedAt, jobCompletedAt, jobState === 'in_progress'),
        steps,
      })
    }
    return jobs
  }

  /**
   * 取消正在排队或运行中的任务。
   */
  async cancelRun(ctx: AccountContext, owner: string, repo: string, runId: number): Promise<void> {
    await this.transport.requestJson<unknown>({
      accountId: ctx.account.id,
      credentialRef: ctx.account.credentialRef,
      apiBaseUrl: ctx.account.apiBaseUrl,
      method: 'POST',
      path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs/${String(runId)}/cancel`,
      timeoutMs: ctx.timeoutMs,
      proxyUrl: ctx.proxyUrl,
    })
  }

  /**
   * 重跑全部任务或仅重跑失败的 Jobs。
   */
  async rerunWorkflow(ctx: AccountContext, owner: string, repo: string, runId: number, failedOnly: boolean): Promise<void> {
    let suffix = 'rerun'
    if (failedOnly) {
      suffix = 'rerun-failed-jobs'
    }
    await this.transport.requestJson<unknown>({
      accountId: ctx.account.id,
      credentialRef: ctx.account.credentialRef,
      apiBaseUrl: ctx.account.apiBaseUrl,
      method: 'POST',
      path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs/${String(runId)}/${suffix}`,
      timeoutMs: ctx.timeoutMs,
      proxyUrl: ctx.proxyUrl,
    })
  }

  /**
   * 下载单 Job 纯文本日志（通过安全 302 两步下载，404 时标记日志尚未归档而非硬报错）。
   */
  async downloadJobLogText(ctx: AccountContext, owner: string, repo: string, jobId: number): Promise<{ archived: boolean; text: string }> {
    try {
      const bytes = await this.transport.downloadRedirectResource({
        accountId: ctx.account.id,
        credentialRef: ctx.account.credentialRef,
        apiBaseUrl: ctx.account.apiBaseUrl,
        path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/jobs/${String(jobId)}/logs`,
        kind: 'log_text',
        timeoutMs: Math.max(ctx.timeoutMs, 25000),
        proxyUrl: ctx.proxyUrl,
      })
      const text = new TextDecoder('utf-8').decode(bytes)
      return { archived: true, text }
    } catch (error) {
      if (error instanceof GitHubApiError && (error.status === 404 || error.status === 410)) {
        return { archived: false, text: '' }
      }
      throw error
    }
  }

  /**
   * 下载整次 Run 的 ZIP 归档日志并执行带膨胀保护的解压（限制文件数与总字节数）。
   */
  async downloadAndExtractRunLogsZip(ctx: AccountContext, owner: string, repo: string, runId: number): Promise<Record<string, string>> {
    const zipBytes = await this.transport.downloadRedirectResource({
      accountId: ctx.account.id,
      credentialRef: ctx.account.credentialRef,
      apiBaseUrl: ctx.account.apiBaseUrl,
      path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs/${String(runId)}/logs`,
      kind: 'zip_archive',
      timeoutMs: Math.max(ctx.timeoutMs, 35000),
      proxyUrl: ctx.proxyUrl,
    })

    let entryCount = 0
    let totalUncompressedBytes = 0
    const extracted = unzipSync(zipBytes, {
      filter(file) {
        entryCount += 1
        if (entryCount > MAX_ZIP_ENTRIES) {
          throw new Error(`日志压缩包文件数量超过安全上限（>${String(MAX_ZIP_ENTRIES)}）`)
        }
        totalUncompressedBytes += file.originalSize
        if (totalUncompressedBytes > MAX_UNCOMPRESSED_ZIP_BYTES) {
          throw new Error('日志压缩包解压后体积超过 80 MiB 安全上限')
        }
        return true
      },
    })

    const decoder = new TextDecoder('utf-8')
    const files: Record<string, string> = {}
    for (const [name, content] of Object.entries(extracted)) {
      files[name] = decoder.decode(content)
    }
    return files
  }

  /**
   * 查询仓库级 Variables。
   */
  async listVariables(ctx: AccountContext, owner: string, repo: string): Promise<RepositoryVariable[]> {
    const res = await this.transport.requestJson<{ variables?: Array<Record<string, unknown>> }>({
      accountId: ctx.account.id,
      credentialRef: ctx.account.credentialRef,
      apiBaseUrl: ctx.account.apiBaseUrl,
      method: 'GET',
      path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/variables`,
      query: { per_page: 100 },
      timeoutMs: ctx.timeoutMs,
      proxyUrl: ctx.proxyUrl,
    })
    const items: RepositoryVariable[] = []
    for (const v of res.data.variables ?? []) {
      items.push({
        name: String(v['name'] ?? ''),
        value: String(v['value'] ?? ''),
        createdAt: String(v['created_at'] ?? ''),
        updatedAt: String(v['updated_at'] ?? ''),
      })
    }
    return items
  }

  /**
   * 新增仓库级 Variable。
   */
  async createVariable(ctx: AccountContext, owner: string, repo: string, name: string, value: string): Promise<void> {
    await this.transport.requestJson<unknown>({
      accountId: ctx.account.id,
      credentialRef: ctx.account.credentialRef,
      apiBaseUrl: ctx.account.apiBaseUrl,
      method: 'POST',
      path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/variables`,
      body: { name: name.trim(), value },
      timeoutMs: ctx.timeoutMs,
      proxyUrl: ctx.proxyUrl,
    })
  }

  /**
   * 修改仓库级 Variable。
   */
  async updateVariable(ctx: AccountContext, owner: string, repo: string, name: string, value: string): Promise<void> {
    const trimmed = name.trim()
    await this.transport.requestJson<unknown>({
      accountId: ctx.account.id,
      credentialRef: ctx.account.credentialRef,
      apiBaseUrl: ctx.account.apiBaseUrl,
      method: 'PATCH',
      path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/variables/${encodeURIComponent(trimmed)}`,
      body: { name: trimmed, value },
      timeoutMs: ctx.timeoutMs,
      proxyUrl: ctx.proxyUrl,
    })
  }

  /**
   * 删除仓库级 Variable。
   */
  async deleteVariable(ctx: AccountContext, owner: string, repo: string, name: string): Promise<void> {
    await this.transport.requestJson<unknown>({
      accountId: ctx.account.id,
      credentialRef: ctx.account.credentialRef,
      apiBaseUrl: ctx.account.apiBaseUrl,
      method: 'DELETE',
      path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/variables/${encodeURIComponent(name.trim())}`,
      timeoutMs: ctx.timeoutMs,
      proxyUrl: ctx.proxyUrl,
    })
  }

  /**
   * 查询仓库级 Secrets 元数据列表（服务端不返回明文值）。
   */
  async listSecrets(ctx: AccountContext, owner: string, repo: string): Promise<RepositorySecret[]> {
    const res = await this.transport.requestJson<{ secrets?: Array<Record<string, unknown>> }>({
      accountId: ctx.account.id,
      credentialRef: ctx.account.credentialRef,
      apiBaseUrl: ctx.account.apiBaseUrl,
      method: 'GET',
      path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/secrets`,
      query: { per_page: 100 },
      timeoutMs: ctx.timeoutMs,
      proxyUrl: ctx.proxyUrl,
    })
    const items: RepositorySecret[] = []
    for (const s of res.data.secrets ?? []) {
      items.push({
        name: String(s['name'] ?? ''),
        createdAt: String(s['created_at'] ?? ''),
        updatedAt: String(s['updated_at'] ?? ''),
      })
    }
    return items
  }

  /**
   * 获取仓库公钥并在宿主侧使用 LibSodium Sealed Box 加密后写入 Secret。
   */
  async upsertSecret(ctx: AccountContext, owner: string, repo: string, name: string, plaintextValue: string): Promise<void> {
    const encodedOwner = encodeURIComponent(owner)
    const encodedRepo = encodeURIComponent(repo)
    const keyRes = await this.transport.requestJson<{ key_id: string; key: string }>({
      accountId: ctx.account.id,
      credentialRef: ctx.account.credentialRef,
      apiBaseUrl: ctx.account.apiBaseUrl,
      method: 'GET',
      path: `/repos/${encodedOwner}/${encodedRepo}/actions/secrets/public-key`,
      timeoutMs: ctx.timeoutMs,
      proxyUrl: ctx.proxyUrl,
      bypassCache: true,
    })
    const encryptedValue = await encryptGitHubSecret(keyRes.data.key, plaintextValue)
    await this.transport.requestJson<unknown>({
      accountId: ctx.account.id,
      credentialRef: ctx.account.credentialRef,
      apiBaseUrl: ctx.account.apiBaseUrl,
      method: 'PUT',
      path: `/repos/${encodedOwner}/${encodedRepo}/actions/secrets/${encodeURIComponent(name.trim())}`,
      body: {
        encrypted_value: encryptedValue,
        key_id: keyRes.data.key_id,
      },
      timeoutMs: ctx.timeoutMs,
      proxyUrl: ctx.proxyUrl,
    })
  }

  /**
   * 删除仓库级 Secret。
   */
  async deleteSecret(ctx: AccountContext, owner: string, repo: string, name: string): Promise<void> {
    await this.transport.requestJson<unknown>({
      accountId: ctx.account.id,
      credentialRef: ctx.account.credentialRef,
      apiBaseUrl: ctx.account.apiBaseUrl,
      method: 'DELETE',
      path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/secrets/${encodeURIComponent(name.trim())}`,
      timeoutMs: ctx.timeoutMs,
      proxyUrl: ctx.proxyUrl,
    })
  }

  /**
   * 查询 GitHub 官方状态页中的 Actions 组件运行健康度。
   */
  async getGitHubActionsServiceStatus(proxyUrl?: string): Promise<{ status: string; description: string } | null> {
    try {
      const data = await this.transport.fetchPublicJson<{
        components?: Array<{ name?: string; status?: string; description?: string }>
      }>('https://www.githubstatus.com/api/v2/components.json', 6000, proxyUrl)
      for (const comp of data.components ?? []) {
        if (comp.name === 'Actions') {
          return {
            status: comp.status ?? 'unknown',
            description: comp.description ?? 'GitHub Actions workflow execution',
          }
        }
      }
      return null
    } catch {
      return null
    }
  }
}
