import type { IncomingMessage, ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { ProxyAgent, fetch as undiciFetch } from 'undici'
import {
  GAT_LOGICAL_TOOLS,
  GitHubActionsManagerService,
  redactSensitiveText,
  type CredentialStore,
  type GitHubActionsClientBridge,
  type RawHttpAdapter,
  type TransportFetchRequest,
  type TransportFetchResponse,
} from '@gat/core'
import type {
  DshCredentialKey,
  DshCredentialProvider,
  DshHostContext,
  DshPreToolDecision,
} from './dsh-types.ts'

const PLUGIN_SCOPE = 'github-actions-manager'
const RPC_CHANNEL = '/github-actions'

const ALLOWED_BRIDGE_METHODS = new Set<keyof GitHubActionsClientBridge>([
  'getBootstrap',
  'updatePreferences',
  'addAccount',
  'updateAccountToken',
  'removeAccount',
  'discoverRepositories',
  'addWatchedRepository',
  'toggleWatchRepository',
  'updateRepositoryConfig',
  'getOverview',
  'listBranchesAndTags',
  'listWorkflows',
  'toggleFavoriteWorkflow',
  'getWorkflowSchema',
  'saveWorkflowPreset',
  'deleteWorkflowPreset',
  'dispatchWorkflow',
  'setWorkflowEnabled',
  'listWorkflowRuns',
  'listWorkflowRunsPage',
  'getRunDetail',
  'cancelRun',
  'rerunWorkflow',
  'getJobLogs',
  'analyzeRunFailure',
  'diagnoseSchedule',
  'updateWorkflowSchedule',
  'previewCron',
  'saveLocalSchedule',
  'toggleLocalSchedule',
  'deleteLocalSchedule',
  'triggerLocalScheduleNow',
  'listVariables',
  'saveVariable',
  'previewBatchVariables',
  'applyBatchVariables',
  'deleteVariable',
  'listSecrets',
  'saveSecret',
  'deleteSecret',
])

function resolveDshPluginDataDir(): string {
  const fromEnv = process.env['DSH_HOME']
  let root = join(homedir(), '.dsh')
  if (fromEnv && fromEnv.trim().length > 0) {
    const trimmed = fromEnv.trim()
    if (trimmed === '~') {
      root = homedir()
    } else if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
      root = join(homedir(), trimmed.slice(2))
    } else {
      root = resolve(trimmed)
    }
  }
  return join(root, 'plugins', PLUGIN_SCOPE)
}

function toDshCredentialKey(credentialRef: string): DshCredentialKey {
  let cleanId = credentialRef.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '')
  if (!cleanId || !/^[a-z]/.test(cleanId)) {
    cleanId = `cred-${cleanId || 'default'}`
  }
  return `${PLUGIN_SCOPE}/${cleanId}` as DshCredentialKey
}

function createDshCredentialStore(provider: DshCredentialProvider): CredentialStore {
  return {
    async get(credentialRef: string): Promise<string | null> {
      const record = await provider.readRecord(toDshCredentialKey(credentialRef))
      if (record && record.kind === 'api-key' && typeof record.key === 'string' && record.key.length > 0) {
        return record.key
      }
      return null
    },
    async set(credentialRef: string, token: string): Promise<void> {
      const trimmed = token.trim()
      if (trimmed.length === 0) {
        throw new Error('Token 不能为空')
      }
      await provider.modifyRecord(toDshCredentialKey(credentialRef), async () => ({
        kind: 'api-key',
        key: trimmed,
      }))
    },
    async remove(credentialRef: string): Promise<void> {
      await provider.deleteRecord(toDshCredentialKey(credentialRef))
    },
  }
}

