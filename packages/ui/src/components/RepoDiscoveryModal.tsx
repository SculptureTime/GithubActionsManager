import { useEffect, useState, type ReactNode } from 'react'
import type { DiscoveredRepository, GitHubActionsClientBridge, ManagerSettings } from '@gat/core'

export interface RepoDiscoveryModalProps {
  api: GitHubActionsClientBridge
  settings: ManagerSettings
  onClose: () => void
  onSettingsUpdated: (next: ManagerSettings) => void
  onRepoAdded: (repoConfigId: string) => void
  onError: (msg: string) => void
}

/**
 * 仓库自动发现、搜索勾选与手动粘贴 owner/repo 链接的弹窗。
 */
export function RepoDiscoveryModal(props: RepoDiscoveryModalProps): ReactNode {
  const { api, settings, onClose, onSettingsUpdated, onRepoAdded, onError } = props
  const [accountId, setAccountId] = useState<string>(settings.activeAccountId ?? settings.accounts[0]?.id ?? '')
  const [manualInput, setManualInput] = useState<string>('')
  const [searchQuery, setSearchQuery] = useState<string>('')
  const [discovered, setDiscovered] = useState<DiscoveredRepository[]>([])
  const [loading, setLoading] = useState<boolean>(false)

  const loadDiscovered = async (accId: string): Promise<void> => {
    if (!accId) {
      return
    }
    setLoading(true)
    try {
      const list = await api.discoverRepositories({ accountId: accId })
      setDiscovered(list)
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
    if (accountId) {
      void loadDiscovered(accountId)
    }
  }, [accountId])

  const handleManualAdd = async (): Promise<void> => {
    if (!accountId || manualInput.trim().length === 0) {
      return
    }
    try {
      const res = await api.addWatchedRepository({
        accountId,
        fullNameOrUrl: manualInput,
      })
      setManualInput('')
      onSettingsUpdated(res.settings)
      onRepoAdded(res.repo.id)
      onClose()
    } catch (error) {
      let msg = String(error)
      if (error instanceof Error) {
        msg = error.message
      }
      onError(msg)
    }
  }

  const kw = searchQuery.trim().toLowerCase()
  const filtered = discovered.filter((r) => r.fullName.toLowerCase().includes(kw))

  return (
    <div className="gat-modal-backdrop">
      <div className="gat-modal" style={{ maxWidth: '680px' }}>
        <div className="gat-section-header">
          <h3 className="gat-section-title">发现并管理关注仓库</h3>
          <button type="button" className="gat-btn" onClick={onClose}>完成</button>
        </div>

        <div className="gat-field">
          <label className="gat-label">所属 GitHub 账号</label>
          <select
            className="gat-select"
            value={accountId}
            onChange={(e) => {
              setAccountId(e.target.value)
            }}
          >
            {settings.accounts.map((acc) => (
              <option key={acc.id} value={acc.id}>{acc.login} ({acc.apiBaseUrl})</option>
            ))}
          </select>
        </div>

        <div className="gat-field">
          <label className="gat-label">手动输入 owner/repo 或粘贴 GitHub 仓库链接</label>
          <div className="gat-row">
            <input
              className="gat-input"
              style={{ flex: 1 }}
              placeholder="例如 SculptureTime/wxread 或 https://github.com/owner/repo"
              value={manualInput}
              onChange={(e) => {
                setManualInput(e.target.value)
              }}
            />
            <button type="button" className="gat-btn gat-btn-primary" onClick={() => { void handleManualAdd() }}>
              直接关注并进入
            </button>
          </div>
        </div>

        <div style={{ borderTop: '1px solid var(--gat-border)', paddingTop: '12px' }}>
          <div className="gat-section-header">
            <label className="gat-label">授权可访问仓库列表 ({filtered.length})</label>
            <input
              className="gat-input"
              style={{ width: '220px' }}
              placeholder="筛选仓库名..."
              value={searchQuery}
              onChange={(e) => {
                setSearchQuery(e.target.value)
              }}
            />
          </div>

          {loading ? (
            <div className="gat-empty">正在读取当前 Token 授权的仓库列表...</div>
          ) : (
            <div className="gat-list" style={{ maxHeight: '320px', overflowY: 'auto' }}>
              {filtered.map((repo) => {
                const configId = `${accountId}:${String(repo.repositoryId)}`
                const isWatched = settings.repositories.some((r) => r.id === configId)
                return (
                  <div key={repo.repositoryId} className="gat-list-item">
                    <div className="gat-item-main">
                      <div className="gat-row">
                        <span className="gat-item-title">{repo.fullName}</span>
                        {repo.isPrivate ? <span className="gat-badge">Private</span> : null}
                        {repo.isFork ? <span className="gat-badge" data-tone="warn">Fork</span> : null}
                      </div>
                      <div className="gat-item-sub">默认分支: {repo.defaultBranch}</div>
                    </div>
                    <button
                      type="button"
                      className={isWatched ? 'gat-btn gat-btn-danger' : 'gat-btn gat-btn-primary'}
                      onClick={() => {
                        void api.toggleWatchRepository({
                          accountId,
                          repo,
                          watch: !isWatched,
                        }).then(onSettingsUpdated)
                      }}
                    >
                      {isWatched ? '取消关注' : '加入关注'}
                    </button>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
