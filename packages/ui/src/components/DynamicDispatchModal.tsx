import { useEffect, useState, type ReactNode } from 'react'
import type {
  GitHubActionsClientBridge,
  ManagerSettings,
  ParsedWorkflowYaml,
  RepositoryConfig,
  WorkflowInputDefinition,
  WorkflowPreset,
  WorkflowSummary,
} from '@gat/core'

export interface DynamicDispatchModalProps {
  api: GitHubActionsClientBridge
  repo: RepositoryConfig
  workflow: WorkflowSummary
  onClose: () => void
  onSettingsUpdated: (next: ManagerSettings) => void
  onDispatched: (runId?: number, message?: string) => void
  onError: (msg: string) => void
}

function buildInitialInputValues(defs: WorkflowInputDefinition[]): Record<string, string | number | boolean> {
  const initial: Record<string, string | number | boolean> = {}
  for (const def of defs) {
    if (def.defaultValue !== undefined) {
      initial[def.name] = def.defaultValue
    } else if (def.type === 'boolean') {
      initial[def.name] = false
    } else if (def.type === 'choice' && def.options && def.options.length > 0 && def.options[0] !== undefined) {
      initial[def.name] = def.options[0]
    } else {
      initial[def.name] = ''
    }
  }
  return initial
}

/**
 * 动态读取指定分支 YAML 并自动渲染 workflow_dispatch 参数表单、运行模板与触发确认弹窗。
 */
