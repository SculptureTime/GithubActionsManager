import { useEffect, useState, type ReactNode } from 'react'
import type {
  GitHubActionsClientBridge,
  ManagerSettings,
  RepositoryConfig,
  WorkflowSummary,
} from '@gat/core'
import { DynamicDispatchModal } from '../components/DynamicDispatchModal.tsx'
import { PaginationBar } from '../components/PaginationBar.tsx'
import { RunsAndLogsPanel } from '../components/RunsAndLogsPanel.tsx'
import { ScheduleDoctorPanel } from '../components/ScheduleDoctorPanel.tsx'
import { VariablesSecretsPanel } from '../components/VariablesSecretsPanel.tsx'
import { describeRunState, describeWorkflowState, formatLocalTime, getDict } from '../i18n.ts'

export type RepoSubTab = 'workflows' | 'runs' | 'schedule' | 'params'

export interface RepositoryViewProps {
  api: GitHubActionsClientBridge
  settings: ManagerSettings
  activeRepo: RepositoryConfig | null
  subTab: RepoSubTab
  focusRunId?: number
  focusWorkflowId?: number
  onSubTabChange: (tab: RepoSubTab) => void
  onSelectRepo: (repoConfigId: string) => void
  onOpenRepoPicker: () => void
  onSettingsUpdated: (next: ManagerSettings) => void
  onCopyText?: (text: string) => Promise<void>
  onOpenExternal?: (url: string) => void
  onError: (msg: string) => void
  onNotice: (msg: string) => void
}

/**
 * 单仓库管理主视图：顶栏切换关注仓库，下方整合“工作流”、“运行记录与日志”、“定时任务诊断”与“变量与密钥”四个子标签页。
 */
