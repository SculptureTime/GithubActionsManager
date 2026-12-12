import type { CredentialStore, RateLimitSnapshot, RawHttpAdapter, TransportFetchResponse } from '../types/index.ts'
import { redactSensitiveText } from '../security/sealed-box.ts'

export const GITHUB_API_VERSION = '2026-03-10'

const MAX_CONCURRENT_PER_ACCOUNT = 4
const DEFAULT_API_MAX_BYTES = 5 * 1024 * 1024
const DEFAULT_LOG_MAX_BYTES = 20 * 1024 * 1024
const DEFAULT_ZIP_MAX_BYTES = 50 * 1024 * 1024

export type GitHubErrorCode =
  | 'UNAUTHORIZED'
  | 'RATE_LIMITED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'VALIDATION_FAILED'
  | 'SERVER_ERROR'
  | 'NETWORK_ERROR'
  | 'UNKNOWN_WRITE_OUTCOME'

/**
 * 统一的 GitHub API 业务异常，屏蔽底层凭证与临时签名参数。
 */
export class GitHubApiError extends Error {
  readonly status: number
  readonly code: GitHubErrorCode
  readonly retryAfterSeconds?: number

  constructor(message: string, status: number, code: GitHubErrorCode, retryAfterSeconds?: number) {
    super(redactSensitiveText(message))
    this.name = 'GitHubApiError'
    this.status = status
    this.code = code
    this.retryAfterSeconds = retryAfterSeconds
  }
}

interface EtagCacheEntry {
  etag: string
  data: unknown
  cachedAt: number
}

class AccountSemaphore {
  private active = 0
  private readonly waiters: Array<() => void> = []

  async acquire(): Promise<() => void> {
    if (this.active < MAX_CONCURRENT_PER_ACCOUNT) {
      this.active += 1
      return () => {
        this.release()
      }
    }
    await new Promise<void>((resolve) => {
      this.waiters.push(resolve)
    })
    this.active += 1
    return () => {
      this.release()
    }
  }

  private release(): void {
    this.active = Math.max(0, this.active - 1)
    const next = this.waiters.shift()
    if (next) {
      next()
    }
  }
}

export interface GitHubRequestOptions {
  accountId: string
  credentialRef: string
  apiBaseUrl: string
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  path: string
  query?: Record<string, string | number | boolean | undefined>
  body?: unknown
  timeoutMs?: number
  proxyUrl?: string
  bypassCache?: boolean
  signal?: AbortSignal
}

/**
 * 统一封装 GitHub REST 请求：凭证注入、单账号并发限制、ETag 304 缓存、在途去重及安全 302 下载。
 */
export class GitHubRestTransport {
  private readonly adapter: RawHttpAdapter
  private readonly credentials: CredentialStore
  private readonly etagCache = new Map<string, EtagCacheEntry>()
  private readonly inflightReads = new Map<string, Promise<unknown>>()
  private readonly semaphores = new Map<string, AccountSemaphore>()
  private readonly rateLimits = new Map<string, RateLimitSnapshot>()

  constructor(adapter: RawHttpAdapter, credentials: CredentialStore) {
    this.adapter = adapter
    this.credentials = credentials
  }

  /**
   * 获取所有账号当前记录到的 API 配额快照。
   */
  getRateLimits(): RateLimitSnapshot[] {
    return Array.from(this.rateLimits.values())
  }

  /**
   * 清理指定账号的内存缓存与配额状态。
   */
  clearAccountCache(accountId: string): void {
    const prefix = `${accountId}::`
    for (const key of Array.from(this.etagCache.keys())) {
      if (key.startsWith(prefix)) {
        this.etagCache.delete(key)
      }
    }
    this.rateLimits.delete(accountId)
  }

