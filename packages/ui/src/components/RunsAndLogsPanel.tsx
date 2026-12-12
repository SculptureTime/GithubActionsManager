import { useEffect, useState, type ReactNode } from 'react'
import type {
  FailureAnalysisResult,
  GitHubActionsClientBridge,
  JobLogResult,
  ManagerSettings,
  RepositoryConfig,
  WorkflowRunDetail,
  WorkflowRunItem,
  WorkflowSummary,
} from '@gat/core'
import { describeRunState, formatDurationSeconds, formatLocalTime, getDict } from '../i18n.ts'

export interface RunsAndLogsPanelProps {
  api: GitHubActionsClientBridge
  repo: RepositoryConfig
  settings: ManagerSettings
  workflows: WorkflowSummary[]
  initialRunId?: number
  initialWorkflowId?: number
  onCopyText?: (text: string) => Promise<void>
  onOpenExternal?: (url: string) => void
  onError: (msg: string) => void
  onNotice: (msg: string) => void
}

const ERROR_HIGHLIGHT_RE = /##\[error\]|\b(?:AssertionError|TypeError|SyntaxError|Exception|FAILED|ERROR|ERR!)\b|exit code [1-9]/i

/**
 * 运行记录列表、Job/Step 实时进度树、本地步骤切片日志查看器与 AI 失败诊断面板。
 */
