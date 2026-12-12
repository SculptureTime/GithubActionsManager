import { useEffect, useRef, useState, type ReactNode } from 'react'
import type {
  GitHubActionsClientBridge,
  RepositoryConfig,
  RepositorySecret,
  RepositoryVariable,
  VariableBatchDiffItem,
  VariableBatchUpdateResult,
} from '@gat/core'
import { formatLocalTime } from '../i18n.ts'

export interface VariablesSecretsPanelProps {
  api: GitHubActionsClientBridge
  repo: RepositoryConfig
  onError: (msg: string) => void
  onNotice: (msg: string) => void
}

function parseKeyValueInput(raw: string): Record<string, string> {
  const trimmed = raw.trim()
  if (trimmed.length === 0) {
    return {}
  }
  if (trimmed.startsWith('{')) {
    const obj = JSON.parse(trimmed) as Record<string, unknown>
    const result: Record<string, string> = {}
    for (const [k, v] of Object.entries(obj)) {
      result[k.trim()] = String(v ?? '')
    }
    return result
  }
  const result: Record<string, string> = {}
  for (const line of trimmed.split(/\r?\n/)) {
    const clean = line.trim()
    if (clean.length === 0 || clean.startsWith('#')) {
      continue
    }
    const eqIdx = clean.indexOf('=')
    if (eqIdx <= 0) {
      throw new Error(`无法解析行 "${clean}"，请使用 KEY=VALUE 格式或 JSON 对象`)
    }
    const key = clean.slice(0, eqIdx).trim()
    const val = clean.slice(eqIdx + 1)
    result[key] = val
  }
  return result
}

/**
 * 仓库级 Variables（含批量 Diff 预览与非事务结果报告）与 Secrets（单向加密写入）管理面板。
 */
