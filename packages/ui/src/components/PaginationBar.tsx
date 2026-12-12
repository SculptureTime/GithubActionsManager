import type { ReactNode } from 'react'

export interface PaginationBarProps {
  page: number
  pageSize: number
  totalItems: number
  pageSizeOptions?: number[]
  disabled?: boolean
  onPageChange: (nextPage: number) => void
  onPageSizeChange?: (nextSize: number) => void
}

/**
 * 通用记录分页栏（用于总览最近运行、仓库运行历史与设置操作审计）。
 */
export function PaginationBar(props: PaginationBarProps): ReactNode {
  const { page, pageSize, totalItems, pageSizeOptions, disabled, onPageChange, onPageSizeChange } = props
  const totalPages = Math.max(1, Math.ceil(totalItems / Math.max(1, pageSize)))
  const safePage = Math.min(Math.max(1, page), totalPages)

  if (totalItems <= 0) {
    return null
  }

  return (
    <div
      className="gat-row"
      style={{
        justifyContent: 'space-between',
        marginTop: '12px',
        paddingTop: '10px',
        borderTop: '1px solid var(--gat-border)',
      }}
    >
      <span className="gat-hint">
        共 {String(totalItems)} 条 · 第 {String(safePage)} / {String(totalPages)} 页
      </span>
      <div className="gat-row">
        {onPageSizeChange && pageSizeOptions && pageSizeOptions.length > 0 ? (
          <select
            className="gat-select"
            style={{ width: 'auto', padding: '4px 8px', fontSize: '12px' }}
            value={pageSize}
            disabled={disabled}
            onChange={(e) => {
              onPageSizeChange(Number(e.target.value))
            }}
          >
            {pageSizeOptions.map((size) => (
              <option key={size} value={size}>{String(size)} 条/页</option>
            ))}
          </select>
        ) : null}
        <button
          type="button"
          className="gat-btn"
          style={{ padding: '4px 10px', fontSize: '12px' }}
          disabled={disabled || safePage <= 1}
          onClick={() => {
            onPageChange(safePage - 1)
          }}
        >
          上一页
        </button>
        <button
          type="button"
          className="gat-btn"
          style={{ padding: '4px 10px', fontSize: '12px' }}
          disabled={disabled || safePage >= totalPages}
          onClick={() => {
            onPageChange(safePage + 1)
          }}
        >
          下一页
        </button>
      </div>
    </div>
  )
}
