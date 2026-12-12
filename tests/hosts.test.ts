import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { apply as applyDshHost, inject as dshHostInject } from '../packages/dsh/src/index.ts'
import type { DshHostContext, DshPreToolDecision, DshToolDefinition, DshToolExecution } from '../packages/dsh/src/dsh-types.ts'

describe('DSH host adapter integration and tool approval gate', () => {
  it('registers all 12 AI tools, enforces ask approval on write tools, and handles RPC bootstrap', async () => {
    const tempHome = await mkdtemp(join(tmpdir(), 'dsh-home-test-'))
    const prevDshHome = process.env['DSH_HOME']
    process.env['DSH_HOME'] = tempHome

    try {
      const registeredTools = new Map<string, DshToolDefinition>()
      const credMap = new Map<string, { kind: 'api-key'; key?: string }>()
      const captured: {
        preExecuteHook: ((exec: DshToolExecution, next: () => Promise<DshPreToolDecision>) => Promise<DshPreToolDecision>) | null
        routeHandler: ((req: IncomingMessage, res: ServerResponse) => Promise<void> | void) | null
        routePath: string | null
      } = {
        preExecuteHook: null,
        routeHandler: null,
        routePath: null,
      }

      const mockCtx: DshHostContext = {
        credentials: {
          async readRecord(key) {
            return credMap.get(key)
          },
          async modifyRecord(key, mutate) {
            const next = await mutate(credMap.get(key))
            if (next) {
              credMap.set(key, next)
            }
            return next
          },
          async deleteRecord(key) {
            credMap.delete(key)
          },
        },
        connection: {
          rpc: {
            handle() {
              throw new Error('should not call broken HostConnectionService.rpc.handle directly')
            },
          },
          requestRejection() {
            return undefined
          },
        },
        webServer: {
          register(route) {
            captured.routePath = route.path
            captured.routeHandler = route.handler
            return () => {
              captured.routeHandler = null
            }
          },
        },
        tools: {
          register(def) {
            registeredTools.set(def.name, def)
            return () => {
              registeredTools.delete(def.name)
            }
          },
        },
        effect(setup) {
          setup()
        },
        on(_event, listener) {
          captured.preExecuteHook = listener
          return () => {
            captured.preExecuteHook = null
          }
        },
      }

      expect(dshHostInject).toContain('webServer')
      expect(dshHostInject).toContain('connection')
      applyDshHost(mockCtx)

      // 校验 12 个逻辑工具均已注册，且无任何 Secret 明文写入工具暴露给 AI
      expect(registeredTools.size).toBe(12)
      expect(registeredTools.has('github_list_repositories')).toBe(true)
      expect(registeredTools.has('github_diagnose_schedule')).toBe(true)
      expect(registeredTools.has('github_rerun_workflow')).toBe(true)
      expect(registeredTools.has('github_save_secret')).toBe(false)

      // 校验只读工具直接放行，写工具强制返回 kind='ask' 触发宿主原生审批
      expect(captured.preExecuteHook).not.toBeNull()
      if (captured.preExecuteHook) {
        const readDecision = await captured.preExecuteHook(
          { name: 'github_list_repositories', arguments: {}, signal: new AbortController().signal },
          async () => ({ kind: 'allow' }),
        )
        expect(readDecision.kind).toBe('allow')

        const writeDecision = await captured.preExecuteHook(
          {
            name: 'github_rerun_workflow',
            arguments: { repository: 'SculptureTime/wxread', runId: 128, failedOnly: true },
            signal: new AbortController().signal,
          },
          async () => ({ kind: 'allow' }),
        )
        expect(writeDecision.kind).toBe('ask')
        if (writeDecision.kind === 'ask') {
          expect(writeDecision.displayReason?.zh).toContain('wxread')
          expect(writeDecision.displayReason?.zh).toContain('128')
        }
      }

      // 校验通过 ctx.webServer 注册的 /github-actions 路由能正确处理 Connection RPC 信封并拦截非法方法名
      expect(captured.routePath).toBe('/github-actions')
      expect(captured.routeHandler).not.toBeNull()
      if (captured.routeHandler) {
        const invokeRoute = async (method: string): Promise<{ status: number; body: { type: string; rpcId: string; result: { ok: boolean } } }> => {
          const payload = JSON.stringify({ type: 'client-request', rpcId: 'rpc-1', method, payload: {} })
          const fakeReq = Object.assign(Readable.from([Buffer.from(payload, 'utf8')]), {
            method: 'POST',
            url: `/github-actions/${method}`,
            headers: { 'content-type': 'application/json' },
          }) as unknown as IncomingMessage
          let statusCode = 0
          let bodyText = ''
          const fakeRes = {
            writeHead(code: number) {
              statusCode = code
              return this
            },
            end(chunk?: string | Buffer) {
              if (chunk !== undefined) {
                bodyText += String(chunk)
              }
            },
          } as unknown as ServerResponse
          await captured.routeHandler?.(fakeReq, fakeRes)
          return {
            status: statusCode,
            body: JSON.parse(bodyText) as { type: string; rpcId: string; result: { ok: boolean } },
          }
        }

        const bootRes = await invokeRoute('getBootstrap')
        expect(bootRes.status).toBe(200)
        expect(bootRes.body.type).toBe('server-response')
        expect(bootRes.body.rpcId).toBe('rpc-1')
        expect(bootRes.body.result.ok).toBe(true)

        const badRes = await invokeRoute('__proto__')
        expect(badRes.status).toBe(200)
        expect(badRes.body.result.ok).toBe(false)
      }
    } finally {
      if (prevDshHome === undefined) {
        delete process.env['DSH_HOME']
      } else {
        process.env['DSH_HOME'] = prevDshHome
      }
      await rm(tempHome, { recursive: true, force: true })
    }
  })
})
