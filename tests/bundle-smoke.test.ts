import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { JSDOM } from 'jsdom'
import React from 'react'
import ReactDOM from 'react-dom'
import * as JsxRuntime from 'react/jsx-runtime'
import sodium from 'libsodium-wrappers'
import { describe, expect, it } from 'vitest'

describe('Built release bundle smoke verification', () => {
  it('loads built Hanako index.js, registers 12 tools, and encrypts Secret end-to-end via bundled libsodium', async () => {
    const builtEntry = resolve(__dirname, '../dist/hanako/github-actions-manager/index.js')
    const mod = (await import(pathToFileURL(builtEntry).href)) as {
      default: { apply: (ctx: unknown) => Promise<void> }
    }
    expect(typeof mod.default?.apply).toBe('function')

    await sodium.ready
    const repoKeyPair = sodium.crypto_box_keypair()
    const repoPubBase64 = sodium.to_base64(repoKeyPair.publicKey, sodium.base64_variants.ORIGINAL)

    const tempDataDir = await mkdtemp(join(tmpdir(), 'hana-bundle-smoke-'))
    const toolsRegistered: Array<{ name: string; sessionPermission?: Record<string, unknown> }> = []
    const postHandlers = new Map<string, (c: unknown) => Promise<Response>>()
    const capturedSecretPutBodies: Array<{ encrypted_value: string; key_id: string }> = []

    try {
      const receipt = () => ({
        ready: Promise.resolve(),
        disposeAsync: async () => undefined,
      })

      const fakeRawHanaCtx = {
        dataDir: tempDataDir,
        bus: {
          request: async () => ({}),
        },
        models: {},
        hooks: {},
        media: {},
        providers: {},
        storage: {
          global: {},
          agent: () => ({}),
        },
        logger: {
          info: () => undefined,
          warn: () => undefined,
          error: () => undefined,
        },
        routes: {
          register(cb: (app: unknown) => void) {
            cb({
              get: () => undefined,
              post: (p: string, h: (c: unknown) => Promise<Response>) => {
                postHandlers.set(p, h)
              },
            })
            return receipt()
          },
        },
        tools: {
          register(t: { name: string; sessionPermission?: Record<string, unknown> }) {
            toolsRegistered.push(t)
            return receipt()
          },
        },
        network: {
          async fetch(url: string, init?: RequestInit) {
            if (url.endsWith('/user')) {
              return new Response(JSON.stringify({ login: 'hana-tester', name: null, avatar_url: null }), { status: 200 })
            }
            if (url.endsWith('/repos/hana-tester/wxread')) {
              return new Response(
                JSON.stringify({
                  id: 501,
                  name: 'wxread',
                  full_name: 'hana-tester/wxread',
                  default_branch: 'main',
                  private: false,
                  fork: false,
                  archived: false,
                  html_url: 'https://github.com/hana-tester/wxread',
                  owner: { login: 'hana-tester' },
                }),
                { status: 200 },
              )
            }
            if (url.endsWith('/actions/secrets/public-key')) {
              return new Response(JSON.stringify({ key_id: 'kid-001', key: repoPubBase64 }), { status: 200 })
            }
            if (url.endsWith('/actions/secrets/DEPLOY_KEY')) {
              capturedSecretPutBodies.push(JSON.parse(String(init?.body ?? '{}')) as { encrypted_value: string; key_id: string })
              return new Response(null, { status: 204 })
            }
            return new Response('{}', { status: 404 })
          },
        },
      }

      await mod.default.apply(fakeRawHanaCtx)
      expect(toolsRegistered).toHaveLength(12)
      const rerunTool = toolsRegistered.find((t) => t.name === 'github_rerun_workflow')
      expect(rerunTool?.sessionPermission?.['kind']).toBe('external_side_effect')

      const rpc = postHandlers.get('/rpc')
      expect(rpc).toBeDefined()
      if (rpc) {
        const callRpc = async (method: string, params: unknown): Promise<{ ok: boolean; result?: unknown; error?: string }> => {
          const res = await rpc({
            req: { async json() { return { method, params } } },
            json(payload: unknown, status = 200) {
              return new Response(JSON.stringify(payload), { status })
            },
          })
          return (await res.json()) as { ok: boolean; result?: unknown; error?: string }
        }

        const addAcc = await callRpc('addAccount', { token: 'ghp_TestBundledToken1234567890abcdef' })
        expect(addAcc.ok).toBe(true)
        const accountId = (addAcc.result as { account: { id: string } }).account.id

        const addRepo = await callRpc('addWatchedRepository', { accountId, fullNameOrUrl: 'hana-tester/wxread' })
        expect(addRepo.ok).toBe(true)
        const repoConfigId = (addRepo.result as { repo: { id: string } }).repo.id

        const saveSec = await callRpc('saveSecret', {
          repoConfigId,
          name: 'DEPLOY_KEY',
          plaintextValue: 'real-bundled-libsodium-secret',
        })
        expect(saveSec.error).toBeUndefined()
        expect(saveSec.ok).toBe(true)
        expect(capturedSecretPutBodies).toHaveLength(1)

        const cipherBytes = sodium.from_base64(
          capturedSecretPutBodies[0]?.encrypted_value ?? '',
          sodium.base64_variants.ORIGINAL,
        )
        const decrypted = sodium.crypto_box_seal_open(cipherBytes, repoKeyPair.publicKey, repoKeyPair.privateKey)
        expect(sodium.to_string(decrypted)).toBe('real-bundled-libsodium-secret')
      }
    } finally {
      await rm(tempDataDir, { recursive: true, force: true })
    }
  })

  it('executes built DSH lib/client.js lazy-CJS factory and registers sidebar + main slots cleanly', async () => {
    const clientBundlePath = resolve(__dirname, '../packages/dsh/lib/client.js')
    const code = await readFile(clientBundlePath, 'utf8')
    expect(code.startsWith('window.__ModuleLoader__.load(')).toBe(true)

    const dom = new JSDOM('<!DOCTYPE html><html><head></head><body></body></html>')
    const registeredLazy: Array<{ id: string; factory: (req: (spec: string) => unknown) => unknown }> = []

    const fakeWindow = dom.window as unknown as Record<string, unknown>
    fakeWindow['__ModuleLoader__'] = {
      load(entry: { id: string; factory: (req: (spec: string) => unknown) => unknown }) {
        registeredLazy.push(entry)
      },
    }

    const prevWindow = globalThis.window
    const prevDocument = globalThis.document
    ;(globalThis as Record<string, unknown>)['window'] = dom.window
    ;(globalThis as Record<string, unknown>)['document'] = dom.window.document

    try {
      const runner = new Function(code)
      runner()
      expect(registeredLazy).toHaveLength(1)
      expect(registeredLazy[0]?.id).toBe('dsh-plugin-github-actions')

      const modExports = registeredLazy[0]?.factory((spec: string) => {
        if (spec === 'react') {
          return React
        }
        if (spec === 'react-dom') {
          return ReactDOM
        }
        if (spec === 'react/jsx-runtime') {
          return JsxRuntime
        }
        throw new Error(`Unexpected external module request in DSH client bundle: ${spec}`)
      }) as { name: string; inject: string[]; apply: (ctx: unknown) => void }

      expect(modExports.name).toBe('github-actions-manager-client')

      const slotNames: string[] = []
      modExports.apply({
        connection: {
          rpc: { async call() { return { ok: true, value: {} } } },
        },
        layout: {
          selectPanel: () => undefined,
        },
        slots: {
          inject(name: string, cb: () => unknown) {
            cb()
            return () => undefined
          },
          register(opts: { name: string }) {
            slotNames.push(opts.name)
            return () => undefined
          },
        },
        effect(fn: () => () => void) {
          fn()
        },
      })

      expect(slotNames).toContain('main')
      expect(slotNames).toContain('sidebar.panellist')
      expect(dom.window.document.querySelector('style[data-plugin="dsh-plugin-github-actions"]')).not.toBeNull()
    } finally {
      ;(globalThis as Record<string, unknown>)['window'] = prevWindow
      ;(globalThis as Record<string, unknown>)['document'] = prevDocument
    }
  })

  // Vitest 会注入 require/__dirname，掩盖 ESM 产物在宿主纯 Node 环境下的加载失败，因此在独立子进程中分别验证
  it('loads built Hanako index.js in a plain Node ESM process without injected require', () => {
    const bundle = resolve(__dirname, '../dist/hanako/github-actions-manager/index.js')
    const code = `await import(${JSON.stringify(pathToFileURL(bundle).href)}); console.log('ok')`
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' })
    expect(output.trim()).toBe('ok')
  })

  it('loads built DSH lib/index.js in a plain Node ESM process without injected require', () => {
    const bundle = resolve(__dirname, '../packages/dsh/lib/index.js')
    const code = `await import(${JSON.stringify(pathToFileURL(bundle).href)}); console.log('ok')`
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' })
    expect(output.trim()).toBe('ok')
  })
})
