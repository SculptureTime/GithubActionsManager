import { useEffect, useRef, useState, type ReactNode } from 'react'
import type {
  GitHubActionsClientBridge,
  ManagerSettings,
  OperationRecord,
  RateLimitSnapshot,
} from '@gat/core'
import { RepoDiscoveryModal } from './components/RepoDiscoveryModal.tsx'
import { getDict } from './i18n.ts'
import { OverviewView, type OverviewNavigateTarget } from './pages/OverviewView.tsx'
import { RepositoryView, type RepoSubTab } from './pages/RepositoryView.tsx'
import { SettingsView } from './pages/SettingsView.tsx'
import { ensureGatStylesMounted } from './styles/gat-styles.ts'

export type MainTab = 'overview' | 'repository' | 'settings'

export interface GitHubActionsAppProps {
  api: GitHubActionsClientBridge
  compactWidget?: boolean
  hostTheme?: 'light' | 'dark'
  pluginStyleOwnerId?: string
  onOpenExternal?: (url: string) => void
  onCopyText?: (text: string) => Promise<void>
  onOpenDashboardFromWidget?: () => void
}

/**
 * DSH 与 OpenHanako 共用的 GitHub Actions Manager React 顶层应用容器。
 */
export function GitHubActionsApp(props: GitHubActionsAppProps): ReactNode {
  const { api, compactWidget, hostTheme, pluginStyleOwnerId, onOpenExternal, onCopyText, onOpenDashboardFromWidget } = props

  const [settings, setSettings] = useState<ManagerSettings | null>(null)
  const [operations, setOperations] = useState<OperationRecord[]>([])
  const [rateLimits, setRateLimits] = useState<RateLimitSnapshot[]>([])

  const [mainTab, setMainTab] = useState<MainTab>('overview')
  const [repoSubTab, setRepoSubTab] = useState<RepoSubTab>('workflows')
  const [selectedRepoId, setSelectedRepoId] = useState<string | null>(null)
  const [focusRunId, setFocusRunId] = useState<number | undefined>(undefined)
  const [focusWorkflowId, setFocusWorkflowId] = useState<number | undefined>(undefined)

  const [repoPickerOpen, setRepoPickerOpen] = useState<boolean>(false)
  const [bootstrapError, setBootstrapError] = useState<string | null>(null)
  const [toasts, setToasts] = useState<Array<{ id: number; tone: 'success' | 'danger'; message: string }>>([])
  const toastSeqRef = useRef<number>(1)
  const toastTimersRef = useRef<Map<number, ReturnType<typeof setTimeout>>>(new Map())
  const [systemPrefersDark, setSystemPrefersDark] = useState<boolean>(false)

  const dismissToast = (id: number): void => {
    const timer = toastTimersRef.current.get(id)
    if (timer) {
      clearTimeout(timer)
      toastTimersRef.current.delete(id)
    }
    setToasts((prev) => prev.filter((item) => item.id !== id))
  }

  const pushToast = (tone: 'success' | 'danger', message: string): void => {
    const id = toastSeqRef.current
    toastSeqRef.current += 1
    setToasts((prev) => [...prev.slice(-3), { id, tone, message }])
    const durationMs = tone === 'danger' ? 6000 : 3500
    const timer = setTimeout(() => {
      dismissToast(id)
    }, durationMs)
    toastTimersRef.current.set(id, timer)
  }

  useEffect(() => {
    return () => {
      for (const timer of toastTimersRef.current.values()) {
        clearTimeout(timer)
      }
      toastTimersRef.current.clear()
    }
  }, [])

  useEffect(() => {
    ensureGatStylesMounted(undefined, pluginStyleOwnerId)
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      const mql = window.matchMedia('(prefers-color-scheme: dark)')
      setSystemPrefersDark(mql.matches)
      const listener = (e: MediaQueryListEvent): void => {
        setSystemPrefersDark(e.matches)
      }
      mql.addEventListener('change', listener)
      return () => {
        mql.removeEventListener('change', listener)
      }
    }
    return undefined
  }, [pluginStyleOwnerId])

  const reloadBootstrap = async (): Promise<void> => {
    try {
      const boot = await api.getBootstrap()
      setSettings(boot.settings)
      setOperations(boot.operations)
      setRateLimits(boot.rateLimits)
      if (!selectedRepoId && (boot.settings.activeRepoId || boot.settings.repositories[0])) {
        setSelectedRepoId(boot.settings.activeRepoId ?? boot.settings.repositories[0]?.id ?? null)
      }
    } catch (error) {
      let msg = String(error)
      if (error instanceof Error) {
        msg = error.message
      }
      setBootstrapError(msg)
      pushToast('danger', msg)
    }
  }

  useEffect(() => {
    void reloadBootstrap()
  }, [])

  // 解析最终生效的深浅主题（优先用户显式设置，否则跟随宿主或系统媒体查询）
  let resolvedTheme: 'light' | 'dark' = 'light'
  if (settings?.theme === 'dark') {
    resolvedTheme = 'dark'
  } else if (settings?.theme === 'light') {
    resolvedTheme = 'light'
  } else if (hostTheme) {
    resolvedTheme = hostTheme
  } else if (typeof document !== 'undefined' && document.body.hasAttribute('data-ds-dark-theme')) {
    resolvedTheme = 'dark'
  } else if (systemPrefersDark) {
    resolvedTheme = 'dark'
  }

  if (!settings) {
    return (
      <div className="gat-root" data-gat-theme={resolvedTheme}>
        <div className="gat-container">
          {bootstrapError ? (
            <div className="gat-banner" data-tone="danger">
              <span>{bootstrapError}</span>
            </div>
          ) : (
            <div className="gat-empty">正在加载 GitHub Actions 管理中心...</div>
          )}
        </div>
      </div>
    )
  }

  const dict = getDict(settings.language)
  const activeRepo = settings.repositories.find((r) => r.id === selectedRepoId) ?? settings.repositories[0] ?? null

  const handleNavigateRepo = (target: OverviewNavigateTarget): void => {
    setSelectedRepoId(target.repoConfigId)
    setRepoSubTab(target.subTab)
    setFocusRunId(target.runId)
    setFocusWorkflowId(target.workflowId)
    setMainTab('repository')
    void api.updatePreferences({ activeRepoId: target.repoConfigId }).then(setSettings).catch(() => undefined)
  }

  const showNotice = (msg: string): void => {
    pushToast('success', msg)
  }

  const showError = (msg: string): void => {
    pushToast('danger', msg)
  }

  if (compactWidget) {
    return (
      <div className="gat-root" data-gat-theme={resolvedTheme} data-gat-widget="true">
        <div className="gat-widget-container">
          <OverviewView
            api={api}
            settings={settings}
            compactWidget={true}
            onNavigateRepo={handleNavigateRepo}
            onOpenSettings={() => {
              if (onOpenDashboardFromWidget) {
                onOpenDashboardFromWidget()
              }
            }}
            onOpenRepoPicker={() => {
              if (onOpenDashboardFromWidget) {
                onOpenDashboardFromWidget()
              }
            }}
            onOpenDashboardFromWidget={onOpenDashboardFromWidget}
            onError={showError}
          />
        </div>
      </div>
    )
  }

  return (
    <div className="gat-root" data-gat-theme={resolvedTheme}>
      <div className="gat-container">
        <header className="gat-topbar">
          <div className="gat-brand">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="12" cy="12" r="9" />
              <polygon points="10 8 16 12 10 16 10 8" />
            </svg>
            <h1 className="gat-brand-title">{dict.appTitle}</h1>
          </div>

          <nav className="gat-nav" aria-label="Primary Navigation">
            <button
              type="button"
              className="gat-nav-btn"
              data-active={mainTab === 'overview' ? 'true' : 'false'}
              onClick={() => { setMainTab('overview') }}
            >
              {dict.navOverview}
            </button>
            <button
              type="button"
              className="gat-nav-btn"
              data-active={mainTab === 'repository' ? 'true' : 'false'}
              onClick={() => { setMainTab('repository') }}
            >
              {dict.navRepository}
            </button>
            <button
              type="button"
              className="gat-nav-btn"
              data-active={mainTab === 'settings' ? 'true' : 'false'}
              onClick={() => {
                void reloadBootstrap()
                setMainTab('settings')
              }}
            >
              {dict.navSettings}
            </button>
          </nav>
        </header>

        {toasts.length > 0 ? (
          <div className="gat-toast-stack" role="status" aria-live="polite">
            {toasts.map((toast) => (
              <div key={toast.id} className="gat-toast" data-tone={toast.tone}>
                <span style={{ wordBreak: 'break-word' }}>{toast.message}</span>
                <button
                  type="button"
                  className="gat-toast-close"
                  aria-label="关闭提示"
                  onClick={() => {
                    dismissToast(toast.id)
                  }}
                >
                  ×
                </button>
              </div>
            ))}
          </div>
        ) : null}

        <main className="gat-page-body">
          {mainTab === 'overview' ? (
          <OverviewView
            api={api}
            settings={settings}
            onNavigateRepo={handleNavigateRepo}
            onOpenSettings={() => { setMainTab('settings') }}
            onOpenRepoPicker={() => {
              if (settings.accounts.length === 0) {
                setMainTab('settings')
              } else {
                setRepoPickerOpen(true)
              }
            }}
            onError={showError}
          />
        ) : null}

        {mainTab === 'repository' ? (
          <RepositoryView
            api={api}
            settings={settings}
            activeRepo={activeRepo}
            subTab={repoSubTab}
            focusRunId={focusRunId}
            focusWorkflowId={focusWorkflowId}
            onSubTabChange={setRepoSubTab}
            onSelectRepo={(repoId) => {
              setSelectedRepoId(repoId)
              setFocusRunId(undefined)
              setFocusWorkflowId(undefined)
              void api.updatePreferences({ activeRepoId: repoId }).then(setSettings).catch(() => undefined)
            }}
            onOpenRepoPicker={() => {
              if (settings.accounts.length === 0) {
                setMainTab('settings')
              } else {
                setRepoPickerOpen(true)
              }
            }}
            onSettingsUpdated={setSettings}
            onCopyText={onCopyText}
            onOpenExternal={onOpenExternal}
            onError={showError}
            onNotice={showNotice}
          />
        ) : null}

        {mainTab === 'settings' ? (
          <SettingsView
            api={api}
            settings={settings}
            operations={operations}
            rateLimits={rateLimits}
            onSettingsUpdated={setSettings}
            onReloadBootstrap={reloadBootstrap}
            onError={showError}
            onNotice={showNotice}
          />
        ) : null}
        </main>

        {repoPickerOpen ? (
          <RepoDiscoveryModal
            api={api}
            settings={settings}
            onClose={() => { setRepoPickerOpen(false) }}
            onSettingsUpdated={setSettings}
            onRepoAdded={(repoConfigId) => {
              setSelectedRepoId(repoConfigId)
              setMainTab('repository')
            }}
            onError={showError}
          />
        ) : null}
      </div>
    </div>
  )
}