function createNodeHttpAdapter(): RawHttpAdapter {
  const proxyAgents = new Map<string, ProxyAgent>()

  const getProxyDispatcher = (proxyUrl: string): ProxyAgent => {
    let agent = proxyAgents.get(proxyUrl)
    if (!agent) {
      agent = new ProxyAgent(proxyUrl)
      proxyAgents.set(proxyUrl, agent)
    }
    return agent
  }

  return {
    async fetch(request: TransportFetchRequest): Promise<TransportFetchResponse> {
      const timeoutSignal = AbortSignal.timeout(request.timeoutMs)
      const signals: AbortSignal[] = [timeoutSignal]
      if (request.signal) {
        signals.push(request.signal)
      }
      const combinedSignal = AbortSignal.any(signals)

      let dispatcher: ProxyAgent | undefined
      if (request.proxyUrl && request.proxyUrl.trim().length > 0) {
        dispatcher = getProxyDispatcher(request.proxyUrl.trim())
      }

      const response = await undiciFetch(request.url, {
        method: request.method,
        headers: request.headers,
        body: request.body,
        redirect: request.redirect ?? 'follow',
        signal: combinedSignal,
        dispatcher,
      })

      const headers: Record<string, string> = {}
      response.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value
      })

      const maxBytes = request.maxResponseBytes ?? 50 * 1024 * 1024
      const chunks: Uint8Array[] = []
      let totalBytes = 0

      if (response.body) {
        const reader = response.body.getReader()
        while (true) {
          const step = await reader.read()
          if (step.done) {
            break
          }
          if (step.value) {
            totalBytes += step.value.byteLength
            if (totalBytes > maxBytes) {
              await reader.cancel('Response exceeded maximum allowed byte budget')
              throw new Error(`响应体大小超出安全限制（>${String(Math.round(maxBytes / (1024 * 1024)))} MiB）`)
            }
            chunks.push(step.value)
          }
        }
      }

      const merged = new Uint8Array(totalBytes)
      let offset = 0
      for (const chunk of chunks) {
        merged.set(chunk, offset)
        offset += chunk.byteLength
      }

      return {
        status: response.status,
        headers,
        bodyBytes: merged,
        text() {
          return new TextDecoder('utf-8').decode(merged)
        },
      }
    },
  }
}

export const name = 'github-actions-manager'

export const inject = ['tools', 'credentials', 'connection', 'webServer']

/**
 * DSH 宿主侧插件入口：挂载安全凭证桥、RPC 通道、12 个面向模型的工具及写操作原生审批门禁。
 */