  /**
   * 使用临时明文 Token 验证账号身份（添加或更新账号时调用）。
   */
  async verifyTokenUser(token: string, apiBaseUrl: string, timeoutMs: number, proxyUrl?: string): Promise<{
    login: string
    name?: string
    avatar_url?: string
  }> {
    const url = this.buildUrl(apiBaseUrl, '/user')
    const response = await this.adapter.fetch({
      url,
      method: 'GET',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token.trim()}`,
        'X-GitHub-Api-Version': GITHUB_API_VERSION,
        'User-Agent': 'GitHub-Actions-Manager/1.0',
      },
      timeoutMs,
      maxResponseBytes: DEFAULT_API_MAX_BYTES,
      redirect: 'manual',
      proxyUrl,
    })
    if (response.status >= 200 && response.status < 300) {
      const raw = JSON.parse(response.text()) as { login: string; name?: string | null; avatar_url?: string | null }
      let name: string | undefined
      if (typeof raw.name === 'string' && raw.name.length > 0) {
        name = raw.name
      }
      let avatarUrl: string | undefined
      if (typeof raw.avatar_url === 'string' && raw.avatar_url.length > 0) {
        avatarUrl = raw.avatar_url
      }
      return { login: raw.login, name, avatar_url: avatarUrl }
    }
    throw this.toApiError(response, 'GET', '/user')
  }

  /**
   * 执行标准 JSON REST API 请求。
   */
  async requestJson<T>(options: GitHubRequestOptions): Promise<{ status: number; data: T }> {
    const url = this.buildUrl(options.apiBaseUrl, options.path, options.query)
    const cacheKey = `${options.accountId}::${url}`

    // 合并完全相同的在途只读请求，避免 UI 和 AI Tool 同时刷新打爆配额
    if (options.method === 'GET' && !options.bypassCache) {
      const existing = this.inflightReads.get(cacheKey)
      if (existing) {
        const shared = (await existing) as { status: number; data: T }
        return shared
      }
    }

    const execute = async (): Promise<{ status: number; data: T }> => {
      const token = await this.credentials.get(options.credentialRef)
      if (!token) {
        throw new GitHubApiError('账号凭证不存在或已失效，请在设置中重新配置 Token', 401, 'UNAUTHORIZED')
      }

      const headers: Record<string, string> = {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': GITHUB_API_VERSION,
        'User-Agent': 'GitHub-Actions-Manager/1.0',
      }

      const cached = this.etagCache.get(cacheKey)
      if (options.method === 'GET' && !options.bypassCache && cached) {
        headers['If-None-Match'] = cached.etag
      }

      let serializedBody: string | undefined
      if (options.body !== undefined) {
        headers['Content-Type'] = 'application/json'
        serializedBody = JSON.stringify(options.body)
      }

      const release = await this.getSemaphore(options.accountId).acquire()
      let response: TransportFetchResponse
      try {
        response = await this.adapter.fetch({
          url,
          method: options.method,
          headers,
          body: serializedBody,
          timeoutMs: options.timeoutMs ?? 15000,
          maxResponseBytes: DEFAULT_API_MAX_BYTES,
          redirect: 'follow',
          proxyUrl: options.proxyUrl,
          signal: options.signal,
        })
      } catch (error) {
        let message = String(error)
        if (error instanceof Error) {
          message = error.message
        }
        if (options.method !== 'GET') {
          // 写操作网络超时禁止自动重试，明确告知结果未知
          throw new GitHubApiError(`写操作请求超时或中断，GitHub 可能已接收请求，请勿盲目重复提交：${message}`, 0, 'UNKNOWN_WRITE_OUTCOME')
        }
        throw new GitHubApiError(`网络请求失败：${message}`, 0, 'NETWORK_ERROR')
      } finally {
        release()
      }

      this.recordRateLimit(options.accountId, response.headers)

      if (response.status === 304 && cached) {
        return { status: 200, data: cached.data as T }
      }

      if (response.status >= 200 && response.status < 300) {
        if (options.method !== 'GET') {
          this.invalidateRepoCache(options.accountId, options.path)
        }
        const rawText = response.text().trim()
        let parsed: unknown = undefined
        if (rawText.length > 0) {
          parsed = JSON.parse(rawText) as unknown
        }
        const etag = response.headers['etag']
        if (options.method === 'GET' && etag) {
          this.etagCache.set(cacheKey, { etag, data: parsed, cachedAt: Date.now() })
        }
        return { status: response.status, data: parsed as T }
      }

      throw this.toApiError(response, options.method, options.path)
    }

    if (options.method === 'GET' && !options.bypassCache) {
      const promise = execute()
      this.inflightReads.set(cacheKey, promise)
      try {
        return await promise
      } finally {
        this.inflightReads.delete(cacheKey)
      }
    }

    return execute()
  }

  /**
   * 安全执行两步式 302 重定向下载（用于 Job 日志与 Run 归档 ZIP）。
   * 第二跳严禁携带 GitHub Authorization 头，防止 Token 泄露及 Azure Blob SAS 403 报错。
   */
  async downloadRedirectResource(options: {
    accountId: string
    credentialRef: string
    apiBaseUrl: string
    path: string
    kind: 'log_text' | 'zip_archive'
    timeoutMs?: number
    proxyUrl?: string
    signal?: AbortSignal
  }): Promise<Uint8Array> {
    const token = await this.credentials.get(options.credentialRef)
    if (!token) {
      throw new GitHubApiError('账号凭证不存在或已失效，请在设置中重新配置 Token', 401, 'UNAUTHORIZED')
    }
    const url = this.buildUrl(options.apiBaseUrl, options.path)
    let maxBytes = DEFAULT_LOG_MAX_BYTES
    if (options.kind === 'zip_archive') {
      maxBytes = DEFAULT_ZIP_MAX_BYTES
    }

    const release = await this.getSemaphore(options.accountId).acquire()
    let firstHop: TransportFetchResponse
    try {
      firstHop = await this.adapter.fetch({
        url,
        method: 'GET',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'X-GitHub-Api-Version': GITHUB_API_VERSION,
          'User-Agent': 'GitHub-Actions-Manager/1.0',
        },
        timeoutMs: options.timeoutMs ?? 20000,
        maxResponseBytes: maxBytes,
        redirect: 'manual',
        proxyUrl: options.proxyUrl,
        signal: options.signal,
      })
    } finally {
      release()
    }

    this.recordRateLimit(options.accountId, firstHop.headers)

    // 如果底层宿主代理已自动完成重定向或直接返回 200 内容，直接读取字节
    if (firstHop.status === 200) {
      return firstHop.bodyBytes
    }

    if (firstHop.status === 301 || firstHop.status === 302 || firstHop.status === 307 || firstHop.status === 308) {
      const location = firstHop.headers['location']
      if (!location) {
        throw new GitHubApiError('GitHub 日志重定向响应缺少 Location 头', 502, 'SERVER_ERROR')
      }
      const redirectUrl = new URL(location, url)
      if (redirectUrl.protocol !== 'https:') {
        throw new GitHubApiError(`拒绝非 HTTPS 的日志重定向目标：${redirectUrl.protocol}`, 403, 'FORBIDDEN')
      }

      // 第二跳：不携带 Authorization 与 GitHub 私有头，仅向签名存储地址拉取文件流
      const secondHop = await this.adapter.fetch({
        url: redirectUrl.toString(),
        method: 'GET',
        headers: {
          'User-Agent': 'GitHub-Actions-Manager/1.0',
        },
        timeoutMs: options.timeoutMs ?? 30000,
        maxResponseBytes: maxBytes,
        redirect: 'follow',
        proxyUrl: options.proxyUrl,
        signal: options.signal,
      })
      if (secondHop.status >= 200 && secondHop.status < 300) {
        return secondHop.bodyBytes
      }
      throw new GitHubApiError(`下载归档资源失败（HTTP ${String(secondHop.status)}）`, secondHop.status, 'SERVER_ERROR')
    }

    throw this.toApiError(firstHop, 'GET', options.path)
  }

  /**
   * 访问无鉴权公共 JSON 接口（例如 GitHub Status API）。
   */
  async fetchPublicJson<T>(url: string, timeoutMs = 8000, proxyUrl?: string): Promise<T> {
    const response = await this.adapter.fetch({
      url,
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'User-Agent': 'GitHub-Actions-Manager/1.0',
      },
      timeoutMs,
      maxResponseBytes: DEFAULT_API_MAX_BYTES,
      redirect: 'follow',
      proxyUrl,
    })
    if (response.status >= 200 && response.status < 300) {
      return JSON.parse(response.text()) as T
    }
    throw new GitHubApiError(`公共状态接口返回 HTTP ${String(response.status)}`, response.status, 'SERVER_ERROR')
  }

  private getSemaphore(accountId: string): AccountSemaphore {
    let existing = this.semaphores.get(accountId)
    if (!existing) {
      existing = new AccountSemaphore()
      this.semaphores.set(accountId, existing)
    }
    return existing
  }

  private buildUrl(apiBaseUrl: string, path: string, query?: Record<string, string | number | boolean | undefined>): string {
    const base = apiBaseUrl.replace(/\/+$/, '')
    let normalizedPath = path
    if (!normalizedPath.startsWith('/')) {
      normalizedPath = `/${normalizedPath}`
    }
    const url = new URL(`${base}${normalizedPath}`)
    if (url.protocol !== 'https:') {
      throw new GitHubApiError('GitHub API 地址必须使用 HTTPS 协议，禁止通过明文 HTTP 发送 Personal Access Token', 400, 'VALIDATION_FAILED')
    }
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined) {
          url.searchParams.set(key, String(value))
        }
      }
    }
    return url.toString()
  }

  private invalidateRepoCache(accountId: string, mutatedPath: string): void {
    const repoMatch = /^\/repos\/([^/]+\/[^/]+)/.exec(mutatedPath)
    const prefix = `${accountId}::`
    for (const key of Array.from(this.etagCache.keys())) {
      if (!key.startsWith(prefix)) {
        continue
      }
      if (!repoMatch) {
        this.etagCache.delete(key)
      } else if (key.includes(`/repos/${repoMatch[1]}`)) {
        this.etagCache.delete(key)
      }
    }
  }

  private recordRateLimit(accountId: string, headers: Record<string, string>): void {
    const limitRaw = headers['x-ratelimit-limit']
    const remainingRaw = headers['x-ratelimit-remaining']
    const resetRaw = headers['x-ratelimit-reset']
    if (!limitRaw || !remainingRaw || !resetRaw) {
      return
    }
    const limit = Number.parseInt(limitRaw, 10)
    const remaining = Number.parseInt(remainingRaw, 10)
    const resetEpochSec = Number.parseInt(resetRaw, 10)
    if (Number.isNaN(limit) || Number.isNaN(remaining) || Number.isNaN(resetEpochSec)) {
      return
    }
    this.rateLimits.set(accountId, {
      accountId,
      limit,
      remaining,
      resetAt: new Date(resetEpochSec * 1000).toISOString(),
      updatedAt: new Date().toISOString(),
    })
  }

  private toApiError(response: TransportFetchResponse, method: string, path: string): GitHubApiError {
    let detail = ''
    try {
      const parsed = JSON.parse(response.text()) as { message?: string; errors?: unknown }
      if (parsed && typeof parsed.message === 'string') {
        detail = parsed.message
      }
    } catch {
      detail = response.text().slice(0, 200)
    }

    const retryAfterHeader = response.headers['retry-after']
    let retryAfterSeconds: number | undefined
    if (retryAfterHeader) {
      const parsedRetry = Number.parseInt(retryAfterHeader, 10)
      if (!Number.isNaN(parsedRetry)) {
        retryAfterSeconds = parsedRetry
      }
    }

    const status = response.status
    let suffix = ''
    if (detail) {
      suffix = `：${detail}`
    }

    if (status === 401) {
      return new GitHubApiError(`GitHub Token 无效或已过期（401）${suffix}`, 401, 'UNAUTHORIZED')
    }
    if (status === 429 || (status === 403 && (response.headers['x-ratelimit-remaining'] === '0' || detail.toLowerCase().includes('rate limit')))) {
      return new GitHubApiError(`触发 GitHub API 速率限制（${String(status)}）${suffix}`, status, 'RATE_LIMITED', retryAfterSeconds)
    }
    if (status === 403) {
      return new GitHubApiError(`当前 Token 权限不足或受组织策略限制（403 ${method} ${path}）${suffix}`, 403, 'FORBIDDEN')
    }
    if (status === 404) {
      return new GitHubApiError(`目标资源不存在或当前 Token 无权访问（404 ${path}）${suffix}`, 404, 'NOT_FOUND')
    }
    if (status === 409) {
      return new GitHubApiError(`GitHub 资源状态冲突（409）${suffix}`, 409, 'CONFLICT')
    }
    if (status === 422) {
      return new GitHubApiError(`参数、分支或工作流校验未通过（422）${suffix}`, 422, 'VALIDATION_FAILED')
    }
    return new GitHubApiError(`GitHub 服务响应异常（HTTP ${String(status)}）${suffix}`, status, 'SERVER_ERROR')
  }
}
