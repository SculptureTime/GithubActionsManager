import { useState, type ReactNode } from 'react'
import type {
  GitHubActionsClientBridge,
  ManagerSettings,
  OperationRecord,
  RateLimitSnapshot,
} from '@gat/core'
import { PaginationBar } from '../components/PaginationBar.tsx'
import { formatLocalTime } from '../i18n.ts'

export interface SettingsViewProps {
  api: GitHubActionsClientBridge
  settings: ManagerSettings
  operations: OperationRecord[]
  rateLimits: RateLimitSnapshot[]
  onSettingsUpdated: (next: ManagerSettings) => void
  onReloadBootstrap: () => Promise<void>
  onError: (msg: string) => void
  onNotice: (msg: string) => void
}

/**
 * 系统设置页面：多账号与安全凭证绑定、Fine-grained PAT 权限指引、轮询代理配置与最近 200 条操作审计。
 */
export function SettingsView(props: SettingsViewProps): ReactNode {
  const { api, settings, operations, rateLimits, onSettingsUpdated, onReloadBootstrap, onError, onNotice } = props
  const [newToken, setNewToken] = useState<string>('')
  const [newApiBase, setNewApiBase] = useState<string>('https://api.github.com')
  const [addingAccount, setAddingAccount] = useState<boolean>(false)

  const [refreshTokenAccountId, setRefreshTokenAccountId] = useState<string | null>(null)
  const [refreshTokenInput, setRefreshTokenInput] = useState<string>('')

  const [proxyUrl, setProxyUrl] = useState<string>(settings.proxyUrl)
  const [activeInterval, setActiveInterval] = useState<number>(settings.polling.activeRunIntervalSec)
  const [overviewInterval, setOverviewInterval] = useState<number>(settings.polling.overviewIntervalSec)
  const [timeoutMs, setTimeoutMs] = useState<number>(settings.polling.requestTimeoutMs)
  const [auditSourceFilter, setAuditSourceFilter] = useState<'all' | 'ui' | 'ai-tool'>('all')
  const [auditPage, setAuditPage] = useState<number>(1)
  const [auditPageSize, setAuditPageSize] = useState<number>(15)

  const handleAddAccount = async (): Promise<void> => {
    setAddingAccount(true)
    try {
      const res = await api.addAccount({ token: newToken, apiBaseUrl: newApiBase })
      setNewToken('')
      onSettingsUpdated(res.settings)
      await onReloadBootstrap()
      onNotice(`GitHub 账号 ${res.account.login} 验证通过并已安全保存凭证`)
    } catch (error) {
      let msg = String(error)
      if (error instanceof Error) {
        msg = error.message
      }
      onError(msg)
    } finally {
      setAddingAccount(false)
    }
  }

  const handleUpdateToken = async (): Promise<void> => {
    if (!refreshTokenAccountId) {
      return
    }
    try {
      const acc = await api.updateAccountToken({ accountId: refreshTokenAccountId, token: refreshTokenInput })
      setRefreshTokenAccountId(null)
      setRefreshTokenInput('')
      await onReloadBootstrap()
      onNotice(`账号 ${acc.login} 的 Token 已更新`)
    } catch (error) {
      let msg = String(error)
      if (error instanceof Error) {
        msg = error.message
      }
      onError(msg)
    }
  }

  const handleRemoveAccount = async (accountId: string): Promise<void> => {
    try {
      const next = await api.removeAccount({ accountId })
      onSettingsUpdated(next)
      await onReloadBootstrap()
      onNotice('已移除账号及其关联的本地凭证')
    } catch (error) {
      let msg = String(error)
      if (error instanceof Error) {
        msg = error.message
      }
      onError(msg)
    }
  }

  const handleSavePreferences = async (): Promise<void> => {
    try {
      const next = await api.updatePreferences({
        proxyUrl,
        polling: {
          activeRunIntervalSec: activeInterval,
          overviewIntervalSec: overviewInterval,
          requestTimeoutMs: timeoutMs,
        },
      })
      onSettingsUpdated(next)
      onNotice('网络与轮询配置已保存')
    } catch (error) {
      let msg = String(error)
      if (error instanceof Error) {
        msg = error.message
      }
      onError(msg)
    }
  }

  const filteredOps = operations.filter((op) => {
    if (auditSourceFilter === 'all') {
      return true
    }
    return op.source === auditSourceFilter
  })

  return (
    <div style={{ flex: '1 0 auto', display: 'flex', flexDirection: 'column' }}>
      <div className="gat-two-col" style={{ marginBottom: '16px', flexShrink: 0 }}>
        <div className="gat-card">
          <div className="gat-section-header">
            <h3 className="gat-section-title">GitHub 多账号与凭证管理</h3>
          </div>
          <p className="gat-hint" style={{ marginTop: 0 }}>
            Token 存储在宿主安全凭证库中（settings.json 仅保存凭证引用 ID）。推荐使用按需最小授权的 Fine-grained PAT：
            Metadata(Read)、Actions(Read &amp; write)、Contents(Read)、Variables/Secrets(按需 Read &amp; write)。
          </p>

          <div className="gat-list" style={{ marginBottom: '14px' }}>
            {settings.accounts.length === 0 ? (
              <div className="gat-hint">暂未添加账号</div>
            ) : (
              settings.accounts.map((acc) => {
                const quota = rateLimits.find((r) => r.accountId === acc.id)
                return (
                  <div key={acc.id} className="gat-list-item">
                    <div className="gat-item-main">
                      <div className="gat-item-title">{acc.login} {acc.name ? `(${acc.name})` : ''}</div>
                      <div className="gat-item-sub">
                        API: {acc.apiBaseUrl}
                        {quota ? ` · 剩余配额 ${String(quota.remaining)}/${String(quota.limit)} (重置 ${formatLocalTime(quota.resetAt)})` : ''}
                      </div>
                    </div>
                    <div className="gat-row">
                      <button
                        type="button"
                        className="gat-btn"
                        onClick={() => {
                          setRefreshTokenAccountId(acc.id)
                          setRefreshTokenInput('')
                        }}
                      >
                        更新 Token
                      </button>
                      <button
                        type="button"
                        className="gat-btn gat-btn-danger"
                        onClick={() => {
                          void handleRemoveAccount(acc.id)
                        }}
                      >
                        移除
                      </button>
                    </div>
                  </div>
                )
              })
            )}
          </div>

          <div style={{ borderTop: '1px solid var(--gat-border)', paddingTop: '12px' }}>
            <div className="gat-label" style={{ marginBottom: '8px' }}>添加新 GitHub 账号</div>
            <div className="gat-field">
              <input
                type="password"
                autoComplete="new-password"
                className="gat-input"
                placeholder="粘贴 github_pat_... 或 ghp_... Token"
                value={newToken}
                onChange={(e) => {
                  setNewToken(e.target.value)
                }}
              />
            </div>
            <div className="gat-row">
              <input
                className="gat-input"
                style={{ flex: 1 }}
                value={newApiBase}
                placeholder="https://api.github.com"
                onChange={(e) => {
                  setNewApiBase(e.target.value)
                }}
              />
              <button
                type="button"
                className="gat-btn gat-btn-primary"
                disabled={addingAccount || newToken.trim().length === 0}
                onClick={() => {
                  void handleAddAccount()
                }}
              >
                {addingAccount ? '验证中...' : '验证并绑定账号'}
              </button>
            </div>
          </div>
        </div>

        <div className="gat-card">
          <div className="gat-section-header">
            <h3 className="gat-section-title">界面偏好、代理与分级轮询</h3>
          </div>

          <div className="gat-row" style={{ marginBottom: '12px' }}>
            <div className="gat-field" style={{ flex: 1, marginBottom: 0 }}>
              <label className="gat-label">界面语言</label>
              <select
                className="gat-select"
                value={settings.language}
                onChange={(e) => {
                  void api.updatePreferences({ language: e.target.value as 'zh' | 'en' }).then(onSettingsUpdated)
                }}
              >
                <option value="zh">简体中文</option>
                <option value="en">English</option>
              </select>
            </div>

            <div className="gat-field" style={{ flex: 1, marginBottom: 0 }}>
              <label className="gat-label">主题配色</label>
              <select
                className="gat-select"
                value={settings.theme}
                onChange={(e) => {
                  void api.updatePreferences({ theme: e.target.value as 'system' | 'light' | 'dark' }).then(onSettingsUpdated)
                }}
              >
                <option value="system">跟随宿主 / 系统</option>
                <option value="light">浅色 (Light)</option>
                <option value="dark">深色 (Dark)</option>
              </select>
            </div>
          </div>

          <div className="gat-field">
            <label className="gat-label">HTTPS 代理地址（可选，DSH Node 环境生效）</label>
            <input
              className="gat-input"
              placeholder="例如 http://127.0.0.1:7890"
              value={proxyUrl}
              onChange={(e) => {
                setProxyUrl(e.target.value)
              }}
            />
          </div>

          <div className="gat-row" style={{ marginBottom: '12px' }}>
            <div className="gat-field" style={{ flex: 1, marginBottom: 0 }}>
              <label className="gat-label">当前查看运行任务刷新 (秒)</label>
              <input
                type="number"
                min={5}
                max={300}
                className="gat-input"
                value={activeInterval}
                onChange={(e) => {
                  setActiveInterval(Number(e.target.value))
                }}
              />
            </div>
            <div className="gat-field" style={{ flex: 1, marginBottom: 0 }}>
              <label className="gat-label">总览刷新间隔 (秒)</label>
              <input
                type="number"
                min={15}
                max={1800}
                className="gat-input"
                value={overviewInterval}
                onChange={(e) => {
                  setOverviewInterval(Number(e.target.value))
                }}
              />
            </div>
            <div className="gat-field" style={{ flex: 1, marginBottom: 0 }}>
              <label className="gat-label">请求超时 (毫秒)</label>
              <input
                type="number"
                min={3000}
                max={120000}
                className="gat-input"
                value={timeoutMs}
                onChange={(e) => {
                  setTimeoutMs(Number(e.target.value))
                }}
              />
            </div>
          </div>

          <button type="button" className="gat-btn gat-btn-primary" onClick={() => { void handleSavePreferences() }}>
            保存轮询与代理设置
          </button>
        </div>
      </div>

      <div className="gat-card gat-card-fill" style={{ flex: '1 0 300px', minHeight: '300px' }}>
        <div className="gat-section-header" style={{ flexShrink: 0 }}>
          <h3 className="gat-section-title">最近操作与 AI 审计记录 ({filteredOps.length} / 最多保留 200 条)</h3>
          <select
            className="gat-select"
            value={auditSourceFilter}
            onChange={(e) => {
              setAuditSourceFilter(e.target.value as 'all' | 'ui' | 'ai-tool')
              setAuditPage(1)
            }}
          >
            <option value="all">全部来源</option>
            <option value="ui">仅界面操作 (UI)</option>
            <option value="ai-tool">仅 AI Tool 审批执行</option>
          </select>
        </div>
        {filteredOps.length === 0 ? (
          <div className="gat-empty">暂无外部写操作审计记录</div>
        ) : (
          <div className="gat-page-fill">
            <div className="gat-scroll-area">
          <table className="gat-table">
            <thead>
              <tr>
                <th>时间</th>
                <th>来源</th>
                <th>操作类型</th>
                <th>仓库</th>
                <th>目标资源</th>
                <th>结果</th>
                <th>备注</th>
              </tr>
            </thead>
            <tbody>
              {filteredOps.slice((auditPage - 1) * auditPageSize, auditPage * auditPageSize).map((op) => {
                let resTone: 'success' | 'danger' | 'warn' = 'success'
                if (op.result === 'failure') {
                  resTone = 'danger'
                } else if (op.result === 'unknown') {
                  resTone = 'warn'
                }
                return (
                  <tr key={op.id}>
                    <td>{formatLocalTime(op.timestamp)}</td>
                    <td><span className="gat-badge" data-tone={op.source === 'ai-tool' ? 'accent' : 'neutral'}>{op.source}</span></td>
                    <td><span className="gat-code-inline">{op.operation}</span></td>
                    <td>{op.repository ?? '-'}</td>
                    <td>{op.resource}</td>
                    <td><span className="gat-badge" data-tone={resTone}>{op.result}</span></td>
                    <td>{op.detail ?? '-'}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
            </div>
          <PaginationBar
            page={auditPage}
            pageSize={auditPageSize}
            totalItems={filteredOps.length}
            pageSizeOptions={[10, 15, 30, 50]}
            onPageChange={setAuditPage}
            onPageSizeChange={(nextSize) => {
              setAuditPageSize(nextSize)
              setAuditPage(1)
            }}
          />
        </div>
        )}
      </div>

      {refreshTokenAccountId ? (
        <div className="gat-modal-backdrop">
          <div className="gat-modal">
            <h3 className="gat-section-title" style={{ marginBottom: '10px' }}>更新账号 Personal Access Token</h3>
            <div className="gat-field">
              <input
                type="password"
                autoComplete="new-password"
                className="gat-input"
                placeholder="输入该账号新的 GitHub PAT"
                value={refreshTokenInput}
                onChange={(e) => {
                  setRefreshTokenInput(e.target.value)
                }}
              />
            </div>
            <div className="gat-row" style={{ justifyContent: 'flex-end' }}>
              <button type="button" className="gat-btn" onClick={() => { setRefreshTokenAccountId(null) }}>取消</button>
              <button type="button" className="gat-btn gat-btn-primary" onClick={() => { void handleUpdateToken() }}>验证并更新</button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}
