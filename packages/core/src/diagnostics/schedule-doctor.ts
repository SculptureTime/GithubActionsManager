import type {
  CronPreviewResult,
  RepositoryConfig,
  ScheduleCheckItem,
  ScheduleDiagnosticReport,
  ScheduleVerdict,
  WorkflowRunItem,
  WorkflowSummary,
} from '../types/index.ts'
import type { AccountContext, GitHubActionsApiClient } from '../github/client.ts'
import { parseWorkflowYaml } from '../github/yaml-inputs.ts'
import { evaluateCronSchedule } from './cron.ts'

/**
 * 执行完整的 7 步 GitHub Actions 定时任务（on.schedule）诊断。
 * 严格区分“已确认配置/状态异常”、“疑似延迟或漏跑”与“无法确认”，绝不无证据猜测根因。
 */
export async function runScheduleDiagnostics(options: {
  client: GitHubActionsApiClient
  accountCtx: AccountContext
  repoConfig: RepositoryConfig
  workflowId: number
  compareRef?: string
  now?: Date
}): Promise<ScheduleDiagnosticReport> {
  const { client, accountCtx, repoConfig, workflowId, compareRef } = options
  const now = options.now ?? new Date()
  const owner = repoConfig.owner
  const repo = repoConfig.name

  const checks: ScheduleCheckItem[] = []
  const recommendations: string[] = []
  let hasConfirmedFailure = false
  let hasSuspectedMiss = false
  let hasNeverTriggeredSchedule = false
  let hasUnknownGap = false
  let canQuickEnable = false

  // 获取最新仓库信息与工作流元数据
  const [liveRepo, actionsPerm, workflow] = await Promise.all([
    client.getRepository(accountCtx, owner, repo),
    client.getRepositoryActionsPermissions(accountCtx, owner, repo),
    client.getWorkflow(accountCtx, owner, repo, workflowId),
  ])

  const defaultBranch = liveRepo.defaultBranch

  // 01. 仓库级 Actions 状态
  if (liveRepo.archived) {
    hasConfirmedFailure = true
    checks.push({
      step: '01',
      title: '仓库级 Actions 状态',
      status: 'fail',
      summary: '仓库已处于归档（Archived）只读状态',
      evidence: `Repository archived=true，GitHub 不会为归档仓库触发任何定时工作流。`,
    })
    recommendations.push('如需恢复定时任务，请先在 GitHub 仓库设置中解除归档（Unarchive）')
  } else if (actionsPerm && !actionsPerm.enabled) {
    hasConfirmedFailure = true
    checks.push({
      step: '01',
      title: '仓库级 Actions 状态',
      status: 'fail',
      summary: '仓库级 GitHub Actions 已被禁用',
      evidence: 'GET /actions/permissions 返回 enabled=false。',
    })
    recommendations.push('前往仓库 Settings -> Actions -> General 启用 Actions 执行权限')
  } else if (liveRepo.isFork) {
    checks.push({
      step: '01',
      title: '仓库级 Actions 状态',
      status: 'warn',
      summary: '当前仓库为 Fork 仓库（默认禁用 schedule 触发器）',
      evidence: `fork=true${actionsPerm ? '，Actions 开关已开' : '（当前 Token 无管理权限读取 /actions/permissions，以步骤 02 Workflow 状态为准）'}。`,
    })
  } else {
    let permNote = '当前 Token 非管理员，跳过 /actions/permissions 读取，仓库非归档且非 Fork'
    if (actionsPerm) {
      permNote = `enabled=true, allowed_actions=${actionsPerm.allowedActions ?? 'all'}`
    }
    checks.push({
      step: '01',
      title: '仓库级 Actions 状态',
      status: 'pass',
      summary: '仓库状态正常',
      evidence: permNote,
    })
  }

  // 02. Workflow 启用及 60 天休眠 / Fork 禁用状态
  if (workflow.state === 'disabled_inactivity') {
    hasConfirmedFailure = true
    canQuickEnable = true
    checks.push({
      step: '02',
      title: '工作流启用与 60 天休眠状态',
      status: 'fail',
      summary: '因公开仓库连续 60 天无活动被 GitHub 自动停用',
      evidence: 'Workflow API 返回 state="disabled_inactivity"。',
    })
    recommendations.push('可直接点击下方“一键重新启用工作流”按钮恢复定时调度')
  } else if (workflow.state === 'disabled_fork') {
    hasConfirmedFailure = true
    canQuickEnable = true
    checks.push({
      step: '02',
      title: '工作流启用与 Fork 默认策略',
      status: 'fail',
      summary: 'Fork 仓库首次克隆后默认禁用了定时工作流',
      evidence: 'Workflow API 返回 state="disabled_fork"。',
    })
    recommendations.push('确认上游工作流内容安全后，点击“启用工作流”显式激活 Fork 仓库的定时任务')
  } else if (workflow.state === 'disabled_manually' || workflow.state !== 'active') {
    hasConfirmedFailure = true
    canQuickEnable = workflow.state === 'disabled_manually'
    checks.push({
      step: '02',
      title: '工作流启用状态',
      status: 'fail',
      summary: `工作流当前未激活（${workflow.state}）`,
      evidence: `Workflow API 返回 state="${workflow.state}"。`,
    })
    if (canQuickEnable) {
      recommendations.push('工作流已被手动禁用，需重新 Enable 后定时任务才会生效')
    }
  } else {
    checks.push({
      step: '02',
      title: '工作流启用与 60 天休眠状态',
      status: 'pass',
      summary: '工作流处于 Active 状态，未触发 60 天休眠停用',
      evidence: 'Workflow API 返回 state="active"。',
    })
  }

  // 03. 默认分支文件存在性及跨分支配置差异检查
  let defaultBranchYamlText: string | null = null
  try {
    defaultBranchYamlText = await client.getWorkflowYamlText(accountCtx, owner, repo, workflow.path, defaultBranch)
  } catch {
    defaultBranchYamlText = null
  }

  let crossBranchDiffWarning = ''
  if (compareRef && compareRef !== defaultBranch) {
    try {
      const branchYaml = await client.getWorkflowYamlText(accountCtx, owner, repo, workflow.path, compareRef)
      const branchParsed = parseWorkflowYaml(branchYaml)
      const defaultSchedulesJson = defaultBranchYamlText ? JSON.stringify(parseWorkflowYaml(defaultBranchYamlText).schedules) : 'null'
      const branchSchedulesJson = JSON.stringify(branchParsed.schedules)
      if (branchSchedulesJson !== defaultSchedulesJson) {
        crossBranchDiffWarning = `检测到分支 "${compareRef}" 上的 schedule 配置与默认分支 "${defaultBranch}" 不一致！GitHub 定时任务只认默认分支上的配置。`
      }
    } catch {
      crossBranchDiffWarning = ''
    }
  }

  if (defaultBranchYamlText === null) {
    hasConfirmedFailure = true
    let missingDetail = `默认分支 "${defaultBranch}" 下不存在 ${workflow.path}。即使特性分支手动触发正常，on.schedule 也绝不会触发。`
    if (crossBranchDiffWarning) {
      missingDetail = `${missingDetail} ${crossBranchDiffWarning}`
    }
    checks.push({
      step: '03',
      title: '默认分支 YAML 检查',
      status: 'fail',
      summary: `工作流文件尚未合入默认分支（${defaultBranch}）`,
      evidence: missingDetail,
    })
    recommendations.push(`将包含 ${workflow.path} 的分支合并到默认分支 "${defaultBranch}"`)
  } else if (crossBranchDiffWarning.length > 0) {
    checks.push({
      step: '03',
      title: '默认分支 YAML 检查',
      status: 'warn',
      summary: `默认分支存在文件，但与分支 "${compareRef ?? ''}" 的定时配置不一致`,
      evidence: crossBranchDiffWarning,
    })
    recommendations.push(`将分支 "${compareRef ?? ''}" 上的最新 schedule 修改合并回默认分支 "${defaultBranch}"`)
  } else {
    checks.push({
      step: '03',
      title: '默认分支 YAML 检查',
      status: 'pass',
      summary: `默认分支（${defaultBranch}）存在工作流文件`,
      evidence: `成功读取 ${defaultBranch}:${workflow.path}。`,
    })
  }

  // 04. YAML schedule / Cron / IANA timezone 解析与整点拥堵检查
  const cronPreviews: CronPreviewResult[] = []
  if (defaultBranchYamlText !== null) {
    const parsedYaml = parseWorkflowYaml(defaultBranchYamlText)
    if (parsedYaml.parseError) {
      hasConfirmedFailure = true
      checks.push({
        step: '04',
        title: 'YAML 与 Cron 配置检查',
        status: 'fail',
        summary: '默认分支 YAML 存在语法解析错误',
        evidence: parsedYaml.parseError,
      })
      recommendations.push(`修复 ${workflow.path} 中的 YAML 语法错误`)
    } else if (parsedYaml.schedules.length === 0) {
      hasConfirmedFailure = true
      checks.push({
        step: '04',
        title: 'YAML 与 Cron 配置检查',
        status: 'fail',
        summary: '默认分支 YAML 中未声明 on.schedule 触发器',
        evidence: `当前已解析触发器：[${parsedYaml.triggers.join(', ') || '无'}]，未包含有效 schedule.cron。`,
      })
      recommendations.push(`在默认分支 ${workflow.path} 的 on.schedule 下配置合法的 5 段 cron 表达式`)
    } else {
      let invalidCronError = ''
      let collisionNotice = ''
      for (const sched of parsedYaml.schedules) {
        const preview = evaluateCronSchedule(sched.cron, sched.timezone, now, 5)
        cronPreviews.push(preview)
        if (!preview.valid && !invalidCronError) {
          invalidCronError = `${sched.cron} (${sched.timezone}): ${preview.error ?? '语法非法'}`
        }
        if (preview.highCollisionWarning && !collisionNotice) {
          collisionNotice = preview.highCollisionWarning
        }
      }

      if (invalidCronError.length > 0) {
        hasConfirmedFailure = true
        checks.push({
          step: '04',
          title: 'YAML 与 Cron 配置检查',
          status: 'fail',
          summary: 'Cron 表达式或 IANA 时区配置不合法',
          evidence: invalidCronError,
        })
        recommendations.push('修正无效的 5 段 POSIX Cron 表达式或 IANA 时区名称（如 Asia/Shanghai）')
      } else if (collisionNotice.length > 0) {
        checks.push({
          step: '04',
          title: 'YAML 与 Cron 配置检查',
          status: 'warn',
          summary: `已配置 ${String(cronPreviews.length)} 条定时规则，但命中整点高峰或短周期限制`,
          evidence: collisionNotice,
        })
        recommendations.push('将整点分钟（0 或 30）调整为离散分钟数（例如 11、23、47），降低高峰期被 GitHub 队列丢弃的概率')
      } else {
        const summaryDesc = cronPreviews.map((c) => `${c.expression} [${c.timezone}]`).join('；')
        checks.push({
          step: '04',
          title: 'YAML 与 Cron 配置检查',
          status: 'pass',
          summary: `Cron 与时区语法有效（共 ${String(cronPreviews.length)} 条规则）`,
          evidence: summaryDesc,
        })
      }
    }
  } else {
    checks.push({
      step: '04',
      title: 'YAML 与 Cron 配置检查',
      status: 'unknown',
      summary: '因默认分支缺少 YAML 文件跳过解析',
      evidence: '请先确保默认分支存在工作流文件。',
    })
  }

  // 05. 历史 schedule 执行记录与漏跑窗口比对
  let scheduleRuns: WorkflowRunItem[] = []
  try {
    scheduleRuns = await client.listWorkflowRuns(accountCtx, owner, repo, {
      workflowId,
      event: 'schedule',
      perPage: 10,
      bypassCache: true,
    })
  } catch {
    hasUnknownGap = true
  }

  const lastScheduleRun: WorkflowRunItem | null = scheduleRuns[0] ?? null
  let latestExpectedMs: number | null = null
  for (const cp of cronPreviews) {
    if (cp.valid && cp.previousExpectedIso) {
      const ms = Date.parse(cp.previousExpectedIso)
      if (!Number.isNaN(ms) && (latestExpectedMs === null || ms > latestExpectedMs)) {
        latestExpectedMs = ms
      }
    }
  }

  // 还要读取工作流在默认分支上的最新变更时间：刚新增的 schedule 不应将变更前的历史算作漏跑
  const [workflowFileCommit, repoLatestCommit] = await Promise.all([
    client.getLatestCommitInfo(accountCtx, owner, repo, defaultBranch, workflow.path),
    client.getLatestCommitInfo(accountCtx, owner, repo, defaultBranch),
  ])

  const graceWindowMs = 25 * 60 * 1000
  if (cronPreviews.filter((c) => c.valid).length === 0) {
    checks.push({
      step: '05',
      title: '历史定时执行记录',
      status: 'unknown',
      summary: lastScheduleRun ? `最近一次定时运行于 ${lastScheduleRun.createdAt}` : '暂无有效定时规则可比对历史记录',
      evidence: `共检索到 ${String(scheduleRuns.length)} 条 event=schedule 记录。`,
    })
  } else if (latestExpectedMs === null) {
    if (!lastScheduleRun) {
      hasNeverTriggeredSchedule = true
      checks.push({
        step: '05',
        title: '历史定时执行记录',
        status: 'warn',
        summary: '尚未到达首个预计触发时间，且历史无任何 event=schedule 记录',
        evidence: `共检索到 0 条 event=schedule 记录（手动 workflow_dispatch 不计入）。下次预计触发：${cronPreviews[0]?.nextRunsIso[0] ?? '未知'}。`,
      })
    } else {
      checks.push({
        step: '05',
        title: '历史定时执行记录',
        status: 'pass',
        summary: '尚未到达首个预计触发时间窗口（此前有定时运行记录）',
        evidence: `上次定时运行 #${String(lastScheduleRun.runNumber)} 于 ${lastScheduleRun.createdAt}；下次预计触发：${cronPreviews[0]?.nextRunsIso[0] ?? '未知'}。`,
      })
    }
  } else {
    const workflowModifiedMs = workflowFileCommit?.committedAt ? Date.parse(workflowFileCommit.committedAt) : 0
    const lastRunMs = lastScheduleRun ? Date.parse(lastScheduleRun.createdAt) : 0

    if (!Number.isNaN(workflowModifiedMs) && workflowModifiedMs > latestExpectedMs) {
      if (!lastScheduleRun) {
        hasNeverTriggeredSchedule = true
        let neverSummary = '历史共 0 条 event=schedule 记录；工作流在最近周期点后刚更新，尚未证实定时生效'
        if (liveRepo.isFork) {
          neverSummary = '历史共 0 条 event=schedule 记录（Fork 仓库默认禁用定时）；文件刚更新，不能视为定时正常'
        }
        checks.push({
          step: '05',
          title: '历史定时执行记录',
          status: 'warn',
          summary: neverSummary,
          evidence: `文件最新提交时间 ${workflowFileCommit?.committedAt ?? ''} 晚于上个理论点 ${new Date(latestExpectedMs).toISOString()}，但迄今未检测到任何 event=schedule 自动运行记录（手动 workflow_dispatch 不代表定时有效）。`,
        })
      } else {
        checks.push({
          step: '05',
          title: '历史定时执行记录',
          status: 'pass',
          summary: '工作流文件在最近一次理论时间点之后刚更新，等待下个周期触发',
          evidence: `文件最新提交时间 ${workflowFileCommit?.committedAt ?? ''} 晚于上个周期点 ${new Date(latestExpectedMs).toISOString()}；此前最近定时运行为 #${String(lastScheduleRun.runNumber)}（${lastScheduleRun.createdAt}）。`,
        })
      }
    } else if (lastScheduleRun && !Number.isNaN(lastRunMs) && lastRunMs >= latestExpectedMs - 5 * 60 * 1000) {
      checks.push({
        step: '05',
        title: '历史定时执行记录',
        status: 'pass',
        summary: '最近一个周期已正常触发定时运行',
        evidence: `最近定时运行 #${String(lastScheduleRun.runNumber)} 创建于 ${lastScheduleRun.createdAt}（状态：${lastScheduleRun.conclusion ?? lastScheduleRun.status}）。`,
      })
    } else if (now.getTime() - latestExpectedMs <= graceWindowMs) {
      hasSuspectedMiss = true
      const delayMins = Math.max(1, Math.round((now.getTime() - latestExpectedMs) / 60000))
      checks.push({
        step: '05',
        title: '历史定时执行记录',
        status: 'warn',
        summary: `超过预计触发时间约 ${String(delayMins)} 分钟，暂未发现运行记录（可能处于平台队列延迟窗口内）`,
        evidence: `理论触发点 ${new Date(latestExpectedMs).toISOString()}，GitHub 定时队列在负载高时常见 5~25 分钟延迟。`,
      })
    } else {
      hasSuspectedMiss = true
      const overdueMinutes = Math.round((now.getTime() - latestExpectedMs) / 60000)
      const lastDesc = lastScheduleRun ? `上次定时运行在 ${lastScheduleRun.createdAt}` : '近期无任何 event=schedule 运行记录'
      checks.push({
        step: '05',
        title: '历史定时执行记录',
        status: 'fail',
        summary: `已超过理论触发点 ${String(overdueMinutes)} 分钟且未生成定时运行记录`,
        evidence: `理论触发点 ${new Date(latestExpectedMs).toISOString()}，${lastDesc}。`,
      })
    }
  }

  // 06. 调度关联提交账号与 60 天休眠临界风险核查
  if (repoLatestCommit && repoLatestCommit.committedAt) {
    const commitMs = Date.parse(repoLatestCommit.committedAt)
    const inactiveDays = Number.isNaN(commitMs) ? 0 : Math.floor((now.getTime() - commitMs) / (24 * 3600 * 1000))
    const actorLogin = (workflowFileCommit?.authorLogin ?? repoLatestCommit.authorLogin ?? '').toLowerCase()
    const committerName = (workflowFileCommit?.committerName ?? repoLatestCommit.committerName ?? '').toLowerCase()

    if (actorLogin === 'github-actions[bot]' || committerName.includes('github-actions')) {
      checks.push({
        step: '06',
        title: '调度关联账号与提交活跃度',
        status: 'warn',
        summary: '工作流最近一次提交由 github-actions[bot] 推送',
        evidence: `最后修改人 ${workflowFileCommit?.authorLogin ?? 'github-actions[bot]'}。使用默认 GITHUB_TOKEN 推送的工作流变更不会注册或触发新的 Actions 事件，需由真实用户或 PAT 提交。`,
      })
      recommendations.push('若工作流是由自动化脚本使用 GITHUB_TOKEN 自动提交生成的，请用个人账号重新推送一次提交以激活调度器注册')
    } else if (!liveRepo.isPrivate && inactiveDays >= 50) {
      checks.push({
        step: '06',
        title: '调度关联账号与提交活跃度',
        status: 'warn',
        summary: `公开仓库已连续 ${String(inactiveDays)} 天无新提交，接近 60 天自动休眠阈值`,
        evidence: `默认分支最近提交时间：${repoLatestCommit.committedAt}（提交人：${repoLatestCommit.authorLogin ?? '未知'}）。`,
      })
    } else {
      checks.push({
        step: '06',
        title: '调度关联账号与提交活跃度',
        status: 'pass',
        summary: `最近提交距今 ${String(inactiveDays)} 天，关联提交账号 ${workflowFileCommit?.authorLogin ?? repoLatestCommit.authorLogin ?? '正常'}`,
        evidence: `默认分支最后提交于 ${repoLatestCommit.committedAt}。若该提交者账号被封禁或移出仓库协作者，也会导致定时调度静默跳过。`,
      })
    }
  } else {
    hasUnknownGap = true
    checks.push({
      step: '06',
      title: '调度关联账号与提交活跃度',
      status: 'unknown',
      summary: '无法读取默认分支提交记录',
      evidence: '请确认当前 Token 具备 Contents: Read 权限。',
    })
  }

  // 07. GitHub Actions 平台服务状态
  const serviceStatus = await client.getGitHubActionsServiceStatus(accountCtx.proxyUrl)
  if (!serviceStatus) {
    checks.push({
      step: '07',
      title: 'GitHub 服务状态',
      status: 'unknown',
      summary: '未能连接 githubstatus.com 获取实时平台状态',
      evidence: '本地网络离线或宿主未放行 www.githubstatus.com，不影响仓库自身配置判断。',
    })
  } else if (serviceStatus.status !== 'operational') {
    checks.push({
      step: '07',
      title: 'GitHub 服务状态',
      status: 'warn',
      summary: `GitHub Actions 平台当前处于非完全正常状态（${serviceStatus.status}）`,
      evidence: `GitHub Status API 报告 Actions 组件状态为 ${serviceStatus.status}，高峰或故障期间平台会延迟甚至直接丢弃 schedule 事件。`,
    })
  } else {
    checks.push({
      step: '07',
      title: 'GitHub 服务状态',
      status: 'pass',
      summary: 'GitHub Actions 平台服务状态正常（operational）',
      evidence: 'www.githubstatus.com Actions 组件状态：operational。',
    })
  }

  if (liveRepo.isFork && !lastScheduleRun && cronPreviews.some((c) => c.valid)) {
    recommendations.push('方案一：前往该 Fork 仓库的 GitHub Actions 页面点击启用（信任并运行此 Fork 的工作流），之后 GitHub 才会注册其 schedule Cron。')
    recommendations.push('方案二：直接使用下方“本地定时触发器”，由本地宿主按 Cron 准点调用 workflow_dispatch API 触发，可彻底绕开 Fork 限制与 GitHub 整点拥堵丢任务问题。')
  }

  let verdict: ScheduleVerdict = 'healthy'
  let verdictTitle = '定时调度状态正常'
  let verdictSummary = '工作流处于激活状态，默认分支 Cron 配置合法，且按预期周期检测到定时执行记录。'

  if (hasConfirmedFailure) {
    verdict = 'confirmed_issue'
    verdictTitle = '已确认配置或启用状态异常'
    verdictSummary = '检测到明确的阻断原因（如工作流被休眠/禁用、未合入默认分支或 Cron 语法无效），请按下方建议修复。'
  } else if (hasSuspectedMiss) {
    verdict = 'suspected_missed'
    if (liveRepo.isFork && !lastScheduleRun) {
      verdictTitle = '疑似漏跑（Fork 仓库定时可能未生效）'
      verdictSummary = '工作流虽处于 active 且 Cron 语法有效，但历史共检测到 0 条 event=schedule 记录且已超过预期触发窗口。当前仓库为 Fork，GitHub 默认禁用 Fork 仓库的 schedule 触发器（手动 workflow_dispatch 正常不代表定时有效）。'
    } else {
      verdictTitle = '疑似漏跑或调度延迟'
      verdictSummary = '仓库与工作流配置均正常，但在预期触发窗口内未检测到 schedule 运行记录。需结合提交关联账号权限、Job 级 if 条件或 GitHub 整点拥堵丢弃机制进一步核查。'
    }
    if (recommendations.length === 0) {
      recommendations.push('可先执行一次手动触发（workflow_dispatch）或向默认分支推送一次空提交，强制刷新 GitHub 侧的 Cron 调度器注册表')
    }
  } else if (hasNeverTriggeredSchedule) {
    verdict = 'inconclusive'
    if (liveRepo.isFork) {
      verdictTitle = '未观测到定时触发（Fork 仓库高风险）'
      verdictSummary = '工作流虽处于 active 且 Cron 语法有效，但历史共检测到 0 条 event=schedule 记录（手动触发不计入）。虽然工作流文件在最近周期点后刚更新，但当前仓库为 Fork（默认禁用 schedule），不能判定为定时正常。'
    } else {
      verdictTitle = '尚未观测到定时触发（待下个周期验证）'
      verdictSummary = '工作流配置合法，但历史共检测到 0 条 event=schedule 记录。因文件在最近周期点之后刚更新，尚无法确认定时调度是否真正生效，请等待下个周期后复查。'
    }
  } else if (hasUnknownGap) {
    verdict = 'inconclusive'
    verdictTitle = '信息不足，无法完全确认'
    verdictSummary = '部分 GitHub 接口因权限或网络原因未能返回完整证据，请检查 Token 的 Actions 与 Contents 读取权限。'
  }

  return {
    repositoryFullName: liveRepo.fullName,
    defaultBranch,
    comparedRef: compareRef,
    workflowId: workflow.id,
    workflowName: workflow.name,
    workflowPath: workflow.path,
    workflowState: workflow.state,
    verdict,
    verdictTitle,
    verdictSummary,
    canQuickEnable,
    lastScheduleRun,
    cronPreviews,
    checks,
    recommendations,
    diagnosedAt: now.toISOString(),
  }
}
