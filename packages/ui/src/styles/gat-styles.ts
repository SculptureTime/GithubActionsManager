/**
 * 作用域隔离的公共界面样式表（所有选择器均限定在 .gat-root 下，避免污染 DSH 或 Hanako 宿主全局样式）。
 */
export const GAT_STYLES_CSS = `
.gat-root {
  --gat-bg: #f6f8fa;
  --gat-surface: #ffffff;
  --gat-surface-subtle: #f0f3f6;
  --gat-border: #d0d7de;
  --gat-text: #1f2328;
  --gat-text-muted: #59636e;
  --gat-accent: #0969da;
  --gat-accent-hover: #0550ae;
  --gat-accent-soft: rgba(9, 105, 218, 0.1);
  --gat-success: #1a7f37;
  --gat-success-soft: rgba(26, 127, 55, 0.12);
  --gat-danger: #cf222e;
  --gat-danger-soft: rgba(207, 34, 46, 0.12);
  --gat-warn: #9a6700;
  --gat-warn-soft: rgba(154, 103, 0, 0.14);
  --gat-log-bg: #0d1117;
  --gat-log-text: #e6edf3;
  --gat-radius: 10px;
  box-sizing: border-box;
  width: 100%;
  height: 100%;
  min-height: 100%;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--gat-bg);
  color: var(--gat-text);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  font-size: 13px;
  line-height: 1.5;
}

.gat-root[data-gat-widget="true"] {
  height: auto;
  min-height: 100%;
  overflow-y: auto;
}

.gat-root, .gat-root * {
  scrollbar-width: thin;
  scrollbar-color: rgba(128, 128, 128, 0.35) transparent;
}

.gat-root::-webkit-scrollbar, .gat-root *::-webkit-scrollbar {
  width: 5px;
  height: 5px;
}

.gat-root::-webkit-scrollbar-track, .gat-root *::-webkit-scrollbar-track {
  background: transparent;
}

.gat-root::-webkit-scrollbar-thumb, .gat-root *::-webkit-scrollbar-thumb {
  background: rgba(128, 128, 128, 0.32);
  border-radius: 999px;
}

.gat-root::-webkit-scrollbar-thumb:hover, .gat-root *::-webkit-scrollbar-thumb:hover {
  background: rgba(128, 128, 128, 0.56);
}

.gat-root[data-gat-theme="dark"] {
  --gat-bg: #0d1117;
  --gat-surface: #161b22;
  --gat-surface-subtle: #21262d;
  --gat-border: #30363d;
  --gat-text: #e6edf3;
  --gat-text-muted: #8b949e;
  --gat-accent: #4493f8;
  --gat-accent-hover: #58a6ff;
  --gat-accent-soft: rgba(68, 147, 248, 0.16);
  --gat-success: #3fb950;
  --gat-success-soft: rgba(63, 185, 80, 0.16);
  --gat-danger: #f85149;
  --gat-danger-soft: rgba(248, 81, 73, 0.16);
  --gat-warn: #d29922;
  --gat-warn-soft: rgba(210, 153, 34, 0.18);
  --gat-log-bg: #010409;
  --gat-log-text: #e6edf3;
}

.gat-root *, .gat-root *::before, .gat-root *::after {
  box-sizing: border-box;
}

.gat-container {
  width: 100%;
  max-width: 1360px;
  margin: 0 auto;
  padding: calc(var(--dsh-frame-top-clearance, 0px) + 16px) 22px 18px;
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.gat-page-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  padding-right: 4px;
}

.gat-page-fill {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.gat-card-fill {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.gat-scroll-area {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding-right: 4px;
}

.gat-widget-container {
  padding: 14px;
}

.gat-topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding-bottom: 12px;
  margin-bottom: 14px;
  border-bottom: 1px solid var(--gat-border);
  flex-wrap: wrap;
  flex-shrink: 0;
}

.gat-brand {
  display: flex;
  align-items: center;
  gap: 10px;
}

.gat-brand-title {
  margin: 0;
  font-size: 17px;
  font-weight: 600;
}

.gat-nav {
  display: flex;
  align-items: center;
  gap: 6px;
  background: var(--gat-surface-subtle);
  padding: 4px;
  border-radius: 8px;
  border: 1px solid var(--gat-border);
}

.gat-nav-btn {
  border: none;
  background: transparent;
  color: var(--gat-text-muted);
  padding: 6px 14px;
  border-radius: 6px;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
}

.gat-nav-btn:hover {
  color: var(--gat-text);
}

.gat-nav-btn[data-active="true"] {
  background: var(--gat-surface);
  color: var(--gat-text);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
}

.gat-subtabs {
  display: flex;
  align-items: center;
  gap: 6px;
  border-bottom: 1px solid var(--gat-border);
  margin-bottom: 16px;
  flex-wrap: wrap;
}

.gat-subtab-btn {
  border: none;
  background: transparent;
  color: var(--gat-text-muted);
  padding: 8px 14px;
  font-size: 13px;
  font-weight: 500;
  border-bottom: 2px solid transparent;
  cursor: pointer;
}

.gat-subtab-btn[data-active="true"] {
  color: var(--gat-accent);
  border-bottom-color: var(--gat-accent);
}

.gat-stats-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
  gap: 12px;
  margin-bottom: 18px;
}

.gat-card {
  background: var(--gat-surface);
  border: 1px solid var(--gat-border);
  border-radius: var(--gat-radius);
  padding: 14px 16px;
  min-width: 0;
}

.gat-stat-label {
  color: var(--gat-text-muted);
  font-size: 12px;
  margin-bottom: 4px;
}

.gat-stat-value {
  font-size: 24px;
  font-weight: 700;
  line-height: 1.2;
}

.gat-two-col {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1.15fr);
  gap: 16px;
}

@media (max-width: 920px) {
  .gat-two-col {
    grid-template-columns: 1fr;
  }
}

.gat-split-detail {
  display: grid;
  grid-template-columns: 320px minmax(0, 1fr);
  grid-template-rows: minmax(0, 1fr);
  gap: 14px;
  align-items: stretch;
  flex: 1;
  min-height: 360px;
  overflow: hidden;
}

@media (max-width: 960px) {
  .gat-split-detail {
    grid-template-columns: 1fr;
    grid-template-rows: auto auto;
    overflow: visible;
    flex: 0 0 auto;
    min-height: 0;
  }

  .gat-split-detail > .gat-card-fill:first-child {
    max-height: 280px;
  }

  .gat-split-detail .gat-log-viewer {
    height: 420px;
    flex: none;
  }
}

.gat-section-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 12px;
  flex-wrap: wrap;
}

.gat-section-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
}

.gat-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.gat-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.gat-list-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 12px;
  border: 1px solid var(--gat-border);
  border-radius: 8px;
  background: var(--gat-surface);
}

.gat-list-item[data-clickable="true"] {
  cursor: pointer;
}

.gat-list-item[data-clickable="true"]:hover {
  border-color: var(--gat-accent);
}

.gat-list-item[data-selected="true"] {
  border-color: var(--gat-accent);
  background: var(--gat-accent-soft);
}

.gat-item-main {
  min-width: 0;
  flex: 1;
  overflow: hidden;
}

.gat-item-title {
  font-weight: 600;
  overflow-wrap: anywhere;
  word-break: break-word;
}

.gat-item-sub {
  font-size: 12px;
  color: var(--gat-text-muted);
  margin-top: 2px;
  overflow-wrap: anywhere;
  word-break: break-word;
}

.gat-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
  flex-shrink: 0;
  background: var(--gat-surface-subtle);
  color: var(--gat-text-muted);
}

.gat-badge[data-tone="success"] {
  background: var(--gat-success-soft);
  color: var(--gat-success);
}

.gat-badge[data-tone="danger"] {
  background: var(--gat-danger-soft);
  color: var(--gat-danger);
}

.gat-badge[data-tone="warn"] {
  background: var(--gat-warn-soft);
  color: var(--gat-warn);
}

.gat-badge[data-tone="accent"] {
  background: var(--gat-accent-soft);
  color: var(--gat-accent);
}

.gat-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 6px 12px;
  border-radius: 6px;
  border: 1px solid var(--gat-border);
  background: var(--gat-surface);
  color: var(--gat-text);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}

.gat-btn:hover:not(:disabled) {
  background: var(--gat-surface-subtle);
}

.gat-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.gat-btn-primary {
  background: var(--gat-accent);
  border-color: var(--gat-accent);
  color: #ffffff;
}

.gat-btn-primary:hover:not(:disabled) {
  background: var(--gat-accent-hover);
}

.gat-btn-danger {
  color: var(--gat-danger);
  border-color: var(--gat-danger);
}

.gat-btn-danger:hover:not(:disabled) {
  background: var(--gat-danger-soft);
}

.gat-input, .gat-select, .gat-textarea {
  padding: 6px 10px;
  border-radius: 6px;
  border: 1px solid var(--gat-border);
  background: var(--gat-surface);
  color: var(--gat-text);
  font-size: 13px;
  font-family: inherit;
}

.gat-input:focus, .gat-select:focus, .gat-textarea:focus {
  outline: 2px solid var(--gat-accent);
  outline-offset: -1px;
}

.gat-textarea {
  width: 100%;
  min-height: 90px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
}

.gat-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  margin-bottom: 12px;
}

.gat-label {
  font-size: 12px;
  font-weight: 600;
}

.gat-hint {
  font-size: 11px;
  color: var(--gat-text-muted);
}

.gat-banner {
  padding: 10px 14px;
  border-radius: 8px;
  border: 1px solid var(--gat-border);
  margin-bottom: 14px;
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.gat-banner[data-tone="danger"] {
  background: var(--gat-danger-soft);
  border-color: var(--gat-danger);
  color: var(--gat-danger);
}

.gat-banner[data-tone="warn"] {
  background: var(--gat-warn-soft);
  border-color: var(--gat-warn);
}

.gat-banner[data-tone="success"] {
  background: var(--gat-success-soft);
  border-color: var(--gat-success);
}

.gat-toast-stack {
  position: fixed;
  top: 16px;
  right: 16px;
  z-index: 10000;
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: min(420px, calc(100vw - 32px));
  pointer-events: none;
}

.gat-toast {
  pointer-events: auto;
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 14px;
  border-radius: 10px;
  border: 1px solid var(--gat-border);
  background: var(--gat-surface);
  color: var(--gat-text);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.16);
  font-size: 13px;
  line-height: 1.45;
  animation: gatToastIn 0.18s ease-out;
}

.gat-toast[data-tone="success"] {
  border-left: 4px solid var(--gat-success);
}

.gat-toast[data-tone="danger"] {
  border-left: 4px solid var(--gat-danger);
  color: var(--gat-danger);
}

.gat-toast-close {
  border: none;
  background: transparent;
  color: var(--gat-text-muted);
  cursor: pointer;
  padding: 0 4px;
  font-size: 15px;
  line-height: 1;
  flex-shrink: 0;
}

.gat-toast-close:hover {
  color: var(--gat-text);
}

@keyframes gatToastIn {
  from {
    opacity: 0;
    transform: translateY(-6px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

.gat-log-viewer {
  background: var(--gat-log-bg);
  color: var(--gat-log-text);
  border-radius: 8px;
  border: 1px solid var(--gat-border);
  padding: 12px;
  flex: 1 1 0;
  min-height: 240px;
  overflow: auto;
  scrollbar-color: rgba(200, 210, 225, 0.38) transparent;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
  line-height: 1.55;
  white-space: pre-wrap;
  word-break: break-all;
}

.gat-log-line-error {
  background: rgba(248, 81, 73, 0.22);
  color: #ffa198;
  display: block;
  padding: 0 4px;
  border-left: 2px solid #f85149;
}

.gat-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}

.gat-table th, .gat-table td {
  text-align: left;
  padding: 8px 10px;
  border-bottom: 1px solid var(--gat-border);
  vertical-align: top;
}

.gat-table th {
  color: var(--gat-text-muted);
  font-weight: 600;
  background: var(--gat-surface-subtle);
}

.gat-modal-backdrop {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.48);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  z-index: 9999;
}

.gat-modal {
  background: var(--gat-surface);
  color: var(--gat-text);
  border: 1px solid var(--gat-border);
  border-radius: 12px;
  width: 100%;
  max-width: 640px;
  max-height: 88vh;
  overflow-y: auto;
  padding: 18px 20px;
  box-shadow: 0 12px 36px rgba(0, 0, 0, 0.28);
}

.gat-empty {
  text-align: center;
  padding: 28px 16px;
  color: var(--gat-text-muted);
}

.gat-code-inline {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
  background: var(--gat-surface-subtle);
  padding: 1px 6px;
  border-radius: 4px;
}
`

/**
 * 将公共样式挂载到当前文档，已存在时直接复用。
 */
export function ensureGatStylesMounted(doc?: Document, pluginId?: string): HTMLStyleElement | null {
  let targetDoc = doc
  if (!targetDoc && typeof document !== 'undefined') {
    targetDoc = document
  }
  if (!targetDoc) {
    return null
  }
  const existing = targetDoc.getElementById('gat-shared-styles')
  if (existing && existing instanceof HTMLStyleElement) {
    return existing
  }
  const styleEl = targetDoc.createElement('style')
  styleEl.id = 'gat-shared-styles'
  if (pluginId) {
    styleEl.setAttribute('data-plugin', pluginId)
  }
  styleEl.textContent = GAT_STYLES_CSS
  targetDoc.head.appendChild(styleEl)
  return styleEl
}
