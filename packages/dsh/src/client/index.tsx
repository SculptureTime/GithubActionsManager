import { useEffect, useState, type ReactNode } from 'react'
import type { GitHubActionsClientBridge } from '@gat/core'
import { GitHubActionsApp, ensureGatStylesMounted } from '@gat/ui'
import type { DshClientConnection, DshClientContext } from '../dsh-types.ts'

const PACKAGE_ID = 'dsh-plugin-github-actions'
const PANEL_ID = 'github-actions'
const RPC_CHANNEL = '/github-actions'

function createDshRpcClientBridge(connection: DshClientConnection): GitHubActionsClientBridge {
  const callEndpoint = async (method: string, params?: unknown): Promise<unknown> => {
    const res = await connection.rpc.call(RPC_CHANNEL, method, params ?? {})
    if (!res.ok) {
      throw new Error(res.error?.message ?? `DSH RPC 调用失败 (${method})`)
    }
    return res.value
  }

  return new Proxy({} as GitHubActionsClientBridge, {
    get(_target, prop) {
      return (params?: unknown) => callEndpoint(String(prop), params)
    },
  })
}

function GitHubActionsSidebarIcon(props: { size?: number }): ReactNode {
  const edge = props.size ?? 18
  return (
    <svg
      width={edge}
      height={edge}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <circle cx="12" cy="12" r="9" />
      <polygon points="10 8 16 12 10 16 10 8" />
    </svg>
  )
}

function DshMainPanelHost(props: { api?: GitHubActionsClientBridge }): ReactNode {
  const [isDark, setIsDark] = useState<boolean>(() => {
    if (typeof document !== 'undefined') {
      return document.body.hasAttribute('data-ds-dark-theme')
    }
    return false
  })

  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') {
      return undefined
    }
    const sync = (): void => {
      setIsDark(document.body.hasAttribute('data-ds-dark-theme'))
    }
    sync()
    const observer = new MutationObserver(sync)
    observer.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] })
    return () => {
      observer.disconnect()
    }
  }, [])

  if (!props.api) {
    return null
  }

  return (
    <GitHubActionsApp
      api={props.api}
      hostTheme={isDark ? 'dark' : 'light'}
      pluginStyleOwnerId={PACKAGE_ID}
      onOpenExternal={(url) => {
        window.open(url, '_blank', 'noopener,noreferrer')
      }}
    />
  )
}

export const name = 'github-actions-manager-client'

export const inject = ['slots', 'layout', 'connection']

/**
 * DSH 浏览器端插件入口：向左侧边栏注册入口图标，并向主栏 main 槽位注册完整管理中心页面。
 */
export function apply(ctx: DshClientContext): void {
  if (typeof document !== 'undefined') {
    ensureGatStylesMounted(document, PACKAGE_ID)
  }
  const bridge = createDshRpcClientBridge(ctx.connection)

  ctx.slots.inject('main', () => {
    return ctx.slots.register<{ api?: GitHubActionsClientBridge }>(
      {
        name: 'main',
        key: PANEL_ID,
        inject: () => ({ api: bridge }),
      },
      DshMainPanelHost,
    )
  })

  ctx.slots.inject('sidebar.panellist', () => {
    return ctx.slots.register<{ size?: number }>(
      {
        name: 'sidebar.panellist',
        id: PANEL_ID,
        order: 15,
        label: () => 'GitHub Actions',
      },
      GitHubActionsSidebarIcon,
    )
  })
}