export function RunsAndLogsPanel(props: RunsAndLogsPanelProps): ReactNode {
  const { api, repo, settings, workflows, initialRunId, initialWorkflowId, onCopyText, onOpenExternal, onError, onNotice } = props
  const dict = getDict(settings.language)

  const [filterWorkflowId, setFilterWorkflowId] = useState<string>(initialWorkflowId ? String(initialWorkflowId) : '')
  const [filterStatus, setFilterStatus] = useState<string>('')
  const [runs, setRuns] = useState<WorkflowRunItem[]>([])
  const [loadingRuns, setLoadingRuns] = useState<boolean>(false)

  const [selectedRunId, setSelectedRunId] = useState<number | null>(initialRunId ?? null)
  const [detail, setDetail] = useState<WorkflowRunDetail | null>(null)
  const [selectedJobId, setSelectedJobId] = useState<number | null>(null)
  const [selectedStepNumber, setSelectedStepNumber] = useState<number | null>(null)
  const [jobLog, setJobLog] = useState<JobLogResult | null>(null)
  const [loadingLog, setLoadingLog] = useState<boolean>(false)

  const [logKeyword, setLogKeyword] = useState<string>('')
  const [onlyErrorLines, setOnlyErrorLines] = useState<boolean>(false)
  const [showTimestamps, setShowTimestamps] = useState<boolean>(false)

  const [aiAnalysis, setAiAnalysis] = useState<FailureAnalysisResult | null>(null)
  const [analyzingAi, setAnalyzingAi] = useState<boolean>(false)
  const [confirmAction, setConfirmAction] = useState<{ kind: 'cancel' | 'rerun_failed' | 'rerun_all'; runId: number } | null>(null)

  const loadRuns = async (): Promise<void> => {
    setLoadingRuns(true)
    try {
      const list = await api.listWorkflowRuns({
        repoConfigId: repo.id,
        workflowId: filterWorkflowId ? Number(filterWorkflowId) : undefined,
        status: filterStatus || undefined,
        perPage: 50,
      })
      setRuns(list)
      if (!selectedRunId && list[0]) {
        setSelectedRunId(list[0].id)
      }
    } catch (error) {
      let msg = String(error)
      if (error instanceof Error) {
        msg = error.message
      }
      onError(msg)
    } finally {
      setLoadingRuns(false)
    }
  }

  useEffect(() => {
    if (initialRunId) {
      setSelectedRunId(initialRunId)
    }
  }, [initialRunId])

  useEffect(() => {
    void loadRuns()
  }, [repo.id, filterWorkflowId, filterStatus])

  const loadRunDetail = async (runId: number): Promise<void> => {
    try {
      const res = await api.getRunDetail({ repoConfigId: repo.id, runId })
      setDetail(res)
      if (res.jobs.length > 0) {
        const stillExists = res.jobs.some((j) => j.id === selectedJobId)
        if (!stillExists) {
          const failedJob = res.jobs.find((j) => j.normalizedState === 'failure' || j.normalizedState === 'timed_out')
          const defaultJob = failedJob ?? res.jobs[0]
          if (defaultJob) {
            setSelectedJobId(defaultJob.id)
            const failedStep = defaultJob.steps.find((s) => s.normalizedState === 'failure')
            setSelectedStepNumber(failedStep ? failedStep.number : null)
          }
        }
      } else {
        setSelectedJobId(null)
        setJobLog(null)
      }
    } catch (error) {
      let msg = String(error)
      if (error instanceof Error) {
        msg = error.message
      }
      onError(msg)
    }
  }

  useEffect(() => {
    setAiAnalysis(null)
    setJobLog(null)
    if (selectedRunId) {
      void loadRunDetail(selectedRunId)
    } else {
      setDetail(null)
    }
  }, [repo.id, selectedRunId])

  // 当正在查看的 Run 处于运行/排队态时，按 activeRunIntervalSec 自动轮询进度
  useEffect(() => {
    if (!detail) {
      return undefined
    }
    const st = detail.run.normalizedState
    const isActive = st === 'in_progress' || st === 'queued' || st === 'pending' || st === 'waiting'
    if (!isActive) {
      return undefined
    }
    const ms = Math.max(5, settings.polling.activeRunIntervalSec) * 1000
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return
      }
      void loadRunDetail(detail.run.id)
    }, ms)
    return () => {
      clearInterval(timer)
    }
  }, [detail?.run.id, detail?.run.normalizedState, settings.polling.activeRunIntervalSec])

  // 当选中的 Job 已完成（或手动点击刷新）时获取日志，不向运行中的 Job 高频重发 404 请求
  const fetchJobLog = async (runId: number, jobId: number): Promise<void> => {
    setLoadingLog(true)
    try {
      const res = await api.getJobLogs({ repoConfigId: repo.id, runId, jobId })
      setJobLog(res)
    } catch (error) {
      let msg = String(error)
      if (error instanceof Error) {
        msg = error.message
      }
      onError(msg)
    } finally {
      setLoadingLog(false)
    }
  }

  useEffect(() => {
    if (!detail || !selectedJobId) {
      return
    }
    const targetJob = detail.jobs.find((j) => j.id === selectedJobId)
    if (!targetJob) {
      return
    }
    if (targetJob.status === 'completed') {
      void fetchJobLog(detail.run.id, targetJob.id)
    } else {
      setJobLog({
        jobId: targetJob.id,
        jobName: targetJob.name,
        archived: false,
        message: 'Job 正在执行中，实时展示左侧 Step 进度；Job 完成后自动加载归档日志（也可手动尝试拉取）。',
        rawText: '',
        redactedText: '',
        truncated: false,
        stepSlices: [],
      })
    }
  }, [detail?.run.id, selectedJobId, detail?.jobs.find((j) => j.id === selectedJobId)?.status])

  const handleRunMutation = async (): Promise<void> => {
    if (!confirmAction) {
      return
    }
    const { kind, runId } = confirmAction
    setConfirmAction(null)
    try {
      if (kind === 'cancel') {
        await api.cancelRun({ repoConfigId: repo.id, runId, source: 'ui' })
        onNotice(`已发送取消指令 (#${String(runId)})`)
      } else if (kind === 'rerun_failed') {
        await api.rerunWorkflow({ repoConfigId: repo.id, runId, failedOnly: true, source: 'ui' })
        onNotice(`已触发仅重跑失败任务 (#${String(runId)})`)
      } else {
        await api.rerunWorkflow({ repoConfigId: repo.id, runId, failedOnly: false, source: 'ui' })
        onNotice(`已触发全部重跑 (#${String(runId)})`)
      }
      await loadRuns()
      await loadRunDetail(runId)
    } catch (error) {
      let msg = String(error)
      if (error instanceof Error) {
        msg = error.message
      }
      onError(msg)
    }
  }

  const handleAiAnalyze = async (): Promise<void> => {
    if (!detail) {
      return
    }
    setAnalyzingAi(true)
    try {
      const res = await api.analyzeRunFailure({ repoConfigId: repo.id, runId: detail.run.id })
      setAiAnalysis(res)
    } catch (error) {
      let msg = String(error)
      if (error instanceof Error) {
        msg = error.message
      }
      onError(msg)
    } finally {
      setAnalyzingAi(false)
    }
  }

  const handleCopy = async (text: string, tip: string): Promise<void> => {
    try {
      if (onCopyText) {
        await onCopyText(text)
      } else if (typeof navigator !== 'undefined' && navigator.clipboard) {
        await navigator.clipboard.writeText(text)
      }
      onNotice(tip)
    } catch {
      onError('复制到剪贴板失败，请手动选中复制')
    }
  }

  const handleDownloadLog = (text: string, filename: string): void => {
    if (typeof document === 'undefined') {
      return
    }
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    a.click()
    URL.revokeObjectURL(url)
  }

  // 根据选中的单步或整 Job 计算需要渲染的日志行
  let activeLogBody = jobLog?.redactedText ?? ''
  if (jobLog && selectedStepNumber !== null) {
    const stepSlice = jobLog.stepSlices.find((s) => s.stepNumber === selectedStepNumber)
    if (stepSlice && stepSlice.content.length > 0) {
      activeLogBody = stepSlice.content
    }
  }

  const renderedLogLines: Array<{ text: string; isError: boolean }> = []
  if (activeLogBody.length > 0) {
    const kw = logKeyword.trim().toLowerCase()
    for (const rawLine of activeLogBody.split(/\r?\n/)) {
      let displayLine = rawLine
      if (!showTimestamps) {
        displayLine = rawLine.replace(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s?/, '')
      }
      const isErr = ERROR_HIGHLIGHT_RE.test(displayLine)
      if (onlyErrorLines && !isErr) {
        continue
      }
      if (kw.length > 0 && !displayLine.toLowerCase().includes(kw)) {
        continue
      }
      renderedLogLines.push({ text: displayLine, isError: isErr })
    }
  }

  const runState = detail ? describeRunState(detail.run.normalizedState, settings.language) : null
  const isRunActive = detail !== null && (
    detail.run.normalizedState === 'in_progress'
    || detail.run.normalizedState === 'queued'
    || detail.run.normalizedState === 'pending'
    || detail.run.normalizedState === 'waiting'
  )

  return (
    <div className="gat-page-fill">
      <div className="gat-card" style={{ marginBottom: '14px', flexShrink: 0 }}>
        <div className="gat-row" style={{ justifyContent: 'space-between' }}>
          <div className="gat-row">
            <select
              className="gat-select"
              value={filterWorkflowId}
              onChange={(e) => {
                setFilterWorkflowId(e.target.value)
              }}
            >
              <option value="">全部工作流</option>
              {workflows.map((wf) => (
                <option key={wf.id} value={String(wf.id)}>{wf.name}</option>
              ))}
            </select>

            <select
              className="gat-select"
              value={filterStatus}
              onChange={(e) => {
                setFilterStatus(e.target.value)
              }}
            >
              <option value="">全部状态</option>
              <option value="in_progress">运行中 (in_progress)</option>
              <option value="queued">排队中 (queued)</option>
              <option value="failure">失败 (failure)</option>
              <option value="success">成功 (success)</option>
            </select>

            <select
              className="gat-select"
              style={{ maxWidth: '340px' }}
              value={selectedRunId ?? ''}
              onChange={(e) => {
                setSelectedRunId(Number(e.target.value))
              }}
            >
              {runs.length === 0 ? <option value="">暂无运行记录</option> : null}
              {runs.map((r) => {
                const st = describeRunState(r.normalizedState, settings.language)
                return (
                  <option key={r.id} value={r.id}>
                    #{r.runNumber} [{st.label}] {r.name} ({r.headBranch}) · {formatLocalTime(r.createdAt)}
                  </option>
                )
              })}
            </select>
          </div>

          <button type="button" className="gat-btn" disabled={loadingRuns} onClick={() => { void loadRuns() }}>
            {loadingRuns ? '加载中...' : dict.refresh}
          </button>
        </div>
      </div>

      {!detail ? (
        <div className="gat-card gat-empty" style={{ flex: 1 }}>请选择一条运行记录查看任务步骤与脱敏日志</div>
      ) : (
        <div className="gat-page-fill">
          <div className="gat-card" style={{ marginBottom: '14px', flexShrink: 0 }}>
            <div className="gat-section-header" style={{ marginBottom: '6px' }}>
              <div className="gat-row">
                <h3 className="gat-section-title">
                  {detail.run.name} #{detail.run.runNumber}
                  {detail.run.runAttempt > 1 ? ` (第 ${String(detail.run.runAttempt)} 次尝试)` : ''}
                </h3>
                {runState ? <span className="gat-badge" data-tone={runState.tone}>{runState.label}</span> : null}
              </div>

              <div className="gat-row">
                {isRunActive ? (
                  <button
                    type="button"
                    className="gat-btn gat-btn-danger"
                    onClick={() => {
                      setConfirmAction({ kind: 'cancel', runId: detail.run.id })
                    }}
                  >
                    {dict.cancelRun}
                  </button>
                ) : null}

                {!isRunActive && (detail.run.normalizedState === 'failure' || detail.run.normalizedState === 'timed_out' || detail.run.normalizedState === 'cancelled') ? (
                  <button
                    type="button"
                    className="gat-btn gat-btn-primary"
                    onClick={() => {
                      setConfirmAction({ kind: 'rerun_failed', runId: detail.run.id })
                    }}
                  >
                    {dict.rerunFailed}
                  </button>
                ) : null}

                {!isRunActive ? (
                  <button
                    type="button"
                    className="gat-btn"
                    onClick={() => {
                      setConfirmAction({ kind: 'rerun_all', runId: detail.run.id })
                    }}
                  >
                    {dict.rerunAll}
                  </button>
                ) : null}

                {(detail.run.normalizedState === 'failure' || detail.run.normalizedState === 'timed_out') ? (
                  <button type="button" className="gat-btn" disabled={analyzingAi} onClick={() => { void handleAiAnalyze() }}>
                    {analyzingAi ? '分析中...' : dict.aiAnalyzeFailure}
                  </button>
                ) : null}

                {detail.run.htmlUrl && onOpenExternal ? (
                  <button type="button" className="gat-btn" onClick={() => { onOpenExternal(detail.run.htmlUrl) }}>
                    GitHub 原页
                  </button>
                ) : null}
              </div>
            </div>

            <div className="gat-item-sub">
              触发事件：<span className="gat-code-inline">{detail.run.event}</span> · 分支：<span className="gat-code-inline">{detail.run.headBranch}</span> · 提交：{detail.run.headSha.slice(0, 7)} · 触发人：{detail.run.actorLogin} · 耗时：{formatDurationSeconds(detail.run.durationSeconds)} · 时间：{formatLocalTime(detail.run.createdAt)}
            </div>
          </div>

          {aiAnalysis ? (
            <div className="gat-card" style={{ marginBottom: '14px', borderColor: 'var(--gat-accent)' }}>
              <div className="gat-section-header">
                <h3 className="gat-section-title">AI 失败日志根因定位（已自动脱敏）</h3>
                <div className="gat-row">
                  <button
                    type="button"
                    className="gat-btn gat-btn-primary"
                    onClick={() => {
                      void handleCopy(aiAnalysis.aiDiagnosticPrompt, '已复制脱敏诊断上下文，可直接粘贴给宿主 AI 对话窗口')
                    }}
                  >
                    复制 AI 诊断上下文
                  </button>
                  <button type="button" className="gat-btn" onClick={() => { setAiAnalysis(null) }}>收起</button>
                </div>
              </div>
              <div style={{ marginBottom: '8px' }}>{aiAnalysis.summary}</div>
              <ul style={{ margin: '0 0 10px', paddingLeft: '18px' }}>
                {aiAnalysis.rootCauseHints.map((h, i) => (
                  <li key={i} style={{ fontWeight: 600 }}>{h}</li>
                ))}
              </ul>
              {aiAnalysis.findings.map((f) => (
                <div key={`${String(f.jobId)}-${String(f.stepNumber)}`} style={{ marginBottom: '8px' }}>
                  <div className="gat-label">{f.jobName} / Step #{f.stepNumber}: {f.stepName}</div>
                  {f.errorLines.length > 0 ? (
                    <div className="gat-log-viewer" style={{ maxHeight: '160px', marginTop: '4px' }}>
                      {f.errorLines.join('\n')}
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
          ) : null}

          <div className="gat-split-detail">
            <div className="gat-card gat-card-fill">
              <div className="gat-section-header" style={{ flexShrink: 0 }}>
                <h3 className="gat-section-title">执行步骤</h3>
              </div>
              {detail.jobs.length === 0 ? (
                <div className="gat-hint">尚未分配任务或等待队列调度...</div>
              ) : (
                <div className="gat-list gat-scroll-area">
                  {detail.jobs.map((job) => {
                    const jState = describeRunState(job.normalizedState, settings.language)
                    const isJobSelected = job.id === selectedJobId
                    return (
                      <div key={job.id} style={{ border: '1px solid var(--gat-border)', borderRadius: '8px', padding: '8px', minWidth: 0, overflow: 'hidden' }}>
                        <div
                          className="gat-row"
                          style={{ justifyContent: 'space-between', flexWrap: 'nowrap', cursor: 'pointer', marginBottom: '6px' }}
                          onClick={() => {
                            setSelectedJobId(job.id)
                            setSelectedStepNumber(null)
                          }}
                        >
                          <div className="gat-item-main">
                            <strong
                              style={{
                                color: isJobSelected && selectedStepNumber === null ? 'var(--gat-accent)' : undefined,
                                overflowWrap: 'anywhere',
                                wordBreak: 'break-word',
                              }}
                            >
                              {job.name}
                            </strong>
                            <span className="gat-hint" style={{ marginLeft: '6px' }}>共 {String(job.steps.length)} 步</span>
                          </div>
                          <span className="gat-badge" data-tone={jState.tone}>{jState.label}</span>
                        </div>

                        <div className="gat-list" style={{ gap: '4px' }}>
                          {job.steps.map((step) => {
                            const sState = describeRunState(step.normalizedState, settings.language)
                            const isStepSelected = isJobSelected && selectedStepNumber === step.number
                            return (
                              <div
                                key={step.number}
                                className="gat-list-item"
                                data-clickable="true"
                                data-selected={isStepSelected ? 'true' : 'false'}
                                style={{ padding: '6px 8px', alignItems: 'flex-start', gap: '8px' }}
                                onClick={() => {
                                  setSelectedJobId(job.id)
                                  setSelectedStepNumber(step.number)
                                }}
                              >
                                <div className="gat-item-main">
                                  <div style={{ fontSize: '12px', overflowWrap: 'anywhere', wordBreak: 'break-word' }}>
                                    #{step.number} {step.name}
                                  </div>
                                  <div className="gat-hint">{formatDurationSeconds(step.durationSeconds)}</div>
                                </div>
                                <span className="gat-badge" data-tone={sState.tone}>{sState.label}</span>
                              </div>
                            )
                          })}
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>

            <div className="gat-card gat-card-fill">
              <div className="gat-section-header" style={{ flexShrink: 0 }}>
                <div className="gat-row">
                  <h3 className="gat-section-title">
                    {jobLog?.jobName ?? '日志输出'}
                    {selectedStepNumber !== null ? ` · Step #${String(selectedStepNumber)} 切片` : ' · 完整 Job 日志'}
                  </h3>
                  {selectedStepNumber !== null ? (
                    <button type="button" className="gat-btn" onClick={() => { setSelectedStepNumber(null) }}>
                      查看完整 Job 日志
                    </button>
                  ) : null}
                </div>

                <div className="gat-row">
                  <input
                    className="gat-input"
                    style={{ width: '160px' }}
                    placeholder="搜索日志关键字..."
                    value={logKeyword}
                    onChange={(e) => {
                      setLogKeyword(e.target.value)
                    }}
                  />
                  <label className="gat-row" style={{ fontSize: '12px', cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={onlyErrorLines}
                      onChange={(e) => {
                        setOnlyErrorLines(e.target.checked)
                      }}
                    />
                    仅错误行
                  </label>
                  <label className="gat-row" style={{ fontSize: '12px', cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={showTimestamps}
                      onChange={(e) => {
                        setShowTimestamps(e.target.checked)
                      }}
                    />
                    时间戳
                  </label>
                  {selectedJobId ? (
                    <button
                      type="button"
                      className="gat-btn"
                      disabled={loadingLog}
                      onClick={() => {
                        void fetchJobLog(detail.run.id, selectedJobId)
                      }}
                    >
                      {loadingLog ? '拉取中...' : '刷新日志'}
                    </button>
                  ) : null}
                  {activeLogBody.length > 0 ? (
                    <>
                      <button
                        type="button"
                        className="gat-btn"
                        onClick={() => {
                          void handleCopy(activeLogBody, '日志片段已复制')
                        }}
                      >
                        复制
                      </button>
                      <button
                        type="button"
                        className="gat-btn"
                        onClick={() => {
                          handleDownloadLog(activeLogBody, `${repo.name}-run-${String(detail.run.runNumber)}-job-${String(selectedJobId ?? 0)}.log`)
                        }}
                      >
                        下载
                      </button>
                    </>
                  ) : null}
                </div>
              </div>

              {loadingLog ? (
                <div className="gat-empty">正在安全下载并脱敏归档日志...</div>
              ) : null}

              {!loadingLog && jobLog && !jobLog.archived ? (
                <div className="gat-banner" data-tone="warn">
                  <div>{jobLog.message ?? '当前日志尚未生成归档'}</div>
                </div>
              ) : null}

              {!loadingLog && jobLog && jobLog.archived ? (
                <div className="gat-page-fill">
                  {jobLog.truncated ? (
                    <div className="gat-hint" style={{ marginBottom: '6px', flexShrink: 0 }}>日志体积较大，当前仅渲染末尾 500 KB 内容。</div>
                  ) : null}
                  <div className="gat-log-viewer">
                    {renderedLogLines.length === 0 ? (
                      <span>(当前过滤条件下无匹配日志行)</span>
                    ) : (
                      renderedLogLines.map((line, idx) => (
                        <div key={idx} className={line.isError ? 'gat-log-line-error' : undefined}>
                          {line.text}
                        </div>
                      ))
                    )}
                  </div>
                </div>
              ) : null}
            </div>
          </div>
        </div>
      )}

      {confirmAction ? (
        <div className="gat-modal-backdrop">
          <div className="gat-modal">
            <h3 className="gat-section-title" style={{ marginBottom: '8px' }}>请确认工作流操作</h3>
            <p>
              确定要对仓库 <strong>{repo.fullName}</strong> 的运行 <span className="gat-code-inline">#{confirmAction.runId}</span> 执行
              <strong>
                {confirmAction.kind === 'cancel' ? ' 取消运行 ' : (confirmAction.kind === 'rerun_failed' ? ' 仅重跑失败 Job ' : ' 重跑全部任务 ')}
              </strong>
              吗？
            </p>
            <div className="gat-row" style={{ justifyContent: 'flex-end' }}>
              <button type="button" className="gat-btn" onClick={() => { setConfirmAction(null) }}>返回</button>
              <button type="button" className="gat-btn gat-btn-primary" onClick={() => { void handleRunMutation() }}>确认执行</button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}