export function DynamicDispatchModal(props: DynamicDispatchModalProps): ReactNode {
  const { api, repo, workflow, onClose, onSettingsUpdated, onDispatched, onError } = props
  const [selectedRef, setSelectedRef] = useState<string>(repo.defaultBranch)
  const [branches, setBranches] = useState<string[]>([repo.defaultBranch])
  const [tags, setTags] = useState<string[]>([])
  const [parsed, setParsed] = useState<ParsedWorkflowYaml | null>(null)
  const [presets, setPresets] = useState<WorkflowPreset[]>([])
  const [values, setValues] = useState<Record<string, string | number | boolean>>({})
  const [loadingSchema, setLoadingSchema] = useState<boolean>(false)
  const [submitting, setSubmitting] = useState<boolean>(false)
  const [presetName, setPresetName] = useState<string>('')

  useEffect(() => {
    void api.listBranchesAndTags({ repoConfigId: repo.id }).then((res) => {
      setBranches(res.branches)
      setTags(res.tags)
    }).catch(() => undefined)
  }, [repo.id])

  const loadSchemaForRef = async (refName: string): Promise<void> => {
    setLoadingSchema(true)
    try {
      const res = await api.getWorkflowSchema({
        repoConfigId: repo.id,
        workflowId: workflow.id,
        ref: refName,
      })
      setParsed(res.parsed)
      setPresets(res.presets)
      setValues(buildInitialInputValues(res.parsed.inputs))
    } catch (error) {
      let msg = String(error)
      if (error instanceof Error) {
        msg = error.message
      }
      onError(msg)
    } finally {
      setLoadingSchema(false)
    }
  }

  useEffect(() => {
    void loadSchemaForRef(selectedRef)
  }, [workflow.id, selectedRef])

  const buildCleanedPayloadInputs = (): Record<string, string | number | boolean> => {
    const payload: Record<string, string | number | boolean> = {}
    if (!parsed) {
      return payload
    }
    for (const def of parsed.inputs) {
      const rawVal = values[def.name]
      if (rawVal === undefined) {
        continue
      }
      if (def.type === 'number') {
        if (rawVal === '' && !def.required && def.defaultValue === undefined) {
          continue
        }
        const num = typeof rawVal === 'number' ? rawVal : Number(rawVal)
        if (!Number.isFinite(num)) {
          throw new Error(`参数 "${def.name}" 必须是有效数字`)
        }
        payload[def.name] = num
      } else if (def.type === 'boolean') {
        payload[def.name] = Boolean(rawVal)
      } else {
        const strVal = String(rawVal)
        if (strVal.length === 0 && !def.required && def.defaultValue === undefined) {
          continue
        }
        payload[def.name] = strVal
      }
    }
    return payload
  }

  const handleDispatch = async (): Promise<void> => {
    if (!parsed) {
      return
    }
    setSubmitting(true)
    try {
      const payloadInputs = buildCleanedPayloadInputs()
      const outcome = await api.dispatchWorkflow({
        repoConfigId: repo.id,
        workflowId: workflow.id,
        ref: selectedRef,
        inputs: payloadInputs,
        expectedSchemaHash: parsed.schemaHash,
        source: 'ui',
      })
      onDispatched(outcome.workflowRunId, outcome.message)
      onClose()
    } catch (error) {
      let msg = String(error)
      if (error instanceof Error) {
        msg = error.message
      }
      onError(msg)
    } finally {
      setSubmitting(false)
    }
  }

  const handleSavePreset = async (): Promise<void> => {
    if (!parsed) {
      return
    }
    try {
      const payloadInputs = buildCleanedPayloadInputs()
      const nextSettings = await api.saveWorkflowPreset({
        repoConfigId: repo.id,
        workflowId: workflow.id,
        name: presetName.trim() || `${selectedRef} 常用参数`,
        ref: selectedRef,
        inputs: payloadInputs,
        schemaHash: parsed.schemaHash,
      })
      onSettingsUpdated(nextSettings)
      setPresets(nextSettings.presets.filter(
        (p) => p.accountId === repo.accountId && p.repositoryId === repo.repositoryId && p.workflowId === workflow.id,
      ))
      setPresetName('')
    } catch (error) {
      let msg = String(error)
      if (error instanceof Error) {
        msg = error.message
      }
      onError(msg)
    }
  }

  const handleApplyPreset = (preset: WorkflowPreset): void => {
    if (preset.ref !== selectedRef) {
      setSelectedRef(preset.ref)
    }
    setValues({ ...values, ...preset.inputs })
  }

  return (
    <div className="gat-modal-backdrop">
      <div className="gat-modal">
        <div className="gat-section-header">
          <h3 className="gat-section-title">手动触发工作流 · {workflow.name}</h3>
          <button type="button" className="gat-btn" onClick={onClose}>关闭</button>
        </div>

        <div className="gat-field">
          <label className="gat-label">运行分支或 Tag (切换后自动重新读取对应分支 YAML) *</label>
          <div className="gat-row">
            <select
              className="gat-select"
              style={{ flex: 1 }}
              value={selectedRef}
              onChange={(e) => {
                setSelectedRef(e.target.value)
              }}
            >
              <optgroup label="Branches">
                {branches.map((b) => (
                  <option key={`b-${b}`} value={b}>{b}</option>
                ))}
              </optgroup>
              {tags.length > 0 ? (
                <optgroup label="Tags">
                  {tags.map((t) => (
                    <option key={`t-${t}`} value={t}>{t}</option>
                  ))}
                </optgroup>
              ) : null}
            </select>
            <input
              className="gat-input"
              style={{ width: '180px' }}
              placeholder="或手输分支/Tag"
              value={selectedRef}
              onChange={(e) => {
                setSelectedRef(e.target.value)
              }}
            />
          </div>
        </div>

        {presets.length > 0 ? (
          <div className="gat-field">
            <label className="gat-label">快速套用本地运行预设：</label>
            <div className="gat-row">
              {presets.map((p) => {
                const outdated = parsed !== null && p.schemaHash !== parsed.schemaHash
                return (
                  <div key={p.id} className="gat-row">
                    <button
                      type="button"
                      className="gat-btn"
                      onClick={() => {
                        handleApplyPreset(p)
                      }}
                    >
                      {p.name} ({p.ref}){outdated ? ' [参数定义已更新]' : ''}
                    </button>
                    <button
                      type="button"
                      className="gat-btn gat-btn-danger"
                      onClick={() => {
                        void api.deleteWorkflowPreset({ presetId: p.id }).then((next) => {
                          onSettingsUpdated(next)
                          setPresets(presets.filter((item) => item.id !== p.id))
                        })
                      }}
                    >
                      ×
                    </button>
                  </div>
                )
              })}
            </div>
          </div>
        ) : null}

        {loadingSchema ? (
          <div className="gat-empty">正在读取分支 {selectedRef} 的 YAML 参数定义...</div>
        ) : null}

        {!loadingSchema && parsed && !parsed.hasWorkflowDispatch ? (
          <div className="gat-banner" data-tone="danger">
            <div>分支 <strong>{selectedRef}</strong> 下的 {workflow.path} 未声明 <span className="gat-code-inline">on.workflow_dispatch</span>，无法手动运行。</div>
          </div>
        ) : null}

        {!loadingSchema && parsed && parsed.hasWorkflowDispatch ? (
          <div>
            {parsed.inputs.length === 0 ? (
              <div className="gat-hint" style={{ marginBottom: '14px' }}>此工作流无需额外输入参数，可直接触发运行。</div>
            ) : (
              parsed.inputs.map((def) => {
                const currentVal = values[def.name]
                return (
                  <div key={def.name} className="gat-field">
                    <label className="gat-label">
                      {def.name} {def.required ? <span style={{ color: 'var(--gat-danger)' }}>*</span> : null}
                      <span className="gat-hint" style={{ fontWeight: 400, marginLeft: '6px' }}>({def.type})</span>
                    </label>
                    {def.description ? <div className="gat-hint">{def.description}</div> : null}

                    {def.type === 'boolean' ? (
                      <label className="gat-row" style={{ cursor: 'pointer' }}>
                        <input
                          type="checkbox"
                          checked={Boolean(currentVal)}
                          onChange={(e) => {
                            setValues({ ...values, [def.name]: e.target.checked })
                          }}
                        />
                        <span>{Boolean(currentVal) ? 'true' : 'false'}</span>
                      </label>
                    ) : null}

                    {def.type === 'choice' ? (
                      <select
                        className="gat-select"
                        value={String(currentVal ?? '')}
                        onChange={(e) => {
                          setValues({ ...values, [def.name]: e.target.value })
                        }}
                      >
                        {(def.options ?? []).map((opt) => (
                          <option key={opt} value={opt}>{opt}</option>
                        ))}
                      </select>
                    ) : null}

                    {def.type === 'number' ? (
                      <input
                        type="number"
                        className="gat-input"
                        value={currentVal === undefined ? '' : String(currentVal)}
                        onChange={(e) => {
                          setValues({ ...values, [def.name]: e.target.value })
                        }}
                      />
                    ) : null}

                    {(def.type === 'string' || def.type === 'environment') ? (
                      <input
                        className="gat-input"
                        placeholder={def.type === 'environment' ? '输入目标 GitHub Environment 名称 (如 production)' : ''}
                        value={String(currentVal ?? '')}
                        onChange={(e) => {
                          setValues({ ...values, [def.name]: e.target.value })
                        }}
                      />
                    ) : null}
                  </div>
                )
              })
            )}

            {parsed.inputs.length > 0 ? (
              <div className="gat-row" style={{ marginBottom: '14px', paddingTop: '8px', borderTop: '1px solid var(--gat-border)' }}>
                <input
                  className="gat-input"
                  style={{ flex: 1 }}
                  placeholder="可选：输入名称保存为本地运行模板（禁止含敏感词字段）"
                  value={presetName}
                  onChange={(e) => {
                    setPresetName(e.target.value)
                  }}
                />
                <button type="button" className="gat-btn" onClick={() => { void handleSavePreset() }}>
                  保存模板
                </button>
              </div>
            ) : null}

            <div className="gat-row" style={{ justifyContent: 'flex-end' }}>
              <button type="button" className="gat-btn" onClick={onClose}>取消</button>
              <button
                type="button"
                className="gat-btn gat-btn-primary"
                disabled={submitting}
                onClick={() => {
                  void handleDispatch()
                }}
              >
                {submitting ? '正在触发...' : `确认在 ${selectedRef} 上运行工作流`}
              </button>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  )
}
