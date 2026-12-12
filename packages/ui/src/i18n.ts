import type { NormalizedRunState } from '@gat/core'

export type UiLanguage = 'zh' | 'en'

export type BadgeTone = 'neutral' | 'success' | 'danger' | 'warn' | 'accent'

interface Dictionary {
  appTitle: string
  navOverview: string
  navRepository: string
  navSettings: string
  refresh: string
  watchedRepos: string
  runningNow: string
  todaySuccess: string
  todayFailed: string
  attentionTitle: string
  recentRunsTitle: string
  noAccountsHint: string
  goConfigureAccount: string
  addOrDiscoverRepo: string
  tabWorkflows: string
  tabRuns: string
  tabSchedule: string
  tabParams: string
  runWorkflow: string
  viewYaml: string
  diagnoseSchedule: string
  enable: string
  disable: string
  cancelRun: string
  rerunFailed: string
  rerunAll: string
  aiAnalyzeFailure: string
}

const ZH_DICT: Dictionary = {
  appTitle: 'GitHub Actions 管理中心',
  navOverview: '总览',
  navRepository: '仓库详情',
  navSettings: '设置',
  refresh: '刷新',
  watchedRepos: '关注仓库',
  runningNow: '运行中',
  todaySuccess: '今日成功',
  todayFailed: '今日失败',
  attentionTitle: '需要关注',
  recentRunsTitle: '最近运行记录',
  noAccountsHint: '尚未配置 GitHub 账号凭证，请先前往“设置”添加 Personal Access Token。',
  goConfigureAccount: '前往配置账号',
  addOrDiscoverRepo: '管理关注仓库',
  tabWorkflows: '工作流',
  tabRuns: '运行记录与日志',
  tabSchedule: '定时任务诊断',
  tabParams: '变量与密钥',
  runWorkflow: '手动运行',
  viewYaml: '查看 YAML',
  diagnoseSchedule: '定时诊断',
  enable: '启用',
  disable: '禁用',
  cancelRun: '取消运行',
  rerunFailed: '仅重跑失败 Job',
  rerunAll: '重跑全部',
  aiAnalyzeFailure: 'AI 失败诊断',
}

const EN_DICT: Dictionary = {
  appTitle: 'GitHub Actions Manager',
  navOverview: 'Overview',
  navRepository: 'Repository',
  navSettings: 'Settings',
  refresh: 'Refresh',
  watchedRepos: 'Watched Repos',
  runningNow: 'Running',
  todaySuccess: 'Succeeded Today',
  todayFailed: 'Failed Today',
  attentionTitle: 'Needs Attention',
  recentRunsTitle: 'Recent Runs',
  noAccountsHint: 'No GitHub account configured yet. Add a Personal Access Token in Settings first.',
  goConfigureAccount: 'Configure Account',
  addOrDiscoverRepo: 'Manage Watched Repos',
  tabWorkflows: 'Workflows',
  tabRuns: 'Runs & Logs',
  tabSchedule: 'Schedule Doctor',
  tabParams: 'Variables & Secrets',
  runWorkflow: 'Run workflow',
  viewYaml: 'View YAML',
  diagnoseSchedule: 'Diagnose Cron',
  enable: 'Enable',
  disable: 'Disable',
  cancelRun: 'Cancel Run',
  rerunFailed: 'Re-run Failed Jobs',
  rerunAll: 'Re-run All',
  aiAnalyzeFailure: 'AI Failure Analysis',
}

/**
 * 获取当前语言的文案表。
 */
export function getDict(lang: UiLanguage): Dictionary {
  if (lang === 'en') {
    return EN_DICT
  }
  return ZH_DICT
}

/**
 * 将 11 态运行模型格式化为界面展示文案与语义色调。
 */
export function describeRunState(state: NormalizedRunState, lang: UiLanguage): { label: string; tone: BadgeTone } {
  if (state === 'success') {
    return { label: lang === 'en' ? 'Success' : '成功', tone: 'success' }
  }
  if (state === 'failure') {
    return { label: lang === 'en' ? 'Failure' : '失败', tone: 'danger' }
  }
  if (state === 'timed_out') {
    return { label: lang === 'en' ? 'Timed Out' : '超时', tone: 'danger' }
  }
  if (state === 'in_progress') {
    return { label: lang === 'en' ? 'In Progress' : '运行中', tone: 'accent' }
  }
  if (state === 'queued') {
    return { label: lang === 'en' ? 'Queued' : '排队中', tone: 'warn' }
  }
  if (state === 'pending') {
    return { label: lang === 'en' ? 'Pending' : '等待调度', tone: 'warn' }
  }
  if (state === 'waiting') {
    return { label: lang === 'en' ? 'Waiting Approval' : '等待审批/资源', tone: 'warn' }
  }
  if (state === 'action_required') {
    return { label: lang === 'en' ? 'Action Required' : '需人工处理', tone: 'warn' }
  }
  if (state === 'cancelled') {
    return { label: lang === 'en' ? 'Cancelled' : '已取消', tone: 'neutral' }
  }
  if (state === 'skipped') {
    return { label: lang === 'en' ? 'Skipped' : '已跳过', tone: 'neutral' }
  }
  return { label: lang === 'en' ? 'Unknown' : '未知状态', tone: 'neutral' }
}

/**
 * 格式化工作流启用状态说明。
 */
export function describeWorkflowState(state: string, lang: UiLanguage): { label: string; tone: BadgeTone } {
  if (state === 'active') {
    return { label: lang === 'en' ? 'Active' : '已启用', tone: 'success' }
  }
  if (state === 'disabled_inactivity') {
    return { label: lang === 'en' ? 'Paused (60d Inactivity)' : '60 天休眠停用', tone: 'danger' }
  }
  if (state === 'disabled_fork') {
    return { label: lang === 'en' ? 'Disabled (Fork Default)' : 'Fork 默认禁用', tone: 'warn' }
  }
  if (state === 'disabled_manually') {
    return { label: lang === 'en' ? 'Disabled Manually' : '已手动禁用', tone: 'neutral' }
  }
  return { label: state, tone: 'neutral' }
}

/**
 * 格式化耗时秒数。
 */
export function formatDurationSeconds(seconds?: number): string {
  if (seconds === undefined || seconds < 0) {
    return '-'
  }
  if (seconds < 60) {
    return `${String(seconds)}s`
  }
  const mins = Math.floor(seconds / 60)
  const rem = seconds % 60
  if (mins < 60) {
    return `${String(mins)}m ${String(rem)}s`
  }
  const hrs = Math.floor(mins / 60)
  const remMins = mins % 60
  return `${String(hrs)}h ${String(remMins)}m`
}

/**
 * 格式化 ISO 时间戳为紧凑本地时间。
 */
export function formatLocalTime(iso?: string | null): string {
  if (!iso) {
    return '-'
  }
  const ms = Date.parse(iso)
  if (Number.isNaN(ms)) {
    return iso
  }
  const d = new Date(ms)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}
