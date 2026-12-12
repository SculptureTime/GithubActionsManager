import { useEffect, useState, type ReactNode } from 'react'
import type { AttentionItem, GitHubActionsClientBridge, ManagerSettings, OverviewSnapshot } from '@gat/core'
import { PaginationBar } from '../components/PaginationBar.tsx'
import { describeRunState, formatDurationSeconds, formatLocalTime, getDict } from '../i18n.ts'

export interface OverviewNavigateTarget {
  repoConfigId: string
  subTab: 'workflows' | 'runs' | 'schedule' | 'params'
  runId?: number
  workflowId?: number
}

export interface OverviewViewProps {
  api: GitHubActionsClientBridge
  settings: ManagerSettings
  compactWidget?: boolean
  onNavigateRepo: (target: OverviewNavigateTarget) => void
  onOpenSettings: () => void
  onOpenRepoPicker: () => void
  onOpenDashboardFromWidget?: () => void
  onError: (msg: string) => void
}

/**
 * 跨仓库执行总览页面（同时兼容 Hanako 紧凑侧栏/画布 Widget 模式）。
 */
export function OverviewView(props: OverviewViewProps): ReactNode {
  const { api, settings, compactWidget, onNavigateRepo, onOpenSettings, onOpenRepoPicker, onError } = props
  const dict = getDict(settings.language)
  const [snapshot, setSnapshot] = useState<OverviewSnapshot | null>(null)
  const [loading, setLoading] = useState<boolean>(false)
  const [recentPage, setRecentPage] = useState<number>(1)
  const [recentPageSize, setRecentPageSize] = useState<number>(8)
  const [attentionPage, setAttentionPage] = useState<number>(1)

  const loadOverview = async (forceRefresh: boolean): Promise<void> => {
    if (settings.accounts.length === 0) {
      return
    }
    setLoading(true)
    try {
      const data = await api.getOverview({ forceRefresh })
      setSnapshot(data)
    } catch (error) {
      let msg = String(error)
      if (error instanceof Error) {
        msg = error.message
      }
      onError(msg)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void loadOverview(false)
    if (settings.accounts.length === 0) {
      return undefined
    }
    const intervalMs = Math.max(15, settings.polling.overviewIntervalSec) * 1000
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return
      }
      void loadOverview(false)
    }, intervalMs)
    return () => {
      clearInterval(timer)
    }
  }, [settings.accounts.length, settings.repositories.length, settings.polling.overviewIntervalSec])

  if (settings.accounts.length === 0) {
    return (
      <div className="gat-card gat-empty">
        <p style={{ marginBottom: '12px' }}>{dict.noAccountsHint}</p>
        <button type="button" className="gat-btn gat-btn-primary" onClick={onOpenSettings}>
          {dict.goConfigureAccount}
        </button>
      </div>
    )
  }

  const handleAttentionClick = (item: AttentionItem): void => {
    if (item.kind === 'failed_run' && item.runId) {
      onNavigateRepo({
        repoConfigId: item.repositoryId,
        subTab: 'runs',
        runId: item.runId,
        workflowId: item.workflowId,
      })
    } else {
      onNavigateRepo({
        repoConfigId: item.repositoryId,
        subTab: 'schedule',
        workflowId: item.workflowId,
      })
    }
  }

  if (compactWidget) {
    return (
      <div>
        <div className="gat-stats-grid" style={{ gridTemplateColumns: 'repeat(3, 1fr)', marginBottom: '12px' }}>
          <div className="gat-card" style={{ padding: '10px' }}>
            <div className="gat-stat-label">{dict.runningNow}</div>
            <div className="gat-stat-value" style={{ fontSize: '18px' }}>{snapshot?.runningCount ?? 0}</div>
          </div>
          <div className="gat-card" style={{ padding: '10px' }}>
            <div className="gat-stat-label">{dict.todaySuccess}</div>
            <div className="gat-stat-value" style={{ fontSize: '18px', color: 'var(--gat-success)' }}>{snapshot?.todaySuccessCount ?? 0}</div>
          </div>
          <div className="gat-card" style={{ padding: '10px' }}>
            <div className="gat-stat-label">{dict.todayFailed}</div>
            <div className="gat-stat-value" style={{ fontSize: '18px', color: 'var(--gat-danger)' }}>{snapshot?.todayFailureCount ?? 0}</div>
          </div>
        </div>
        <div className="gat-list" style={{ marginBottom: '12px' }}>
          {(snapshot?.recentRuns ?? []).slice(0, 4).map((run) => {
            const st = describeRunState(run.normalizedState, settings.language)
            return (
              <div
                key={run.id}
                className="gat-list-item"
                data-clickable="true"
                onClick={() => {
                  onNavigateRepo({ repoConfigId: run.repoConfigId, subTab: 'runs', runId: run.id })
                }}
              >
                <div className="gat-item-main">
                  <div className="gat-item-title">{run.name}</div>
                  <div className="gat-item-sub">{run.repositoryFullName} · {formatLocalTime(run.createdAt)}</div>
                </div>
                <span className="gat-badge" data-tone={st.tone}>{st.label}</span>
              </div>
            )
          })}
        </div>
        {props.onOpenDashboardFromWidget ? (
          <button type="button" className="gat-btn gat-btn-primary" style={{ width: '100%' }} onClick={props.onOpenDashboardFromWidget}>
            打开完整管理中心
          </button>
        ) : null}
      </div>
    )
  }

  return (
    <div className="gat-page-fill">
      <div className="gat-section-header">
        <div className="gat-row">
          <span className="gat-hint">
            只轮询已关注且开启监控的仓库 · 上次刷新：{snapshot ? formatLocalTime(snapshot.fetchedAt) : '-'}
          </span>
        </div>
        <div className="gat-row">
          <button type="button" className="gat-btn" onClick={onOpenRepoPicker}>
            + {dict.addOrDiscoverRepo}
          </button>
          <button
            type="button"
            className="gat-btn"
            disabled={loading}
            onClick={() => {
              void loadOverview(true)
            }}
          >
            {loading ? '刷新中...' : dict.refresh}
          </button>
        </div>
      </div>

      <div className="gat-stats-grid">
        <div className="gat-card">
          <div className="gat-stat-label">{dict.watchedRepos}</div>
          <div className="gat-stat-value">{snapshot?.watchedRepoCount ?? settings.repositories.length}</div>
        </div>
        <div className="gat-card">
          <div className="gat-stat-label">{dict.runningNow}</div>
          <div className="gat-stat-value" style={{ color: 'var(--gat-accent)' }}>{snapshot?.runningCount ?? 0}</div>
        </div>
        <div className="gat-card">
          <div className="gat-stat-label">{dict.todaySuccess}</div>
          <div className="gat-stat-value" style={{ color: 'var(--gat-success)' }}>{snapshot?.todaySuccessCount ?? 0}</div>
        </div>
        <div className="gat-card">
          <div className="gat-stat-label">{dict.todayFailed}</div>
          <div className="gat-stat-value" style={{ color: 'var(--gat-danger)' }}>{snapshot?.todayFailureCount ?? 0}</div>
        </div>
      </div>

      {snapshot && snapshot.attentionItems.length > 0 ? (
        <div className="gat-card" style={{ marginBottom: '16px', borderColor: 'var(--gat-warn)' }}>
          <div className="gat-section-header">
            <h3 className="gat-section-title">{dict.attentionTitle} ({snapshot.attentionItems.length})</h3>
          </div>
          <div className="gat-list">
            {snapshot.attentionItems.slice((attentionPage - 1) * 5, attentionPage * 5).map((item) => {
              let tone: 'danger' | 'warn' = 'warn'
              let badgeLabel = '调度异常'
              if (item.kind === 'failed_run') {
                tone = 'danger'
                badgeLabel = '构建失败'
              } else if (item.kind === 'disabled_inactivity') {
                tone = 'danger'
                badgeLabel = '60天休眠'
              }
              return (
                <div
                  key={item.id}
                  className="gat-list-item"
                  data-clickable="true"
                  onClick={() => {
                    handleAttentionClick(item)
                  }}
                >
                  <div className="gat-item-main">
                    <div className="gat-item-title">{item.title}</div>
                    <div className="gat-item-sub">{item.detail}</div>
                  </div>
                  <span className="gat-badge" data-tone={tone}>{badgeLabel}</span>
                </div>
              )
            })}
          </div>
          {snapshot.attentionItems.length > 5 ? (
            <PaginationBar
              page={attentionPage}
              pageSize={5}
              totalItems={snapshot.attentionItems.length}
              onPageChange={setAttentionPage}
            />
          ) : null}
        </div>
      ) : null}

      {settings.repositories.length === 0 ? (
        <div className="gat-card gat-empty" style={{ flex: 1 }}>
          <p style={{ marginBottom: '12px' }}>当前尚未添加关注仓库，添加后即可在此集中查看构建与定时调度状态。</p>
          <button type="button" className="gat-btn gat-btn-primary" onClick={onOpenRepoPicker}>
            + 选择或输入关注仓库
          </button>
        </div>
      ) : (
        <div className="gat-two-col" style={{ flex: 1, minHeight: 0 }}>
          <div className="gat-card gat-card-fill">
            <div className="gat-section-header" style={{ flexShrink: 0 }}>
              <h3 className="gat-section-title">{dict.watchedRepos} ({settings.repositories.length})</h3>
            </div>
            <div className="gat-list gat-scroll-area">
              {(snapshot?.repoStatuses ?? settings.repositories.map((repo) => ({ repo, latestRun: null, runningCount: 0, error: undefined }))).map((entry) => {
                const latestState = entry.latestRun ? describeRunState(entry.latestRun.normalizedState, settings.language) : null
                return (
                  <div
                    key={entry.repo.id}
                    className="gat-list-item"
                    data-clickable="true"
                    onClick={() => {
                      onNavigateRepo({ repoConfigId: entry.repo.id, subTab: 'workflows' })
                    }}
                  >
                    <div className="gat-item-main">
                      <div className="gat-row">
                        <span className="gat-item-title">{entry.repo.fullName}</span>
                        {entry.repo.isPrivate ? <span className="gat-badge">Private</span> : null}
                        {entry.repo.isFork ? <span className="gat-badge" data-tone="warn">Fork</span> : null}
                      </div>
                      <div className="gat-item-sub">
                        默认分支 <span className="gat-code-inline">{entry.repo.defaultBranch}</span>
                        {entry.latestRun ? ` · 最近：${entry.latestRun.name} (#${String(entry.latestRun.runNumber)})` : ' · 暂无运行记录'}
                      </div>
                      {entry.error ? (
                        <div className="gat-item-sub" style={{ color: 'var(--gat-danger)' }}>{entry.error}</div>
                      ) : null}
                    </div>
                    <div className="gat-row">
                      {entry.runningCount > 0 ? (
                        <span className="gat-badge" data-tone="accent">运行中 {entry.runningCount}</span>
                      ) : null}
                      {latestState ? (
                        <span className="gat-badge" data-tone={latestState.tone}>{latestState.label}</span>
                      ) : (
                        <span className="gat-badge">无记录</span>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          </div>

          <div className="gat-card gat-card-fill">
            <div className="gat-section-header" style={{ flexShrink: 0 }}>
              <h3 className="gat-section-title">
                {dict.recentRunsTitle} {snapshot && snapshot.recentRuns.length > 0 ? `(${String(snapshot.recentRuns.length)})` : ''}
              </h3>
            </div>
            {(!snapshot || snapshot.recentRuns.length === 0) ? (
              <div className="gat-empty">暂无最近运行记录</div>
            ) : (
              <div className="gat-page-fill">
                <div className="gat-list gat-scroll-area">
                  {snapshot.recentRuns.slice((recentPage - 1) * recentPageSize, recentPage * recentPageSize).map((run) => {
                    const st = describeRunState(run.normalizedState, settings.language)
                    return (
                      <div
                        key={`${run.repoConfigId}-${String(run.id)}`}
                        className="gat-list-item"
                        data-clickable="true"
                        onClick={() => {
                          onNavigateRepo({
                            repoConfigId: run.repoConfigId,
                            subTab: 'runs',
                            runId: run.id,
                            workflowId: run.workflowId,
                          })
                        }}
                      >
                        <div className="gat-item-main">
                          <div className="gat-item-title">
                            {run.name} <span className="gat-hint">#{run.runNumber}</span>
                          </div>
                          <div className="gat-item-sub">
                            {run.repositoryFullName} · 分支 <span className="gat-code-inline">{run.headBranch}</span> · {run.event} · 耗时 {formatDurationSeconds(run.durationSeconds)} · {formatLocalTime(run.createdAt)}
                          </div>
                        </div>
                        <span className="gat-badge" data-tone={st.tone}>{st.label}</span>
                      </div>
                    )
                  })}
                </div>
                <PaginationBar
                  page={recentPage}
                  pageSize={recentPageSize}
                  totalItems={snapshot.recentRuns.length}
                  pageSizeOptions={[8, 15, 30]}
                  onPageChange={setRecentPage}
                  onPageSizeChange={(nextSize) => {
                    setRecentPageSize(nextSize)
                    setRecentPage(1)
                  }}
                />
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