export function VariablesSecretsPanel(props: VariablesSecretsPanelProps): ReactNode {
  const { api, repo, onError, onNotice } = props
  const [variables, setVariables] = useState<RepositoryVariable[]>([])
  const [secrets, setSecrets] = useState<RepositorySecret[]>([])
  const [loadedRepoId, setLoadedRepoId] = useState<string | null>(null)
  const [loading, setLoading] = useState<boolean>(false)
  const [search, setSearch] = useState<string>('')
  const loadSeqRef = useRef<number>(0)
  const currentRepoIdRef = useRef<string>(repo.id)
  currentRepoIdRef.current = repo.id

  // 单个 Variable 编辑状态
  const [varModal, setVarModal] = useState<{ open: boolean; isNew: boolean; name: string; value: string }>({
    open: false,
    isNew: true,
    name: '',
    value: '',
  })

  // 批量 Variable 导入与预览状态
  const [batchOpen, setBatchOpen] = useState<boolean>(false)
  const [batchText, setBatchText] = useState<string>('')
  const [batchDiffs, setBatchDiffs] = useState<VariableBatchDiffItem[] | null>(null)
  const [batchResult, setBatchResult] = useState<VariableBatchUpdateResult | null>(null)

  // Secret 安全写入状态（提交或关闭立即清空明文）
  const [secretModal, setSecretModal] = useState<{ open: boolean; name: string; plaintext: string }>({
    open: false,
    name: '',
    plaintext: '',
  })

  // 删除二次确认弹窗（绑定 repoId，防止切换仓库后误删目标仓库的同名变量）
  const [confirmDelete, setConfirmDelete] = useState<{ kind: 'variable' | 'secret'; name: string; repoId: string } | null>(null)

  const reloadAll = async (targetRepoId: string = currentRepoIdRef.current): Promise<void> => {
    if (targetRepoId !== currentRepoIdRef.current) {
      return
    }
    const seq = loadSeqRef.current + 1
    loadSeqRef.current = seq
    setLoading(true)
    try {
      const [varsRes, secRes] = await Promise.all([
        api.listVariables({ repoConfigId: targetRepoId }),
        api.listSecrets({ repoConfigId: targetRepoId }),
      ])
      if (seq !== loadSeqRef.current || targetRepoId !== currentRepoIdRef.current) {
        return
      }
      setVariables(varsRes)
      setSecrets(secRes)
      setLoadedRepoId(targetRepoId)
    } catch (error) {
      if (seq !== loadSeqRef.current || targetRepoId !== currentRepoIdRef.current) {
        return
      }
      setVariables([])
      setSecrets([])
      setLoadedRepoId(null)
      let msg = String(error)
      if (error instanceof Error) {
        msg = error.message
      }
      onError(msg)
    } finally {
      if (seq === loadSeqRef.current && targetRepoId === currentRepoIdRef.current) {
        setLoading(false)
      }
    }
  }

  useEffect(() => {
    // 切换仓库时立即清空旧列表与未关闭的编辑/删除弹窗，避免慢请求或失败场景下误操作旧数据
    setVariables([])
    setSecrets([])
    setLoadedRepoId(null)
    setConfirmDelete(null)
    setVarModal({ open: false, isNew: true, name: '', value: '' })
    setSecretModal({ open: false, name: '', plaintext: '' })
    setBatchOpen(false)
    setBatchDiffs(null)
    setBatchResult(null)
    void reloadAll(repo.id)
  }, [repo.id])

  const handleSaveVariable = async (): Promise<void> => {
    const targetRepoId = repo.id
    const targetName = varModal.name
    try {
      await api.saveVariable({
        repoConfigId: targetRepoId,
        name: targetName,
        value: varModal.value,
        isNew: varModal.isNew,
      })
      onNotice(`变量 ${targetName} 已保存`)
      if (currentRepoIdRef.current === targetRepoId) {
        setVarModal({ open: false, isNew: true, name: '', value: '' })
        await reloadAll(targetRepoId)
      }
    } catch (error) {
      let msg = String(error)
      if (error instanceof Error) {
        msg = error.message
      }
      onError(msg)
    }
  }

  const handlePreviewBatch = async (): Promise<void> => {
    const targetRepoId = repo.id
    try {
      const parsed = parseKeyValueInput(batchText)
      if (Object.keys(parsed).length === 0) {
        throw new Error('请输入至少一条变量配置')
      }
      const diffs = await api.previewBatchVariables({ repoConfigId: targetRepoId, entries: parsed })
      if (currentRepoIdRef.current === targetRepoId) {
        setBatchDiffs(diffs)
        setBatchResult(null)
      }
    } catch (error) {
      let msg = String(error)
      if (error instanceof Error) {
        msg = error.message
      }
      onError(msg)
    }
  }

  const handleApplyBatch = async (): Promise<void> => {
    const targetRepoId = repo.id
    try {
      const parsed = parseKeyValueInput(batchText)
      const res = await api.applyBatchVariables({ repoConfigId: targetRepoId, entries: parsed })
      if (res.failed.length === 0) {
        onNotice(`批量更新完成，成功写入 ${String(res.succeeded.length)} 项变量`)
      }
      if (currentRepoIdRef.current === targetRepoId) {
        setBatchResult(res)
        await reloadAll(targetRepoId)
      }
    } catch (error) {
      let msg = String(error)
      if (error instanceof Error) {
        msg = error.message
      }
      onError(msg)
    }
  }

  const handleSaveSecret = async (): Promise<void> => {
    const targetRepoId = repo.id
    const targetName = secretModal.name
    const valueToEncrypt = secretModal.plaintext
    try {
      await api.saveSecret({
        repoConfigId: targetRepoId,
        name: targetName,
        plaintextValue: valueToEncrypt,
      })
      onNotice(`Secret "${targetName}" 已完成公钥加密并安全上传`)
      if (currentRepoIdRef.current === targetRepoId) {
        // 成功后立即清空内存明文状态
        setSecretModal({ open: false, name: '', plaintext: '' })
        await reloadAll(targetRepoId)
      }
    } catch (error) {
      let msg = String(error)
      if (error instanceof Error) {
        msg = error.message
      }
      onError(msg)
    }
  }

  const handleConfirmDelete = async (): Promise<void> => {
    if (!confirmDelete || confirmDelete.repoId !== repo.id) {
      setConfirmDelete(null)
      return
    }
    const target = confirmDelete
    try {
      if (target.kind === 'variable') {
        await api.deleteVariable({ repoConfigId: target.repoId, name: target.name })
      } else {
        await api.deleteSecret({ repoConfigId: target.repoId, name: target.name })
      }
      onNotice(`已删除 ${target.name}`)
      if (currentRepoIdRef.current === target.repoId) {
        setConfirmDelete(null)
        await reloadAll(target.repoId)
      }
    } catch (error) {
      let msg = String(error)
      if (error instanceof Error) {
        msg = error.message
      }
      onError(msg)
    }
  }

  const kw = search.trim().toLowerCase()
  const isCurrentRepoLoaded = loadedRepoId === repo.id
  const filteredVars = isCurrentRepoLoaded
    ? variables.filter((v) => v.name.toLowerCase().includes(kw) || v.value.toLowerCase().includes(kw))
    : []
  const filteredSecrets = isCurrentRepoLoaded
    ? secrets.filter((s) => s.name.toLowerCase().includes(kw))
    : []

  return (
    <div className="gat-page-fill">
      <div className="gat-section-header" style={{ flexShrink: 0 }}>
        <div className="gat-row">
          <input
            className="gat-input"
            placeholder="搜索变量名或 Secret 名..."
            value={search}
            onChange={(e) => {
              setSearch(e.target.value)
            }}
          />
          <button type="button" className="gat-btn" disabled={loading} onClick={() => { void reloadAll() }}>
            {loading ? '加载中...' : '刷新列表'}
          </button>
        </div>
        <span className="gat-hint">作用域：Repository ({repo.fullName}) · Secrets 仅支持单向加密写入，不可读取明文</span>
      </div>

      <div className="gat-two-col" style={{ flex: 1, minHeight: 0 }}>
        <div className="gat-card">
          <div className="gat-section-header">
            <h3 className="gat-section-title">Repository Variables ({filteredVars.length})</h3>
            <div className="gat-row">
              <button
                type="button"
                className="gat-btn"
                onClick={() => {
                  const exported = variables.map((v) => `${v.name}=${v.value}`).join('\n')
                  setBatchText(exported)
                  setBatchDiffs(null)
                  setBatchResult(null)
                  setBatchOpen(true)
                }}
              >
                批量导入/导出
              </button>
              <button
                type="button"
                className="gat-btn gat-btn-primary"
                onClick={() => {
                  setVarModal({ open: true, isNew: true, name: '', value: '' })
                }}
              >
                + 新增变量
              </button>
            </div>
          </div>

          {filteredVars.length === 0 ? (
            <div className="gat-empty">当前仓库暂无普通变量</div>
          ) : (
            <table className="gat-table">
              <thead>
                <tr>
                  <th>变量名</th>
                  <th>当前值</th>
                  <th>更新时间</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {filteredVars.map((v) => (
                  <tr key={v.name}>
                    <td><span className="gat-code-inline">{v.name}</span></td>
                    <td style={{ wordBreak: 'break-all' }}>{v.value}</td>
                    <td>{formatLocalTime(v.updatedAt)}</td>
                    <td>
                      <div className="gat-row">
                        <button
                          type="button"
                          className="gat-btn"
                          onClick={() => {
                            setVarModal({ open: true, isNew: false, name: v.name, value: v.value })
                          }}
                        >
                          编辑
                        </button>
                        <button
                          type="button"
                          className="gat-btn gat-btn-danger"
                          onClick={() => {
                            setConfirmDelete({ kind: 'variable', name: v.name, repoId: repo.id })
                          }}
                        >
                          删除
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        <div className="gat-card">
          <div className="gat-section-header">
            <h3 className="gat-section-title">Repository Secrets ({filteredSecrets.length})</h3>
            <button
              type="button"
              className="gat-btn gat-btn-primary"
              onClick={() => {
                setSecretModal({ open: true, name: '', plaintext: '' })
              }}
            >
              + 新增 Secret
            </button>
          </div>

          {filteredSecrets.length === 0 ? (
            <div className="gat-empty">当前仓库暂无已配置 Secret</div>
          ) : (
            <div className="gat-list">
              {filteredSecrets.map((s) => (
                <div key={s.name} className="gat-list-item">
                  <div className="gat-item-main">
                    <div className="gat-item-title"><span className="gat-code-inline">{s.name}</span></div>
                    <div className="gat-item-sub">已配置 · 原始明文不可读取 · 更新于 {formatLocalTime(s.updatedAt)}</div>
                  </div>
                  <div className="gat-row">
                    <button
                      type="button"
                      className="gat-btn"
                      onClick={() => {
                        setSecretModal({ open: true, name: s.name, plaintext: '' })
                      }}
                    >
                      覆盖新值
                    </button>
                    <button
                      type="button"
                      className="gat-btn gat-btn-danger"
                      onClick={() => {
                        setConfirmDelete({ kind: 'secret', name: s.name, repoId: repo.id })
                      }}
                    >
                      删除
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {varModal.open ? (
        <div className="gat-modal-backdrop">
          <div className="gat-modal">
            <h3 className="gat-section-title" style={{ marginBottom: '12px' }}>
              {varModal.isNew ? '新增 Repository Variable' : `编辑变量 ${varModal.name}`}
            </h3>
            <div className="gat-field">
              <label className="gat-label">变量名称 *</label>
              <input
                className="gat-input"
                disabled={!varModal.isNew}
                value={varModal.name}
                placeholder="例如 BUILD_ENV"
                onChange={(e) => {
                  setVarModal({ ...varModal, name: e.target.value })
                }}
              />
            </div>
            <div className="gat-field">
              <label className="gat-label">变量值 *</label>
              <textarea
                className="gat-textarea"
                value={varModal.value}
                onChange={(e) => {
                  setVarModal({ ...varModal, value: e.target.value })
                }}
              />
            </div>
            <div className="gat-row" style={{ justifyContent: 'flex-end' }}>
              <button type="button" className="gat-btn" onClick={() => { setVarModal({ open: false, isNew: true, name: '', value: '' }) }}>
                取消
              </button>
              <button type="button" className="gat-btn gat-btn-primary" onClick={() => { void handleSaveVariable() }}>
                确认保存
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {batchOpen ? (
        <div className="gat-modal-backdrop">
          <div className="gat-modal">
            <h3 className="gat-section-title" style={{ marginBottom: '8px' }}>批量导入 / 修改普通变量</h3>
            <p className="gat-hint" style={{ marginTop: 0 }}>支持每行一条 KEY=VALUE 或 JSON 对象格式。执行写入前必须先核对变更预览。</p>
            <div className="gat-field">
              <textarea
                className="gat-textarea"
                style={{ minHeight: '140px' }}
                value={batchText}
                onChange={(e) => {
                  setBatchText(e.target.value)
                  setBatchDiffs(null)
                }}
              />
            </div>

            {batchDiffs ? (
              <div style={{ marginBottom: '12px' }}>
                <div className="gat-label" style={{ marginBottom: '6px' }}>变更对比预览：</div>
                <table className="gat-table">
                  <thead>
                    <tr>
                      <th>变量名</th>
                      <th>动作</th>
                      <th>修改前</th>
                      <th>修改后</th>
                    </tr>
                  </thead>
                  <tbody>
                    {batchDiffs.map((d) => (
                      <tr key={d.name}>
                        <td><span className="gat-code-inline">{d.name}</span></td>
                        <td>{d.action}</td>
                        <td>{d.beforeValue ?? '(不存在)'}</td>
                        <td>{d.afterValue}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}

            {batchResult ? (
              <div className="gat-banner" data-tone={batchResult.failed.length > 0 ? 'warn' : 'success'}>
                <div>
                  <div>成功：{batchResult.succeeded.join(', ') || '无'}</div>
                  {batchResult.failed.length > 0 ? (
                    <div style={{ marginTop: '4px' }}>
                      部分失败明细：{batchResult.failed.map((f) => `${f.name} (${f.error})`).join('；')}
                    </div>
                  ) : null}
                </div>
              </div>
            ) : null}

            <div className="gat-row" style={{ justifyContent: 'flex-end' }}>
              <button type="button" className="gat-btn" onClick={() => { setBatchOpen(false) }}>
                关闭
              </button>
              <button type="button" className="gat-btn" onClick={() => { void handlePreviewBatch() }}>
                生成变更预览
              </button>
              {batchDiffs ? (
                <button type="button" className="gat-btn gat-btn-primary" onClick={() => { void handleApplyBatch() }}>
                  确认批量写入
                </button>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}

      {secretModal.open ? (
        <div className="gat-modal-backdrop">
          <div className="gat-modal">
            <h3 className="gat-section-title" style={{ marginBottom: '8px' }}>安全设置 Repository Secret</h3>
            <p className="gat-hint" style={{ marginTop: 0 }}>
              明文仅在提交瞬间发往本地宿主插件后端，使用 GitHub 仓库公钥执行 LibSodium Sealed Box 加密后上传，本地不落盘、不进审计日志、不进 AI 上下文。
            </p>
            <div className="gat-field">
              <label className="gat-label">Secret 名称 *</label>
              <input
                className="gat-input"
                value={secretModal.name}
                placeholder="例如 DEPLOY_TOKEN"
                onChange={(e) => {
                  setSecretModal({ ...secretModal, name: e.target.value })
                }}
              />
            </div>
            <div className="gat-field">
              <label className="gat-label">新 Secret 明文值 *</label>
              <input
                type="password"
                autoComplete="new-password"
                className="gat-input"
                value={secretModal.plaintext}
                placeholder="输入新的密钥内容"
                onChange={(e) => {
                  setSecretModal({ ...secretModal, plaintext: e.target.value })
                }}
              />
            </div>
            <div className="gat-row" style={{ justifyContent: 'flex-end' }}>
              <button
                type="button"
                className="gat-btn"
                onClick={() => {
                  setSecretModal({ open: false, name: '', plaintext: '' })
                }}
              >
                取消
              </button>
              <button type="button" className="gat-btn gat-btn-primary" onClick={() => { void handleSaveSecret() }}>
                公钥加密并上传
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {confirmDelete ? (
        <div className="gat-modal-backdrop">
          <div className="gat-modal">
            <h3 className="gat-section-title" style={{ marginBottom: '8px' }}>
              确认删除 {confirmDelete.kind === 'secret' ? 'Secret' : 'Variable'}
            </h3>
            <p>
              确定要从仓库 <strong>{repo.fullName}</strong> 中永久删除 <span className="gat-code-inline">{confirmDelete.name}</span> 吗？
              {confirmDelete.kind === 'secret' ? ' 删除后所有引用该 Secret 的工作流在下次运行时可能会认证失败。' : ''}
            </p>
            <div className="gat-row" style={{ justifyContent: 'flex-end' }}>
              <button type="button" className="gat-btn" onClick={() => { setConfirmDelete(null) }}>取消</button>
              <button type="button" className="gat-btn gat-btn-danger" onClick={() => { void handleConfirmDelete() }}>确认删除</button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}
