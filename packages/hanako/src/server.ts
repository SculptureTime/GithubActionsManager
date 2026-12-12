import {
  EncryptedFileCredentialStore,
  GAT_LOGICAL_TOOLS,
  GitHubActionsManagerService,
  redactSensitiveText,
  type GitHubActionsClientBridge,
  type RawHttpAdapter,
  type TransportFetchRequest,
  type TransportFetchResponse,
} from '@gat/core'
import { defineApp, type HanaAppSdk } from './sdk/app-contract/server-client.js'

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

interface HonoLikeContext {
  req: {
    json(): Promise<unknown>
  }
  json(payload: unknown, status?: number): Response
}

interface HonoLikeApp {
  post(path: string, handler: (c: HonoLikeContext) => Promise<Response>): void
  get(path: string, handler: (c: HonoLikeContext) => Response | Promise<Response>): void
}

function createHanaHttpAdapter(sdk: HanaAppSdk): RawHttpAdapter {
  return {
    async fetch(request: TransportFetchRequest): Promise<TransportFetchResponse> {
      const response = await sdk.network.fetch(request.url, {
        method: request.method,
        headers: request.headers,
        body: request.body,
        redirect: request.redirect ?? 'follow',
        timeoutMs: request.timeoutMs,
        maxResponseBytes: request.maxResponseBytes,
        signal: request.signal,
      })
      const headers: Record<string, string> = {}
      response.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value
      })
      const buffer = await response.arrayBuffer()
      const bodyBytes = new Uint8Array(buffer)
      return {
        status: response.status,
        headers,
        bodyBytes,
        text() {
          return new TextDecoder('utf-8').decode(bodyBytes)
        },
      }
    },
  }
}

export const name = 'github-actions-manager'

export default defineApp(async (sdk) => {
  const credentialStore = new EncryptedFileCredentialStore(sdk.dataDir)
  const service = new GitHubActionsManagerService({
    dataDir: sdk.dataDir,
    httpAdapter: createHanaHttpAdapter(sdk),
    credentialStore,
  })

  // 注册插件私有 HTTP 路由供 WebView 管理页面通过 hana.api.fetch 调用
  await sdk.routes.register((rawApp) => {
    const app = rawApp as HonoLikeApp
    app.get('/health', (c) => {
      return c.json({ ok: true, app: 'github-actions-manager', version: '1.0.0' })
    })

    app.post('/rpc', async (c) => {
      let body: unknown
      try {
        body = await c.req.json()
      } catch {
        return c.json({ ok: false, error: '无效的 JSON 请求负载' }, 400)
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return c.json({ ok: false, error: '请求体必须为对象' }, 400)
      }
      const reqObj = body as { method?: unknown; params?: unknown }
      if (typeof reqObj.method !== 'string' || !ALLOWED_BRIDGE_METHODS.has(reqObj.method as keyof GitHubActionsClientBridge)) {
        return c.json({ ok: false, error: `不支持的 RPC 方法：${String(reqObj.method)}` }, 400)
      }
      const methodKey = reqObj.method as keyof GitHubActionsClientBridge
      try {
        const fn = service[methodKey] as (arg: unknown) => Promise<unknown>
        const result = await fn.call(service, reqObj.params)
        return c.json({ ok: true, result })
      } catch (error) {
        let message = String(error)
        if (error instanceof Error) {
          message = error.message
        }
        return c.json({ ok: false, error: redactSensitiveText(message) }, 200)
      }
    })
  })

  // 注册 12 个面向模型的 AI Tools：只读工具声明 readOnly=true，写操作声明 external_side_effect 交由宿主审批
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

    let sessionPermission: Record<string, unknown>
    if (spec.readOnly) {
      sessionPermission = { readOnly: true }
    } else {
      sessionPermission = {
        readOnly: false,
        kind: 'external_side_effect',
        sideEffect: true,
        description: spec.description,
      }
    }

    await sdk.tools.register({
      name: spec.name,
      description: spec.description,
      parameters: {
        type: 'object',
        properties,
        required,
        additionalProperties: false,
      },
      sessionPermission,
      execute: async (args) => {
        try {
          const outcome = await spec.execute(service, args, {
            openSettingsPage(section) {
              return `请在 Hana 左侧导航栏或卡片中心打开 "GitHub Actions" 页面（目标分区：${section ?? 'settings'}），安全录入 Token、Variables 或 Secrets。`
            },
          })
          return {
            content: [
              {
                type: 'text',
                text: `${outcome.summary}\n\n${JSON.stringify(outcome.data, null, 2)}`,
              },
            ],
            details: outcome.data,
          }
        } catch (error) {
          let message = String(error)
          if (error instanceof Error) {
            message = error.message
          }
          return {
            isError: true,
            content: [{ type: 'text', text: `GitHub Actions 工具调用失败：${redactSensitiveText(message)}` }],
          }
        }
      },
    })
  }

  service.startLocalScheduler()
  await sdk.logger.info('GitHub Actions Manager v2 App loaded')
})