export function apply(ctx: DshHostContext): void {
  const dataDir = resolveDshPluginDataDir()
  const service = new GitHubActionsManagerService({
    dataDir,
    httpAdapter: createNodeHttpAdapter(),
    credentialStore: createDshCredentialStore(ctx.credentials),
  })

  // 启动本地定时触发器（卸载插件时通过 Cordis effect 自动清理定时器）
  ctx.effect(() => {
    service.startLocalScheduler()
    return () => {
      service.stopLocalScheduler()
    }
  }, 'github-actions-manager: local-scheduler')

  // 直接挂载到本插件 ctx.webServer，绕过 DSH 0.2.2-rc.5 HostConnectionService.register 未注入 webServer 的宿主缺陷；
  // 同时复用 ctx.connection.requestRejection 保持完整 Host/Origin 与浏览器会话鉴权，并严格按 Connection RPC 信封应答。
  ctx.effect(() => {
    const disposeRoute = ctx.webServer.register({
      kind: 'prefix',
      path: RPC_CHANNEL,
      handler: async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        if (typeof ctx.connection.requestRejection === 'function') {
          const rejection = ctx.connection.requestRejection(req)
          if (rejection !== undefined) {
            res.writeHead(rejection, { 'content-type': 'text/plain; charset=utf-8' })
            res.end(rejection === 401 ? 'unauthorized' : 'forbidden')
            return
          }
        }
        const pathname = new URL(req.url ?? '/', 'http://localhost').pathname
        const endpoint = pathname.startsWith(`${RPC_CHANNEL}/`) ? pathname.slice(RPC_CHANNEL.length + 1) : ''
        if (req.method !== 'POST' || endpoint.length === 0) {
          res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
          res.end('not found')
          return
        }
        const chunks: Buffer[] = []
        let totalBytes = 0
        for await (const chunk of req) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          totalBytes += buf.byteLength
          if (totalBytes > 4 * 1024 * 1024) {
            res.writeHead(413, { 'content-type': 'text/plain; charset=utf-8' })
            res.end('payload too large')
            return
          }
          chunks.push(buf)
        }
        let envelope: { type?: string; rpcId?: string; method?: string; payload?: unknown }
        try {
          envelope = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { type?: string; rpcId?: string; method?: string; payload?: unknown }
        } catch {
          res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
          res.end('body is not JSON')
          return
        }
        const rpcId = typeof envelope.rpcId === 'string' ? envelope.rpcId : 'invalid-request'
        let result:
          | { ok: true; value: unknown }
          | { ok: false; error: { code: string; message: string; details: Record<string, unknown> } }

        if (envelope.type !== 'client-request' || envelope.method !== endpoint) {
          result = {
            ok: false,
            error: {
              code: 'gateway/bad-request',
              message: `请求方法 "${String(envelope.method ?? '')}" 与路径 "${endpoint}" 不匹配`,
              details: {},
            },
          }
        } else if (!ALLOWED_BRIDGE_METHODS.has(endpoint as keyof GitHubActionsClientBridge)) {
          result = {
            ok: false,
            error: {
              code: 'gat/unknown-method',
              message: `未知的 GitHub Actions RPC 方法：${endpoint}`,
              details: {},
            },
          }
        } else {
          const methodKey = endpoint as keyof GitHubActionsClientBridge
          try {
            const fn = service[methodKey] as (arg: unknown) => Promise<unknown>
            const value = await fn.call(service, envelope.payload)
            result = { ok: true, value }
          } catch (error) {
            let message = String(error)
            if (error instanceof Error) {
              message = error.message
            }
            result = {
              ok: false,
              error: {
                code: 'gat/operation-failed',
                message: redactSensitiveText(message),
                details: {},
              },
            }
          }
        }
        const body = JSON.stringify({ type: 'server-response', rpcId, result })
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        })
        res.end(body)
      },
    })
    return () => {
      disposeRoute()
    }
  }, 'github-actions-manager: webServer rpc route')

  // 建立写工具快速索引，在 tools/pre-execute 瀑布流门禁中强制交由 DSH ApprovalService 让用户确认
  const approvalSpecs = new Map(
    GAT_LOGICAL_TOOLS.filter((t) => t.requiresApproval).map((t) => [t.name, t]),
  )

  ctx.on('tools/pre-execute', async (exec, next): Promise<DshPreToolDecision> => {
    const spec = approvalSpecs.get(exec.name)
    if (!spec) {
      return next()
    }
    let argsObj: Record<string, unknown> = {}
    if (exec.arguments && typeof exec.arguments === 'object' && !Array.isArray(exec.arguments)) {
      argsObj = exec.arguments as Record<string, unknown>
    }
    let reasons = {
      en: `Approve GitHub Actions write tool ${spec.name}`,
      zh: `确认执行 GitHub Actions 变更操作 ${spec.name}`,
    }
    if (spec.buildApprovalReason) {
      reasons = spec.buildApprovalReason(argsObj)
    }
    return {
      kind: 'ask',
      reason: reasons.en,
      displayReason: {
        en: reasons.en,
        zh: reasons.zh,
      },
    }
  })

  // 注册 12 个 GitHub Actions 工具到 ctx.tools
  for (const spec of GAT_LOGICAL_TOOLS) {
    const properties: Record<string, unknown> = {}
    const required: string[] = []
    for (const [paramName, prop] of Object.entries(spec.parameters)) {
      properties[paramName] = {
        type: prop.type,
        description: prop.description,
      }
      if (prop.required) {
        required.push(paramName)
      }
    }

    ctx.tools.register({
      name: spec.name,
      description: spec.description,
      parameters: {
        type: 'object',
        properties,
        required,
        additionalProperties: false,
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            summary: { type: 'string' },
            data: {},
          },
          required: ['summary', 'data'],
          additionalProperties: true,
        },
        render(_args, value) {
          const typed = value as { summary?: string; data?: unknown }
          const text = `${typed.summary ?? ''}\n\n${JSON.stringify(typed.data ?? null, null, 2)}`
          return [{ type: 'text', text }]
        },
      },
      async execute(args) {
        const inputArgs = (args && typeof args === 'object' && !Array.isArray(args))
          ? (args as Record<string, unknown>)
          : {}
        return spec.execute(service, inputArgs, {
          openSettingsPage(section) {
            return `请在 DSH 左侧导航栏点击 "GitHub Actions" 图标打开管理面板（分区：${section ?? 'settings'}），安全配置 Token、Variables 或 Secrets。`
          },
        })
      },
    })
  }

  if (ctx.logger) {
    ctx.logger.info('[github-actions-manager] host plugin ready')
  }
}
