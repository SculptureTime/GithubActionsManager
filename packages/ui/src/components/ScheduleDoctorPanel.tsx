import { useEffect, useState, type ReactNode } from 'react'
import type {
  CronPreviewResult,
  GitHubActionsClientBridge,
  ManagerSettings,
  RepositoryConfig,
  ScheduleDiagnosticReport,
  WorkflowInputDefinition,
  WorkflowScheduleUpdateResult,
  WorkflowSummary,
} from '@gat/core'
import { formatLocalTime } from '../i18n.ts'

export interface ScheduleDoctorPanelProps {
  api: GitHubActionsClientBridge
  repo: RepositoryConfig
  settings: ManagerSettings
  workflows: WorkflowSummary[]
  initialWorkflowId?: number
  onTriggerWorkflow: (workflow: WorkflowSummary) => void
  onWorkflowChanged: () => void
  onSettingsUpdated: (next: ManagerSettings) => void
  onOpenExternal?: (url: string) => void
  onError: (msg: string) => void
  onNotice?: (msg: string) => void
}

/**
 * 定时任务（on.schedule）7 步证据链诊断与 IANA 时区 Cron 转换面板。
 */
export function ScheduleDoctorPanel(props: ScheduleDoctorPanelProps): ReactNode {
  const { api, repo, settings, workflows, initialWorkflowId, onTriggerWorkflow, onWorkflowChanged, onSettingsUpdated, onOpenExternal, onError, onNotice } = props
  const [selectedWorkflowId, setSelectedWorkflowId] = useState<number>(initialWorkflowId ?? workflows[0]?.id ?? 0)
  const [compareRef, setCompareRef] = useState<string>('')
  const [branches, setBranches] = useState<string[]>([repo.defaultBranch])
  const [report, setReport] = useState<ScheduleDiagnosticReport | null>(null)
  const [loading, setLoading] = useState<boolean>(false)
  const [enabling, setEnabling] = useState<boolean>(false)

  // 修改默认分支 YAML 中的 on.schedule 定时计划（支持预览变更与二次确认提交）
  const [editingSchedule, setEditingSchedule] = useState<boolean>(false)
  const [draftSchedules, setDraftSchedules] = useState<Array<{ cron: string; timezone: string }>>([])
  const [commitMessage, setCommitMessage] = useState<string>('')
  const [scheduleDiff, setScheduleDiff] = useState<WorkflowScheduleUpdateResult | null>(null)
  const [savingSchedule, setSavingSchedule] = useState<boolean>(false)

  // 本地 workflow_dispatch 定时触发器配置表单（绕开 Fork 限制与 GitHub 整点拥堵）
  const [showLocalForm, setShowLocalForm] = useState<boolean>(false)
  const [localName, setLocalName] = useState<string>('')
  const [localWorkflowId, setLocalWorkflowId] = useState<number>(0)
  const [localRef, setLocalRef] = useState<string>(repo.defaultBranch)
  const [localCron, setLocalCron] = useState<string>('7 6 * * *')
  const [localTz, setLocalTz] = useState<string>('Asia/Shanghai')
  const [localInputDefs, setLocalInputDefs] = useState<WorkflowInputDefinition[]>([])
  const [localInputs, setLocalInputs] = useState<Record<string, string | number | boolean>>({})
  const [localCanDispatch, setLocalCanDispatch] = useState<boolean>(true)
  const [localBusyId, setLocalBusyId] = useState<string | null>(null)

  // 内置的交互式 Cron + IANA 时区转换测试器
  const [customCron, setCustomCron] = useState<string>('30 6 * * *')
  const [customTz, setCustomTz] = useState<string>('Asia/Shanghai')
  const [cronPreview, setCronPreview] = useState<CronPreviewResult | null>(null)

  useEffect(() => {
    if (initialWorkflowId) {
      setSelectedWorkflowId(initialWorkflowId)
    } else if (workflows.length > 0 && !workflows.some((w) => w.id === selectedWorkflowId)) {
      const withSchedule = workflows.find((w) => (w.schedules?.length ?? 0) > 0)
      setSelectedWorkflowId(withSchedule?.id ?? workflows[0]?.id ?? 0)
    }
  }, [initialWorkflowId, workflows])

  useEffect(() => {
    void api.listBranchesAndTags({ repoConfigId: repo.id }).then((res) => {
      setBranches(res.branches)
    }).catch(() => undefined)
  }, [repo.id])

  const runDiagnosis = async (wfId: number, refToCompare: string): Promise<void> => {
    if (!wfId) {
      return
    }
    setLoading(true)
    try {
      const res = await api.diagnoseSchedule({
        repoConfigId: repo.id,
        workflowId: wfId,
        compareRef: refToCompare.trim() || undefined,
      })
      setReport(res)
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
    if (selectedWorkflowId > 0) {
      void runDiagnosis(selectedWorkflowId, compareRef)
    }
  }, [repo.id, selectedWorkflowId])

  const handlePreviewCron = async (): Promise<void> => {
    try {
      const res = await api.previewCron({ cron: customCron, timezone: customTz })
      setCronPreview(res)
    } catch (error) {
      let msg = String(error)
      if (error instanceof Error) {
        msg = error.message
      }
      onError(msg)
    }
  }

  const handleQuickEnable = async (): Promise<void> => {
    if (!report) {
      return
    }
    setEnabling(true)
    try {
      await api.setWorkflowEnabled({
        repoConfigId: repo.id,
        workflowId: report.workflowId,
        enabled: true,
        source: 'ui',
      })
      onWorkflowChanged()
      await runDiagnosis(report.workflowId, compareRef)
    } catch (error) {
      let msg = String(error)
      if (error instanceof Error) {
        msg = error.message
      }
      onError(msg)
    } finally {
      setEnabling(false)
    }
  }

  const handleOpenScheduleEditor = (): void => {
    if (!report) {
      return
    }
    if (report.cronPreviews.length > 0) {
      setDraftSchedules(report.cronPreviews.map((cp) => ({ cron: cp.expression, timezone: cp.timezone || 'UTC' })))
    } else {
      setDraftSchedules([{ cron: '7 22 * * *', timezone: 'UTC' }])
    }
    setCommitMessage(`chore: update schedule cron for ${report.workflowName}`)
    setScheduleDiff(null)
    setEditingSchedule(true)
  }

  const handlePreviewScheduleUpdate = async (): Promise<void> => {
    if (!report) {
      return
    }
    setSavingSchedule(true)
    try {
      const preview = await api.updateWorkflowSchedule({
        repoConfigId: repo.id,
        workflowId: report.workflowId,
        schedules: draftSchedules,
        commitMessage,
        dryRun: true,
      })
      setScheduleDiff(preview)
    } catch (error) {
      let msg = String(error)
      if (error instanceof Error) {
        msg = error.message
      }
      onError(msg)
    } finally {
      setSavingSchedule(false)
    }
  }

  const handleCommitScheduleUpdate = async (): Promise<void> => {
    if (!report) {
      return
    }
    setSavingSchedule(true)
    try {
      const res = await api.updateWorkflowSchedule({
        repoConfigId: repo.id,
        workflowId: report.workflowId,
        schedules: draftSchedules,
        commitMessage,
        dryRun: false,
        source: 'ui',
      })
      setEditingSchedule(false)
      setScheduleDiff(null)
      if (onNotice) {
        onNotice(`已提交 Cron 修改到 ${res.branch}（commit ${res.commitSha ? res.commitSha.slice(0, 7) : 'ok'}）`)
      }
      onWorkflowChanged()
      await runDiagnosis(report.workflowId, compareRef)
    } catch (error) {
      let msg = String(error)
      if (error instanceof Error) {
        msg = error.message
      }
      onError(msg)
    } finally {
      setSavingSchedule(false)
    }
  }

  const handleOpenExternalUrl = (url: string): void => {
    if (onOpenExternal) {
      onOpenExternal(url)
    } else if (typeof window !== 'undefined') {
      window.open(url, '_blank', 'noopener,noreferrer')
    }
  }

  useEffect(() => {
    if (!showLocalForm || !localWorkflowId) {
      return
    }
    let cancelled = false
    void api.getWorkflowSchema({ repoConfigId: repo.id, workflowId: localWorkflowId, ref: localRef }).then((res) => {
      if (cancelled) {
        return
      }
      setLocalCanDispatch(res.parsed.hasWorkflowDispatch)
      setLocalInputDefs(res.parsed.inputs)
      const defaults: Record<string, string | number | boolean> = {}
      for (const def of res.parsed.inputs) {
        if (def.defaultValue !== undefined) {
          defaults[def.name] = def.defaultValue
        } else if (def.type === 'boolean') {
          defaults[def.name] = false
        } else if (def.type === 'choice' && def.options && def.options.length > 0) {
          defaults[def.name] = def.options[0] as string
        } else {
          defaults[def.name] = ''
        }
      }
      setLocalInputs(defaults)
    }).catch(() => {
      if (!cancelled) {
        setLocalInputDefs([])
        setLocalInputs({})
        setLocalCanDispatch(true)
      }
    })
    return () => {
      cancelled = true
    }
  }, [showLocalForm, repo.id, localWorkflowId, localRef])

  const handleOpenLocalForm = (): void => {
    const dispatchable = workflows.filter((w) => w.hasWorkflowDispatch !== false)
    let targetWf = activeWorkflow
    if (!targetWf || targetWf.hasWorkflowDispatch === false) {
      targetWf = dispatchable[0] ?? workflows[0]
    }
    setLocalWorkflowId(targetWf?.id ?? selectedWorkflowId)
    setLocalName(targetWf ? `${targetWf.name} (本地定时)` : '本地定时触发')
    setLocalRef(repo.defaultBranch)
    setLocalInputDefs([])
    setLocalInputs({})
    setLocalCanDispatch(targetWf ? targetWf.hasWorkflowDispatch !== false : true)
    if (report && report.cronPreviews[0]) {
      setLocalCron(report.cronPreviews[0].expression)
      setLocalTz(report.cronPreviews[0].timezone || 'UTC')
    } else {
      setLocalCron('7 6 * * *')
      setLocalTz('Asia/Shanghai')
    }
    setShowLocalForm(true)
  }

  const handleSaveLocalSchedule = async (): Promise<void> => {
    if (!localWorkflowId) {
      onError('请选择要定时触发的工作流')
      return
    }
    if (!localCanDispatch) {
      onError('所选工作流未声明 on.workflow_dispatch，无法通过本地定时触发')
      return
    }
    setLocalBusyId('create')
    try {
      const res = await api.saveLocalSchedule({
        name: localName,
        repoConfigId: repo.id,
        workflowId: localWorkflowId,
        ref: localRef,
        inputs: localInputs,
        cron: localCron,
        timezone: localTz,
        enabled: true,
      })
      onSettingsUpdated(res.settings)
      setShowLocalForm(false)
      if (onNotice) {
        onNotice(`已创建本地定时触发器「${res.schedule.name}」（${res.schedule.cron} [${res.schedule.timezone}]）`)
      }
    } catch (error) {
      let msg = String(error)
      if (error instanceof Error) {
        msg = error.message
      }
      onError(msg)
    } finally {
      setLocalBusyId(null)
    }
  }

  const handleToggleLocalSchedule = async (scheduleId: string, enabled: boolean): Promise<void> => {
    setLocalBusyId(scheduleId)
    try {
      const next = await api.toggleLocalSchedule({ scheduleId, enabled })
      onSettingsUpdated(next)
      if (onNotice) {
        onNotice(enabled ? '已启用本地定时触发器' : '已暂停本地定时触发器')
      }
    } catch (error) {
      let msg = String(error)
      if (error instanceof Error) {
        msg = error.message
      }
      onError(msg)
    } finally {
      setLocalBusyId(null)
    }
  }

  const handleDeleteLocalSchedule = async (scheduleId: string): Promise<void> => {
    setLocalBusyId(scheduleId)
    try {
      const next = await api.deleteLocalSchedule({ scheduleId })
      onSettingsUpdated(next)
      if (onNotice) {
        onNotice('已删除本地定时触发器')
      }
    } catch (error) {
      let msg = String(error)
      if (error instanceof Error) {
        msg = error.message
      }
      onError(msg)
    } finally {
      setLocalBusyId(null)
    }
  }

  const handleTriggerLocalNow = async (scheduleId: string): Promise<void> => {
    setLocalBusyId(scheduleId)
    try {
      const res = await api.triggerLocalScheduleNow({ scheduleId })
      onSettingsUpdated(res.settings)
      if (onNotice) {
        onNotice(res.outcome.message)
      }
    } catch (error) {
      let msg = String(error)
      if (error instanceof Error) {
        msg = error.message
      }
      onError(msg)
    } finally {
      setLocalBusyId(null)
    }
  }

  const repoLocalSchedules = (settings.localSchedules ?? []).filter((s) => s.repoConfigId === repo.id)
  const activeWorkflow = workflows.find((w) => w.id === selectedWorkflowId)

  let bannerTone: 'success' | 'warn' | 'danger' = 'success'
  if (report?.verdict === 'confirmed_issue') {
    bannerTone = 'danger'
  } else if (report?.verdict === 'suspected_missed' || report?.verdict === 'inconclusive') {
    bannerTone = 'warn'
  }

  return (
    <div>
      <div className="gat-card" style={{ marginBottom: '14px' }}>
        <div className="gat-row" style={{ justifyContent: 'space-between' }}>
          <div className="gat-row">
            <label className="gat-label">目标工作流：</label>
            <select
              className="gat-select"
              value={selectedWorkflowId}
              onChange={(e) => {
                setSelectedWorkflowId(Number(e.target.value))
              }}
            >
              {workflows.map((wf) => (
                <option key={wf.id} value={wf.id}>
                  {wf.name} ({wf.path})
                </option>
              ))}
            </select>

            <label className="gat-label" style={{ marginLeft: '8px' }}>对比特性分支（可选）：</label>
            <select
              className="gat-select"
              value={compareRef}
              onChange={(e) => {
                setCompareRef(e.target.value)
              }}
            >
              <option value="">仅检查默认分支 ({repo.defaultBranch})</option>
              {branches.filter((b) => b !== repo.defaultBranch).map((b) => (
                <option key={b} value={b}>{b}</option>
              ))}
            </select>
          </div>

          <div className="gat-row">
            <button
              type="button"
              className="gat-btn gat-btn-primary"
              disabled={loading || !selectedWorkflowId}
              onClick={() => {
                void runDiagnosis(selectedWorkflowId, compareRef)
              }}
            >
              {loading ? '诊断中...' : '重新执行 7 步诊断'}
            </button>
            {activeWorkflow && activeWorkflow.hasWorkflowDispatch ? (
              <button
                type="button"
                className="gat-btn"
                onClick={() => {
                  onTriggerWorkflow(activeWorkflow)
                }}
              >
                手动触发验证
              </button>
            ) : null}
          </div>
        </div>
      </div>

      {report ? (
        <div>
          <div className="gat-banner" data-tone={bannerTone}>
            <div>
              <div style={{ fontWeight: 700, fontSize: '14px', marginBottom: '4px' }}>
                [{report.verdictTitle}] {report.workflowName} · 默认分支 {report.defaultBranch}
              </div>
              <div>{report.verdictSummary}</div>
              {report.recommendations.length > 0 ? (
                <ul style={{ margin: '8px 0 0', paddingLeft: '18px' }}>
                  {report.recommendations.map((rec, i) => (
                    <li key={i}>{rec}</li>
                  ))}
                </ul>
              ) : null}
            </div>
            <div className="gat-row" style={{ flexShrink: 0 }}>
              {repo.isFork && report.verdict !== 'healthy' ? (
                <button
                  type="button"
                  className="gat-btn"
                  onClick={() => {
                    handleOpenExternalUrl(`https://github.com/${repo.fullName}/actions`)
                  }}
                >
                  前往 GitHub 开启 Fork 信任
                </button>
              ) : null}
              {report.canQuickEnable ? (
                <button type="button" className="gat-btn gat-btn-primary" disabled={enabling} onClick={() => { void handleQuickEnable() }}>
                  {enabling ? '启用中...' : '一键重新启用工作流'}
                </button>
              ) : null}
            </div>
          </div>

          <div className="gat-two-col" style={{ marginBottom: '16px' }}>
            <div className="gat-card">
              <div className="gat-section-header">
                <h3 className="gat-section-title">7 步调度证据链核查</h3>
                <span className="gat-hint">诊断时间：{formatLocalTime(report.diagnosedAt)}</span>
              </div>
              <div className="gat-list">
                {report.checks.map((chk) => {
                  let tone: 'success' | 'warn' | 'danger' | 'neutral' = 'neutral'
                  let statusText = '未知'
                  if (chk.status === 'pass') {
                    tone = 'success'
                    statusText = '正常'
                  } else if (chk.status === 'warn') {
                    tone = 'warn'
                    statusText = '警告'
                  } else if (chk.status === 'fail') {
                    tone = 'danger'
                    statusText = '异常'
                  }
                  return (
                    <div key={chk.step} className="gat-list-item">
                      <div className="gat-item-main">
                        <div className="gat-item-title">{chk.step}. {chk.title} · {chk.summary}</div>
                        <div className="gat-item-sub">{chk.evidence}</div>
                      </div>
                      <span className="gat-badge" data-tone={tone}>{statusText}</span>
                    </div>
                  )
                })}
              </div>
            </div>

            <div>
              <div className="gat-card" style={{ marginBottom: '14px' }}>
                <div className="gat-section-header">
                  <h3 className="gat-section-title">当前工作流 Cron 与下次触发时间</h3>
                  <button
                    type="button"
                    className="gat-btn"
                    onClick={handleOpenScheduleEditor}
                  >
                    {report.cronPreviews.length > 0 ? '修改 Cron' : '添加定时计划'}
                  </button>
                </div>
                {report.cronPreviews.length === 0 ? (
                  <div className="gat-hint">默认分支 YAML 中未检出有效的 on.schedule 配置。</div>
                ) : (
                  <div className="gat-list">
                    {report.cronPreviews.map((cp, idx) => (
                      <div key={idx} className="gat-list-item" style={{ flexDirection: 'column', alignItems: 'stretch' }}>
                        <div className="gat-row" style={{ justifyContent: 'space-between' }}>
                          <span className="gat-code-inline">{cp.expression}</span>
                          <span className="gat-badge" data-tone="accent">时区: {cp.timezone}</span>
                        </div>
                        <div className="gat-item-sub">{cp.description}</div>
                        {cp.highCollisionWarning ? (
                          <div className="gat-item-sub" style={{ color: 'var(--gat-warn)' }}>{cp.highCollisionWarning}</div>
                        ) : null}
                        {cp.nextRunsIso.length > 0 ? (
                          <div className="gat-item-sub">
                            未来触发（本地时间）：{cp.nextRunsIso.slice(0, 3).map((iso) => formatLocalTime(iso)).join(' / ')}
                          </div>
                        ) : null}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="gat-card" style={{ marginBottom: '14px' }}>
                <div className="gat-section-header">
                  <h3 className="gat-section-title">本地定时触发器（workflow_dispatch）</h3>
                  <button
                    type="button"
                    className="gat-btn gat-btn-primary"
                    onClick={handleOpenLocalForm}
                  >
                    + 新建本地定时
                  </button>
                </div>
                <p className="gat-hint" style={{ marginTop: 0 }}>
                  不依赖 GitHub <span className="gat-code-inline">on.schedule</span>，由本地宿主按 Cron 准点调用 <span className="gat-code-inline">workflow_dispatch</span> API 触发，可绕开 Fork 限制与整点拥堵（需宿主保持运行）。
                </p>

                {showLocalForm ? (
                  <div
                    style={{
                      padding: '12px',
                      borderRadius: '8px',
                      background: 'var(--gat-bg-muted)',
                      border: '1px solid var(--gat-border)',
                      marginBottom: '12px',
                    }}
                  >
                    <div className="gat-field">
                      <label className="gat-label">任务名称</label>
                      <input
                        className="gat-input"
                        value={localName}
                        onChange={(e) => {
                          setLocalName(e.target.value)
                        }}
                      />
                    </div>
                    <div className="gat-row" style={{ marginBottom: '10px' }}>
                      <div className="gat-field" style={{ flex: 1, marginBottom: 0 }}>
                        <label className="gat-label">目标工作流（需含 workflow_dispatch）</label>
                        <select
                          className="gat-select"
                          value={localWorkflowId}
                          onChange={(e) => {
                            setLocalWorkflowId(Number(e.target.value))
                          }}
                        >
                          {workflows.map((wf) => (
                            <option key={wf.id} value={wf.id} disabled={wf.hasWorkflowDispatch === false}>
                              {wf.name}{wf.hasWorkflowDispatch === false ? '（不支持 workflow_dispatch）' : ''}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div className="gat-field" style={{ width: '180px', marginBottom: 0 }}>
                        <label className="gat-label">分支</label>
                        <select
                          className="gat-select"
                          value={localRef}
                          onChange={(e) => {
                            setLocalRef(e.target.value)
                          }}
                        >
                          {branches.map((b) => (
                            <option key={b} value={b}>{b}</option>
                          ))}
                        </select>
                      </div>
                    </div>
                    <div className="gat-row" style={{ marginBottom: '10px' }}>
                      <div className="gat-field" style={{ flex: 1, marginBottom: 0 }}>
                        <label className="gat-label">5 段 Cron 表达式</label>
                        <input
                          className="gat-input"
                          value={localCron}
                          placeholder="例如 7 6 * * *"
                          onChange={(e) => {
                            setLocalCron(e.target.value)
                          }}
                        />
                      </div>
                      <div className="gat-field" style={{ width: '200px', marginBottom: 0 }}>
                        <label className="gat-label">时区</label>
                        <select
                          className="gat-select"
                          value={localTz}
                          onChange={(e) => {
                            setLocalTz(e.target.value)
                          }}
                        >
                          <option value="Asia/Shanghai">Asia/Shanghai（北京时间）</option>
                          <option value="UTC">UTC</option>
                          <option value="Asia/Tokyo">Asia/Tokyo（东京）</option>
                          <option value="America/New_York">America/New_York（美东）</option>
                          <option value="Europe/London">Europe/London（伦敦）</option>
                        </select>
                      </div>
                    </div>
                    {!localCanDispatch ? (
                      <div className="gat-item-sub" style={{ color: 'var(--gat-danger)', marginBottom: '10px' }}>
                        当前工作流在分支 {localRef} 上未声明 on.workflow_dispatch，无法通过本地定时触发。
                      </div>
                    ) : null}
                    {localInputDefs.length > 0 ? (
                      <div style={{ marginBottom: '10px' }}>
                        <div className="gat-label" style={{ marginBottom: '6px' }}>工作流运行参数（Inputs）</div>
                        {localInputDefs.map((def) => (
                          <div key={def.name} className="gat-field" style={{ marginBottom: '8px' }}>
                            <label className="gat-label">
                              {def.name}{def.required ? ' *' : ''}
                              {def.description ? ` · ${def.description}` : ''}
                            </label>
                            {def.type === 'choice' && def.options ? (
                              <select
                                className="gat-select"
                                value={String(localInputs[def.name] ?? '')}
                                onChange={(e) => {
                                  setLocalInputs({ ...localInputs, [def.name]: e.target.value })
                                }}
                              >
                                {def.options.map((opt) => (
                                  <option key={opt} value={opt}>{opt}</option>
                                ))}
                              </select>
                            ) : def.type === 'boolean' ? (
                              <label className="gat-row" style={{ fontSize: '12px' }}>
                                <input
                                  type="checkbox"
                                  checked={Boolean(localInputs[def.name])}
                                  onChange={(e) => {
                                    setLocalInputs({ ...localInputs, [def.name]: e.target.checked })
                                  }}
                                />
                                <span>启用 ({def.name})</span>
                              </label>
                            ) : (
                              <input
                                className="gat-input"
                                type={def.type === 'number' ? 'number' : 'text'}
                                value={String(localInputs[def.name] ?? '')}
                                onChange={(e) => {
                                  const nextVal = def.type === 'number' ? Number(e.target.value) : e.target.value
                                  setLocalInputs({ ...localInputs, [def.name]: nextVal })
                                }}
                              />
                            )}
                          </div>
                        ))}
                      </div>
                    ) : null}
                    <div className="gat-row" style={{ justifyContent: 'flex-end' }}>
                      <button
                        type="button"
                        className="gat-btn"
                        onClick={() => {
                          setShowLocalForm(false)
                        }}
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        className="gat-btn gat-btn-primary"
                        disabled={localBusyId === 'create' || !localCanDispatch}
                        onClick={() => {
                          void handleSaveLocalSchedule()
                        }}
                      >
                        {localBusyId === 'create' ? '保存中...' : '保存并启用'}
                      </button>
                    </div>
                  </div>
                ) : null}

                {repoLocalSchedules.length === 0 ? (
                  <div className="gat-hint">当前仓库尚未配置本地定时触发器。</div>
                ) : (
                  <div className="gat-list">
                    {repoLocalSchedules.map((item) => (
                      <div key={item.id} className="gat-list-item" style={{ flexDirection: 'column', alignItems: 'stretch' }}>
                        <div className="gat-row" style={{ justifyContent: 'space-between' }}>
                          <div className="gat-row">
                            <span className="gat-item-title">{item.name}</span>
                            <span className="gat-code-inline">{item.cron}</span>
                            <span className="gat-badge" data-tone={item.enabled ? 'success' : 'neutral'}>
                              {item.enabled ? '运行中' : '已暂停'}
                            </span>
                          </div>
                          <div className="gat-row">
                            <button
                              type="button"
                              className="gat-btn"
                              disabled={localBusyId === item.id}
                              onClick={() => {
                                void handleTriggerLocalNow(item.id)
                              }}
                            >
                              {localBusyId === item.id ? '触发中...' : '立即试跑'}
                            </button>
                            <button
                              type="button"
                              className="gat-btn"
                              disabled={localBusyId === item.id}
                              onClick={() => {
                                void handleToggleLocalSchedule(item.id, !item.enabled)
                              }}
                            >
                              {item.enabled ? '暂停' : '启用'}
                            </button>
                            <button
                              type="button"
                              className="gat-btn gat-btn-danger"
                              disabled={localBusyId === item.id}
                              onClick={() => {
                                void handleDeleteLocalSchedule(item.id)
                              }}
                            >
                              删除
                            </button>
                          </div>
                        </div>
                        <div className="gat-item-sub">
                          工作流 {item.workflowName} · 分支 <span className="gat-code-inline">{item.ref}</span> · 时区 {item.timezone}
                          {item.lastTriggeredAt ? ` · 上次触发 ${formatLocalTime(item.lastTriggeredAt)}` : ' · 尚未触发'}
                          {item.lastRunId ? ` (#${String(item.lastRunId)})` : ''}
                        </div>
                        {item.lastError ? (
                          <div className="gat-item-sub" style={{ color: 'var(--gat-danger)' }}>上次失败：{item.lastError}</div>
                        ) : null}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="gat-card">
                <div className="gat-section-header">
                  <h3 className="gat-section-title">Cron 与 IANA 时区换算校验器</h3>
                </div>
                <div className="gat-row" style={{ marginBottom: '10px' }}>
                  <input
                    className="gat-input"
                    style={{ width: '170px' }}
                    value={customCron}
                    placeholder="例如 7 22 * * *"
                    onChange={(e) => {
                      setCustomCron(e.target.value)
                    }}
                  />
                  <select
                    className="gat-select"
                    value={customTz}
                    onChange={(e) => {
                      setCustomTz(e.target.value)
                    }}
                  >
                    <option value="UTC">UTC（默认）</option>
                    <option value="Asia/Shanghai">Asia/Shanghai（北京时间）</option>
                    <option value="Asia/Tokyo">Asia/Tokyo（东京）</option>
                    <option value="America/New_York">America/New_York（美东含夏令时）</option>
                    <option value="Europe/London">Europe/London（伦敦含夏令时）</option>
                  </select>
                  <button type="button" className="gat-btn" onClick={() => { void handlePreviewCron() }}>
                    换算预览
                  </button>
                </div>
                {cronPreview ? (
                  <div className="gat-item-sub">
                    {!cronPreview.valid ? (
                      <span style={{ color: 'var(--gat-danger)' }}>错误：{cronPreview.error}</span>
                    ) : (
                      <div>
                        <div><strong>{cronPreview.description}</strong></div>
                        {cronPreview.highCollisionWarning ? (
                          <div style={{ color: 'var(--gat-warn)', marginTop: '4px' }}>{cronPreview.highCollisionWarning}</div>
                        ) : null}
                        <div style={{ marginTop: '4px' }}>
                          接下来 5 次触发（你的本地时间）：
                          <ul style={{ margin: '4px 0 0', paddingLeft: '18px' }}>
                            {cronPreview.nextRunsIso.map((iso) => (
                              <li key={iso}>{formatLocalTime(iso)} <span className="gat-hint">({iso})</span></li>
                            ))}
                          </ul>
                        </div>
                      </div>
                    )}
                  </div>
                ) : null}
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {editingSchedule && report ? (
        <div className="gat-modal-backdrop">
          <div className="gat-modal" style={{ maxWidth: '680px' }}>
            <div className="gat-section-header">
              <h3 className="gat-section-title">修改工作流定时计划 · {report.workflowName}</h3>
              <button
                type="button"
                className="gat-btn"
                onClick={() => {
                  setEditingSchedule(false)
                  setScheduleDiff(null)
                }}
              >
                关闭
              </button>
            </div>
            <p className="gat-hint" style={{ marginTop: 0 }}>
              将直接修改默认分支 <span className="gat-code-inline">{report.defaultBranch}</span> 下的 <span className="gat-code-inline">{report.workflowPath}</span>（保留原注释与格式）。
              提交需要 PAT 具备 <span className="gat-code-inline">Contents (Read and write)</span> 与 <span className="gat-code-inline">Workflows (Read and write)</span> 权限。
            </p>

            <div className="gat-list" style={{ marginBottom: '12px' }}>
              {draftSchedules.length === 0 ? (
                <div className="gat-hint">当前列表为空，提交后将移除该工作流的 on.schedule 定时触发器。</div>
              ) : (
                draftSchedules.map((row, idx) => (
                  <div key={idx} className="gat-row">
                    <input
                      className="gat-input"
                      style={{ flex: 1 }}
                      value={row.cron}
                      placeholder="5 段 Cron，例如 7 22 * * *"
                      onChange={(e) => {
                        const next = draftSchedules.map((item, i) => (i === idx ? { ...item, cron: e.target.value } : item))
                        setDraftSchedules(next)
                        setScheduleDiff(null)
                      }}
                    />
                    <select
                      className="gat-select"
                      style={{ width: '200px' }}
                      value={row.timezone}
                      onChange={(e) => {
                        const next = draftSchedules.map((item, i) => (i === idx ? { ...item, timezone: e.target.value } : item))
                        setDraftSchedules(next)
                        setScheduleDiff(null)
                      }}
                    >
                      <option value="UTC">UTC（默认）</option>
                      <option value="Asia/Shanghai">Asia/Shanghai（北京时间）</option>
                      <option value="Asia/Tokyo">Asia/Tokyo（东京）</option>
                      <option value="America/New_York">America/New_York（美东）</option>
                      <option value="Europe/London">Europe/London（伦敦）</option>
                    </select>
                    <button
                      type="button"
                      className="gat-btn"
                      onClick={() => {
                        setCustomCron(row.cron)
                        setCustomTz(row.timezone)
                        void api.previewCron({ cron: row.cron, timezone: row.timezone }).then(setCronPreview).catch(() => undefined)
                      }}
                    >
                      校验
                    </button>
                    <button
                      type="button"
                      className="gat-btn gat-btn-danger"
                      onClick={() => {
                        setDraftSchedules(draftSchedules.filter((_, i) => i !== idx))
                        setScheduleDiff(null)
                      }}
                    >
                      删除
                    </button>
                  </div>
                ))
              )}
            </div>

            <div className="gat-row" style={{ marginBottom: '12px' }}>
              <button
                type="button"
                className="gat-btn"
                onClick={() => {
                  setDraftSchedules([...draftSchedules, { cron: '30 6 * * *', timezone: 'Asia/Shanghai' }])
                  setScheduleDiff(null)
                }}
              >
                + 新增一条规则
              </button>
              <button
                type="button"
                className="gat-btn"
                disabled={savingSchedule}
                onClick={() => {
                  void handlePreviewScheduleUpdate()
                }}
              >
                {savingSchedule ? '生成预览中...' : '预览 YAML 变更'}
              </button>
            </div>

            <div className="gat-field">
              <label className="gat-label">Commit Message</label>
              <input
                className="gat-input"
                value={commitMessage}
                onChange={(e) => {
                  setCommitMessage(e.target.value)
                }}
              />
            </div>

            {scheduleDiff ? (
              <div style={{ marginBottom: '12px' }}>
                <div className="gat-label" style={{ marginBottom: '6px' }}>变更预览（更新后的 YAML）</div>
                <pre
                  style={{
                    maxHeight: '220px',
                    overflow: 'auto',
                    padding: '10px',
                    borderRadius: '8px',
                    background: 'var(--gat-bg-muted)',
                    border: '1px solid var(--gat-border)',
                    fontSize: '12px',
                    margin: 0,
                  }}
                >
                  {scheduleDiff.afterYaml}
                </pre>
              </div>
            ) : null}

            <div className="gat-row" style={{ justifyContent: 'flex-end' }}>
              <button
                type="button"
                className="gat-btn"
                onClick={() => {
                  setEditingSchedule(false)
                  setScheduleDiff(null)
                }}
              >
                取消
              </button>
              <button
                type="button"
                className="gat-btn gat-btn-primary"
                disabled={savingSchedule || !scheduleDiff}
                onClick={() => {
                  void handleCommitScheduleUpdate()
                }}
              >
                {savingSchedule ? '提交中...' : '确认提交到默认分支'}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}