export function RepositoryView(props: RepositoryViewProps): ReactNode {
  const {
    api,
    settings,
    activeRepo,
    subTab,
    focusRunId,
    focusWorkflowId,
    onSubTabChange,
    onSelectRepo,
    onOpenRepoPicker,
    onSettingsUpdated,
    onCopyText,
    onOpenExternal,
    onError,
    onNotice,
  } = props

  const dict = getDict(settings.language)
  const [workflows, setWorkflows] = useState<WorkflowSummary[]>([])
  const [wfPage, setWfPage] = useState<number>(1)
  const [wfPageSize, setWfPageSize] = useState<number>(8)
  const [loadingWfs, setLoadingWfs] = useState<boolean>(false)
  const [dispatchTarget, setDispatchTarget] = useState<WorkflowSummary | null>(null)
  const [yamlViewer, setYamlViewer] = useState<{ title: string; content: string } | null>(null)
  const [confirmToggleWf, setConfirmToggleWf] = useState<{ wf: WorkflowSummary; enable: boolean } | null>(null)
  const [selectedRunIdOverride, setSelectedRunIdOverride] = useState<number | undefined>(focusRunId)
  const [selectedWfIdOverride, setSelectedWfIdOverride] = useState<number | undefined>(focusWorkflowId)

  useEffect(() => {
    setSelectedRunIdOverride(focusRunId)
  }, [focusRunId])

  useEffect(() => {
    setSelectedWfIdOverride(focusWorkflowId)
  }, [focusWorkflowId])

  const loadWorkflows = async (): Promise<void> => {
    if (!activeRepo) {
      return
    }
    setLoadingWfs(true)
    try {
      const list = await api.listWorkflows({
        repoConfigId: activeRepo.id,
        includeYamlMetadata: true,
      })
      setWorkflows(list)
    } catch (error) {
      let msg = String(error)
      if (error instanceof Error) {
        msg = error.message
      }
      onError(msg)
    } finally {
      setLoadingWfs(false)
    }
  }

  useEffect(() => {
    setWfPage(1)
    void loadWorkflows()
  }, [activeRepo?.id])

  if (!activeRepo) {
    return (
      <div className="gat-card gat-empty">
        <p style={{ marginBottom: '12px' }}>当前尚未选中关注仓库，请先添加或选择一个 GitHub 仓库。</p>
        <button type="button" className="gat-btn gat-btn-primary" onClick={onOpenRepoPicker}>
          + {dict.addOrDiscoverRepo}
        </button>
      </div>
    )
  }

  const handleViewReadonlyYaml = async (wf: WorkflowSummary): Promise<void> => {
    try {
      const res = await api.getWorkflowSchema({
        repoConfigId: activeRepo.id,
        workflowId: wf.id,
        ref: activeRepo.defaultBranch,
      })
      setYamlViewer({
        title: `${wf.name} (${activeRepo.defaultBranch}:${wf.path})`,
        content: res.parsed.rawYaml,
      })
    } catch (error) {
      let msg = String(error)
      if (error instanceof Error) {
        msg = error.message
      }
      onError(msg)
    }
  }

  const handleConfirmToggleWorkflow = async (): Promise<void> => {
    if (!confirmToggleWf) {
      return
    }
    const { wf, enable } = confirmToggleWf
    setConfirmToggleWf(null)
    try {
      await api.setWorkflowEnabled({
        repoConfigId: activeRepo.id,
        workflowId: wf.id,
        enabled: enable,
        source: 'ui',
      })
      onNotice(`已${enable ? '启用' : '禁用'}工作流 ${wf.name}`)
      await loadWorkflows()
    } catch (error) {
      let msg = String(error)
      if (error instanceof Error) {
        msg = error.message
      }
      onError(msg)
    }
  }

  return (
    <div className="gat-page-fill">
      <div className="gat-card" style={{ marginBottom: '14px', flexShrink: 0 }}>
        <div className="gat-row" style={{ justifyContent: 'space-between' }}>
          <div className="gat-row">
            <label className="gat-label">当前仓库：</label>
            <select
              className="gat-select"
              value={activeRepo.id}
              onChange={(e) => {
                onSelectRepo(e.target.value)
              }}
            >
              {settings.repositories.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.favorite ? '[置顶] ' : ''}{r.fullName}
                </option>
              ))}
            </select>

            <span className="gat-badge">默认分支: {activeRepo.defaultBranch}</span>
            {activeRepo.isFork ? <span className="gat-badge" data-tone="warn">Fork</span> : null}
            {activeRepo.isPrivate ? <span className="gat-badge">Private</span> : null}

            <button
              type="button"
              className="gat-btn"
              onClick={() => {
                void api.updateRepositoryConfig({
                  repoConfigId: activeRepo.id,
                  favorite: !activeRepo.favorite,
                }).then(onSettingsUpdated)
              }}
            >
              {activeRepo.favorite ? '取消置顶' : '收藏置顶'}
            </button>
          </div>

          <div className="gat-row">
            <button type="button" className="gat-btn" onClick={onOpenRepoPicker}>
              + {dict.addOrDiscoverRepo}
            </button>
            {activeRepo.htmlUrl && onOpenExternal ? (
              <button type="button" className="gat-btn" onClick={() => { onOpenExternal(`${activeRepo.htmlUrl}/actions`) }}>
                GitHub Actions 原页
              </button>
            ) : null}
          </div>
        </div>
      </div>

      <div className="gat-subtabs">
        <button
          type="button"
          className="gat-subtab-btn"
          data-active={subTab === 'workflows' ? 'true' : 'false'}
          onClick={() => { onSubTabChange('workflows') }}
        >
          {dict.tabWorkflows} ({workflows.length})
        </button>
        <button
          type="button"
          className="gat-subtab-btn"
          data-active={subTab === 'runs' ? 'true' : 'false'}
          onClick={() => { onSubTabChange('runs') }}
        >
          {dict.tabRuns}
        </button>
        <button
          type="button"
          className="gat-subtab-btn"
          data-active={subTab === 'schedule' ? 'true' : 'false'}
          onClick={() => { onSubTabChange('schedule') }}
        >
          {dict.tabSchedule}
        </button>
        <button
          type="button"
          className="gat-subtab-btn"
          data-active={subTab === 'params' ? 'true' : 'false'}
          onClick={() => { onSubTabChange('params') }}
        >
          {dict.tabParams}
        </button>
      </div>

      {subTab === 'workflows' ? (
        <div className="gat-card gat-card-fill">
          <div className="gat-section-header" style={{ flexShrink: 0 }}>
            <h3 className="gat-section-title">工作流列表 · {activeRepo.fullName}</h3>
            <button type="button" className="gat-btn" disabled={loadingWfs} onClick={() => { void loadWorkflows() }}>
              {loadingWfs ? '加载中...' : dict.refresh}
            </button>
          </div>

          {workflows.length === 0 && !loadingWfs ? (
            <div className="gat-empty">该仓库 .github/workflows 下暂未发现工作流</div>
          ) : (
            <div className="gat-page-fill">
              <div className="gat-list gat-scroll-area">
                {workflows.slice((wfPage - 1) * wfPageSize, wfPage * wfPageSize).map((wf) => {
                const wfState = describeWorkflowState(wf.state, settings.language)
                const latestState = wf.latestRun ? describeRunState(wf.latestRun.normalizedState, settings.language) : null
                const cronSummary = (wf.schedules ?? []).map((s) => `${s.cron} [${s.timezone}]`).join(', ')
                return (
                  <div key={wf.id} className="gat-list-item">
                    <div className="gat-item-main">
                      <div className="gat-row">
                        <span className="gat-item-title">{wf.name}</span>
                        <span className="gat-badge" data-tone={wfState.tone}>{wfState.label}</span>
                        {latestState ? (
                          <span className="gat-badge" data-tone={latestState.tone}>最近: {latestState.label}</span>
                        ) : null}
                      </div>
                      <div className="gat-item-sub">
                        <span className="gat-code-inline">{wf.path}</span>
                        {wf.triggers && wf.triggers.length > 0 ? ` · 触发器: ${wf.triggers.join(', ')}` : ''}
                        {cronSummary ? ` · 定时: ${cronSummary}` : ''}
                        {wf.latestRun ? ` · 上次运行: #${String(wf.latestRun.runNumber)} (${formatLocalTime(wf.latestRun.createdAt)})` : ''}
                      </div>
                    </div>

                    <div className="gat-row">
                      <button
                        type="button"
                        className="gat-btn"
                        onClick={() => {
                          void api.toggleFavoriteWorkflow({ repoConfigId: activeRepo.id, workflowId: wf.id }).then((next) => {
                            onSettingsUpdated(next)
                            void loadWorkflows()
                          })
                        }}
                      >
                        {wf.favorite ? '已置顶' : '置顶'}
                      </button>

                      <button
                        type="button"
                        className="gat-btn"
                        onClick={() => {
                          setSelectedWfIdOverride(wf.id)
                          onSubTabChange('runs')
                        }}
                      >
                        运行记录
                      </button>

                      {((wf.schedules && wf.schedules.length > 0) || wf.state === 'disabled_inactivity' || wf.state === 'disabled_fork') ? (
                        <button
                          type="button"
                          className="gat-btn"
                          onClick={() => {
                            setSelectedWfIdOverride(wf.id)
                            onSubTabChange('schedule')
                          }}
                        >
                          {dict.diagnoseSchedule}
                        </button>
                      ) : null}

                      <button type="button" className="gat-btn" onClick={() => { void handleViewReadonlyYaml(wf) }}>
                        {dict.viewYaml}
                      </button>

                      {wf.state === 'active' ? (
                        <button
                          type="button"
                          className="gat-btn gat-btn-danger"
                          onClick={() => {
                            setConfirmToggleWf({ wf, enable: false })
                          }}
                        >
                          {dict.disable}
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="gat-btn"
                          onClick={() => {
                            setConfirmToggleWf({ wf, enable: true })
                          }}
                        >
                          {dict.enable}
                        </button>
                      )}

                      {wf.hasWorkflowDispatch !== false ? (
                        <button
                          type="button"
                          className="gat-btn gat-btn-primary"
                          onClick={() => {
                            setDispatchTarget(wf)
                          }}
                        >
                          {dict.runWorkflow}
                        </button>
                      ) : null}
                    </div>
                  </div>
                )
              })}
              </div>
              <PaginationBar
                page={wfPage}
                pageSize={wfPageSize}
                totalItems={workflows.length}
                pageSizeOptions={[8, 15, 30]}
                onPageChange={setWfPage}
                onPageSizeChange={(nextSize) => {
                  setWfPageSize(nextSize)
                  setWfPage(1)
                }}
              />
            </div>
          )}
        </div>
      ) : null}

      {subTab === 'runs' ? (
        <RunsAndLogsPanel
          api={api}
          repo={activeRepo}
          settings={settings}
          workflows={workflows}
          initialRunId={selectedRunIdOverride}
          initialWorkflowId={selectedWfIdOverride}
          onCopyText={onCopyText}
          onOpenExternal={onOpenExternal}
          onError={onError}
          onNotice={onNotice}
        />
      ) : null}

      {subTab === 'schedule' ? (
        <ScheduleDoctorPanel
          api={api}
          repo={activeRepo}
          settings={settings}
          workflows={workflows}
          initialWorkflowId={selectedWfIdOverride}
          onTriggerWorkflow={(wf) => {
            setDispatchTarget(wf)
          }}
          onWorkflowChanged={() => {
            void loadWorkflows()
          }}
          onSettingsUpdated={onSettingsUpdated}
          onOpenExternal={onOpenExternal}
          onError={onError}
          onNotice={onNotice}
        />
      ) : null}

      {subTab === 'params' ? (
        <VariablesSecretsPanel
          api={api}
          repo={activeRepo}
          onError={onError}
          onNotice={onNotice}
        />
      ) : null}

      {dispatchTarget ? (
        <DynamicDispatchModal
          api={api}
          repo={activeRepo}
          workflow={dispatchTarget}
          onClose={() => { setDispatchTarget(null) }}
          onSettingsUpdated={onSettingsUpdated}
          onDispatched={(runId, message) => {
            if (message) {
              onNotice(message)
            }
            if (runId) {
              setSelectedRunIdOverride(runId)
              onSubTabChange('runs')
            } else {
              void loadWorkflows()
            }
          }}
          onError={onError}
        />
      ) : null}

      {yamlViewer ? (
        <div className="gat-modal-backdrop">
          <div className="gat-modal" style={{ maxWidth: '820px' }}>
            <div className="gat-section-header">
              <h3 className="gat-section-title">只读 YAML · {yamlViewer.title}</h3>
              <button type="button" className="gat-btn" onClick={() => { setYamlViewer(null) }}>关闭</button>
            </div>
            <div className="gat-log-viewer" style={{ maxHeight: '62vh' }}>
              {yamlViewer.content}
            </div>
          </div>
        </div>
      ) : null}

      {confirmToggleWf ? (
        <div className="gat-modal-backdrop">
          <div className="gat-modal">
            <h3 className="gat-section-title" style={{ marginBottom: '8px' }}>
              确认{confirmToggleWf.enable ? '启用' : '禁用'}工作流
            </h3>
            <p>
              确定要{confirmToggleWf.enable ? '启用' : '禁用'}仓库 <strong>{activeRepo.fullName}</strong> 下的工作流
              <strong> {confirmToggleWf.wf.name} </strong>吗？
              {!confirmToggleWf.enable ? ' 禁用后该工作流的定时任务、代码推送与手动运行都将停止响应。' : ''}
            </p>
            <div className="gat-row" style={{ justifyContent: 'flex-end' }}>
              <button type="button" className="gat-btn" onClick={() => { setConfirmToggleWf(null) }}>取消</button>
              <button
                type="button"
                className={confirmToggleWf.enable ? 'gat-btn gat-btn-primary' : 'gat-btn gat-btn-danger'}
                onClick={() => {
                  void handleConfirmToggleWorkflow()
                }}
              >
                确认{confirmToggleWf.enable ? '启用' : '禁用'}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}
