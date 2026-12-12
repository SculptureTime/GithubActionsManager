import { useEffect, useState, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import type { GitHubActionsClientBridge } from '@gat/core'
import { GitHubActionsApp } from '@gat/ui'
import { hana } from './sdk.js'

function createHanaClientBridge(): GitHubActionsClientBridge {
  const invoke = async (method: string, params?: unknown): Promise<unknown> => {
    const response = await hana.api.fetch('rpc', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ method, params }),
    })
    const payload = (await response.json()) as { ok?: boolean; result?: unknown; error?: string }
    if (!response.ok || payload.ok !== true) {
      throw new Error(payload.error ?? `宿主路由请求失败（HTTP ${String(response.status)}）`)
    }
    return payload.result
  }

  return new Proxy({} as GitHubActionsClientBridge, {
    get(_target, prop) {
      return (params?: unknown) => invoke(String(prop), params)
    },
  })
}

const bridge = createHanaClientBridge()

function detectThemeFromSnapshot(snap: { theme?: string; appearance?: 'light' | 'dark' } | null): 'light' | 'dark' | undefined {
  if (!snap) {
    return undefined
  }
  if (snap.appearance === 'dark' || snap.appearance === 'light') {
    return snap.appearance
  }
  if (typeof snap.theme === 'string' && snap.theme.toLowerCase().includes('dark')) {
    return 'dark'
  }
  return undefined
}

function HanaBootstrapRoot(): ReactNode {
  const isWidget = typeof document !== 'undefined' && document.body.dataset['gatMode'] === 'widget'
  const [hostTheme, setHostTheme] = useState<'light' | 'dark' | undefined>(() => {
    try {
      return detectThemeFromSnapshot(hana.theme.getSnapshot())
    } catch {
      return undefined
    }
  })

  useEffect(() => {
    try {
      void hana.ready()
      return hana.theme.subscribe((snap) => {
        setHostTheme(detectThemeFromSnapshot(snap))
      })
    } catch {
      return undefined
    }
  }, [])

  return (
    <GitHubActionsApp
      api={bridge}
      compactWidget={isWidget}
      hostTheme={hostTheme}
      onOpenExternal={(url) => {
        void hana.external.open({ url }).catch(() => {
          window.open(url, '_blank', 'noopener,noreferrer')
        })
      }}
      onCopyText={async (text) => {
        try {
          await hana.clipboard.writeText({ text })
        } catch {
          await navigator.clipboard.writeText(text)
        }
      }}
      onOpenDashboardFromWidget={() => {
        void hana.cards.open('dashboard')
      }}
    />
  )
}

const container = document.getElementById('root')
if (container) {
  createRoot(container).render(<HanaBootstrapRoot />)
}
