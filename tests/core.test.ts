import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sodium from 'libsodium-wrappers'
import { describe, expect, it } from 'vitest'
import {
  EncryptedFileCredentialStore,
  GitHubActionsApiClient,
  GitHubActionsManagerService,
  GitHubRestTransport,
  analyzeRunFailureLogs,
  encryptGitHubSecret,
  evaluateCronSchedule,
  normalizeRunState,
  parseOwnerAndRepo,
  parseWorkflowYaml,
  redactSensitiveText,
  runScheduleDiagnostics,
  sliceJobLogsBySteps,
  updateWorkflowScheduleYaml,
  type RawHttpAdapter,
  type TransportFetchRequest,
  type TransportFetchResponse,
} from '@gat/core'

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): TransportFetchResponse {
  const str = body === undefined ? '' : JSON.stringify(body)
  const bytes = new TextEncoder().encode(str)
  return {
    status,
    headers,
    bodyBytes: bytes,
    text: () => str,
  }
}

describe('@gat/core unit and security tests', () => {
  it('parses YAML 1.2 without turning on: into boolean true, preserving input defaults and IANA timezone', () => {
    const yaml = `
name: Deploy Pipeline
on:
  workflow_dispatch:
    inputs:
      environment:
        description: 部署环境
        type: choice
        required: true
        options:
          - dev
          - prod
      clean_build:
        description: 清理缓存
        type: boolean
        default: false
      replicas:
        description: 副本数
        type: number
        default: 0
      tag_note:
        description: 空默认字符串
        type: string
        default: ""
  schedule:
    - cron: '30 6 * * *'
      timezone: 'Asia/Shanghai'
`
    const parsed = parseWorkflowYaml(yaml)
    expect(parsed.parseError).toBeUndefined()
    expect(parsed.name).toBe('Deploy Pipeline')
    expect(parsed.hasWorkflowDispatch).toBe(true)
    expect(parsed.triggers).toEqual(['workflow_dispatch', 'schedule'])
    expect(parsed.inputs).toHaveLength(4)
    expect(parsed.inputs[0]?.type).toBe('choice')
    expect(parsed.inputs[0]?.options).toEqual(['dev', 'prod'])
    expect(parsed.inputs[1]?.defaultValue).toBe(false)
    expect(parsed.inputs[2]?.defaultValue).toBe(0)
    expect(parsed.inputs[3]?.defaultValue).toBe('')
    expect(parsed.schedules).toEqual([{ cron: '30 6 * * *', timezone: 'Asia/Shanghai' }])
  })

  it('evaluates Cron expressions with IANA timezone conversion and warns on top-of-hour hotspot', () => {
    const ref = new Date('2026-12-10T00:00:00Z')
    // Asia/Shanghai 06:30 对应 UTC 当日/次日 22:30
    const shanghai = evaluateCronSchedule('30 6 * * *', 'Asia/Shanghai', ref, 2)
    expect(shanghai.valid).toBe(true)
    expect(shanghai.nextRunsIso[0]).toBe('2026-12-10T22:30:00.000Z')
    expect(shanghai.previousExpectedIso).toBe('2026-12-09T22:30:00.000Z')

    const hotspot = evaluateCronSchedule('0 * * * *', 'UTC', ref, 2)
    expect(hotspot.valid).toBe(true)
    expect(hotspot.highCollisionWarning).toContain('整点')

    const invalidTz = evaluateCronSchedule('15 3 * * *', 'Invalid/Zone_Name', ref, 1)
    expect(invalidTz.valid).toBe(false)
  })

  it('encrypts GitHub Secrets via LibSodium Sealed Box and redacts tokens/SAS signatures', async () => {
    await sodium.ready
    const keypair = sodium.crypto_box_keypair()
    const pubBase64 = sodium.to_base64(keypair.publicKey, sodium.base64_variants.ORIGINAL)
    const secretPlain = 'super-secret-prod-deploy-key-2026'

    const encryptedBase64 = await encryptGitHubSecret(pubBase64, secretPlain)
    const cipherBytes = sodium.from_base64(encryptedBase64, sodium.base64_variants.ORIGINAL)
    const opened = sodium.crypto_box_seal_open(cipherBytes, keypair.publicKey, keypair.privateKey)
    expect(sodium.to_string(opened)).toBe(secretPlain)

    const dirtyLog = 'Auth Bearer ghp_1234567890abcdefghijklmnopqrstuv and https://blob.core.windows.net/log.txt?sv=2024&sig=SecretSasSig123&se=2026'
    const clean = redactSensitiveText(dirtyLog)
    expect(clean).not.toContain('ghp_1234567890')
    expect(clean).not.toContain('SecretSasSig123')
    expect(clean).toContain('[REDACTED]')
  })

  it('strips Authorization on 302 second hop, respects ETag 304, and uses 2026-03-10 direct dispatch run ID', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'gat-test-'))
    try {
      const credStore = new EncryptedFileCredentialStore(tempDir)
      await credStore.set('cred-1', 'github_pat_TestTokenValue123456789012345678')

      const capturedRequests: TransportFetchRequest[] = []
      let workflowsCallCount = 0

      const mockHttp: RawHttpAdapter = {
        async fetch(req) {
          capturedRequests.push(req)
          if (req.url.endsWith('/actions/workflows?per_page=100')) {
            workflowsCallCount += 1
            if (req.headers['If-None-Match'] === 'W/"etag-v1"') {
              return jsonResponse(304, undefined, { etag: 'W/"etag-v1"' })
            }
            return jsonResponse(200, { workflows: [{ id: 11, name: 'CI', path: '.github/workflows/ci.yml', state: 'active' }] }, {
              etag: 'W/"etag-v1"',
              'x-ratelimit-limit': '5000',
              'x-ratelimit-remaining': '4998',
              'x-ratelimit-reset': '1800000000',
            })
          }
          if (req.url.endsWith('/actions/workflows/11/dispatches')) {
            const bodyObj = JSON.parse(req.body ?? '{}') as Record<string, unknown>
            expect('return_run_details' in bodyObj).toBe(false)
            expect(req.headers['X-GitHub-Api-Version']).toBe('2026-03-10')
            return jsonResponse(200, {
              workflow_run_id: 987654,
              run_url: 'https://api.github.com/repos/octo/demo/actions/runs/987654',
              html_url: 'https://github.com/octo/demo/actions/runs/987654',
            })
          }
          if (req.url.endsWith('/actions/jobs/555/logs')) {
            expect(req.redirect).toBe('manual')
            expect(req.headers['Authorization']).toContain('Bearer github_pat_')
            return jsonResponse(302, undefined, {
              location: 'https://productionresultssa1.blob.core.windows.net/results/job-555.txt?sig=TopSecretSas',
            })
          }
          if (req.url.startsWith('https://productionresultssa1.blob.core.windows.net/')) {
            // 断言第二跳绝未携带 Authorization 头
            expect(req.headers['Authorization']).toBeUndefined()
            const text = '2026-12-10T01:00:01.000Z ##[group]Run tests\n2026-12-10T01:00:03.000Z AssertionError: expected 30 minutes\n'
            return {
              status: 200,
              headers: {},
              bodyBytes: new TextEncoder().encode(text),
              text: () => text,
            }
          }
          return jsonResponse(404, { message: 'Not Found' })
        },
      }

      const transport = new GitHubRestTransport(mockHttp, credStore)
      const client = new GitHubActionsApiClient(transport)
      const ctx = {
        account: {
          id: 'acc-1',
          login: 'octo',
          apiBaseUrl: 'https://api.github.com',
          credentialRef: 'cred-1',
          createdAt: '2026-12-10T00:00:00Z',
          updatedAt: '2026-12-10T00:00:00Z',
        },
        timeoutMs: 10000,
      }

      const firstWfs = await client.listWorkflows(ctx, 'octo', 'demo')
      const secondWfs = await client.listWorkflows(ctx, 'octo', 'demo')
      expect(firstWfs).toHaveLength(1)
      expect(secondWfs).toHaveLength(1)
      expect(workflowsCallCount).toBe(2)

      const dispatchRes = await client.dispatchWorkflow(ctx, 'octo', 'demo', 11, 'main', { env: 'prod' })
      expect(dispatchRes.status).toBe('dispatched_with_id')
      expect(dispatchRes.workflowRunId).toBe(987654)

      const logRes = await client.downloadJobLogText(ctx, 'octo', 'demo', 555)
      expect(logRes.archived).toBe(true)
      expect(logRes.text).toContain('AssertionError')
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('slices single-job log text by step timestamps and extracts failure hints accurately', () => {
    const steps = [
      {
        number: 1,
        name: 'Checkout',
        status: 'completed',
        conclusion: 'success',
        normalizedState: normalizeRunState('completed', 'success'),
        startedAt: '2026-12-10T01:00:00Z',
        completedAt: '2026-12-10T01:00:02Z',
      },
      {
        number: 2,
        name: 'Run unit tests',
        status: 'completed',
        conclusion: 'failure',
        normalizedState: normalizeRunState('completed', 'failure'),
        startedAt: '2026-12-10T01:00:03Z',
        completedAt: '2026-12-10T01:00:06Z',
      },
    ]

    const rawLog = [
      '2026-12-10T01:00:00.100Z Cloning repository...',
      '2026-12-10T01:00:01.800Z Checked out main.',
      '2026-12-10T01:00:03.200Z Running vitest...',
      '2026-12-10T01:00:05.100Z AssertionError: expected 200 to equal 204',
      '2026-12-10T01:00:05.900Z Process completed with exit code 1.',
    ].join('\n')

    const slices = sliceJobLogsBySteps(rawLog, steps)
    expect(slices).toHaveLength(2)
    expect(slices[0]?.content).toContain('Cloning repository')
    expect(slices[0]?.content).not.toContain('AssertionError')
    expect(slices[1]?.content).toContain('AssertionError')

    const analysis = analyzeRunFailureLogs(
      {
        id: 18,
        runNumber: 18,
        runAttempt: 1,
        workflowId: 2,
        name: 'Notification regression',
        displayTitle: 'Notification regression',
        event: 'push',
        status: 'completed',
        conclusion: 'failure',
        normalizedState: 'failure',
        headBranch: 'fix/cookie-session',
        headSha: 'abcdef123456',
        actorLogin: 'octo',
        htmlUrl: 'https://github.com/octo/wxread/actions/runs/18',
        createdAt: '2026-12-10T01:00:00Z',
        updatedAt: '2026-12-10T01:00:06Z',
      },
      [
        {
          id: 99,
          runId: 18,
          runAttempt: 1,
          name: 'regression',
          status: 'completed',
          conclusion: 'failure',
          normalizedState: 'failure',
          htmlUrl: '',
          steps,
        },
      ],
      { 99: rawLog },
    )
    expect(analysis.findings).toHaveLength(1)
    expect(analysis.findings[0]?.stepName).toBe('Run unit tests')
    expect(analysis.rootCauseHints.some((h) => h.includes('测试断言失败'))).toBe(true)
  })

  it('diagnoses 60-day inactivity and suspected missed schedule runs in 7-step Schedule Doctor', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'gat-sched-'))
    try {
      const credStore = new EncryptedFileCredentialStore(tempDir)
      await credStore.set('cred-s', 'ghp_1234567890abcdefghijklmnopqrstuv')

      let workflowState = 'disabled_inactivity'
      const mockHttp: RawHttpAdapter = {
        async fetch(req) {
          if (req.url.endsWith('/repos/SculptureTime/wxread')) {
            return jsonResponse(200, {
              id: 77,
              name: 'wxread',
              full_name: 'SculptureTime/wxread',
              default_branch: 'main',
              private: false,
              fork: false,
              archived: false,
              html_url: 'https://github.com/SculptureTime/wxread',
              owner: { login: 'SculptureTime' },
            })
          }
          if (req.url.endsWith('/actions/permissions')) {
            return jsonResponse(200, { enabled: true, allowed_actions: 'all' })
          }
          if (req.url.endsWith('/actions/workflows/301')) {
            return jsonResponse(200, {
              id: 301,
              name: 'Daily Read',
              path: '.github/workflows/daily.yml',
              state: workflowState,
              html_url: 'https://github.com/SculptureTime/wxread/actions/workflows/daily.yml',
            })
          }
          if (req.url.includes('/contents/.github/workflows/daily.yml')) {
            const yaml = "name: Daily Read\non:\n  schedule:\n    - cron: '7 6 * * *'\n      timezone: 'Asia/Shanghai'\n"
            return jsonResponse(200, { content: Buffer.from(yaml, 'utf8').toString('base64') })
          }
          if (req.url.includes('/actions/workflows/301/runs')) {
            return jsonResponse(200, { workflow_runs: [] })
          }
          if (req.url.includes('/commits')) {
            return jsonResponse(200, [
              {
                sha: '111222',
                author: { login: 'SculptureTime' },
                commit: { committer: { name: 'SculptureTime', date: '2026-11-20T08:00:00Z' } },
              },
            ])
          }
          if (req.url.includes('githubstatus.com')) {
            return jsonResponse(200, { components: [{ name: 'Actions', status: 'operational' }] })
          }
          return jsonResponse(404, {})
        },
      }

      const transport = new GitHubRestTransport(mockHttp, credStore)
      const client = new GitHubActionsApiClient(transport)
      const accountCtx = {
        account: {
          id: 'acc-s',
          login: 'SculptureTime',
          apiBaseUrl: 'https://api.github.com',
          credentialRef: 'cred-s',
          createdAt: '',
          updatedAt: '',
        },
        timeoutMs: 8000,
      }
      const repoConfig = {
        id: 'acc-s:77',
        accountId: 'acc-s',
        repositoryId: 77,
        owner: 'SculptureTime',
        name: 'wxread',
        fullName: 'SculptureTime/wxread',
        defaultBranch: 'main',
        isPrivate: false,
        isFork: false,
        archived: false,
        htmlUrl: '',
        favorite: true,
        monitoringEnabled: true,
      }

      const report1 = await runScheduleDiagnostics({
        client,
        accountCtx,
        repoConfig,
        workflowId: 301,
        now: new Date('2026-12-10T12:00:00Z'),
      })
      expect(report1.verdict).toBe('confirmed_issue')
      expect(report1.canQuickEnable).toBe(true)
      expect(report1.checks).toHaveLength(7)

      // 切换为 Active 但无历史运行记录，应判定为疑似漏跑（suspected_missed）
      workflowState = 'active'
      const report2 = await runScheduleDiagnostics({
        client,
        accountCtx,
        repoConfig,
        workflowId: 301,
        now: new Date('2026-12-10T12:00:00Z'),
      })
      expect(report2.verdict).toBe('suspected_missed')
      expect(report2.canQuickEnable).toBe(false)

      // Fork 仓库 + 0 条 schedule 记录，即使文件在最近理论触发点之后刚更新，也绝不能误判为 healthy
      const forkHttp: RawHttpAdapter = {
        async fetch(req) {
          if (req.url.endsWith('/repos/SculptureTime/wxread')) {
            return jsonResponse(200, {
              id: 77,
              name: 'wxread',
              full_name: 'SculptureTime/wxread',
              default_branch: 'main',
              private: false,
              fork: true,
              archived: false,
              html_url: 'https://github.com/SculptureTime/wxread',
              owner: { login: 'SculptureTime' },
            })
          }
          if (req.url.includes('/commits')) {
            return jsonResponse(200, [
              {
                sha: '333444',
                author: { login: 'SculptureTime' },
                commit: { committer: { name: 'SculptureTime', date: '2026-12-10T01:30:00Z' } },
              },
            ])
          }
          return mockHttp.fetch(req)
        },
      }
      const forkClient = new GitHubActionsApiClient(new GitHubRestTransport(forkHttp, credStore))
      const forkReport = await runScheduleDiagnostics({
        client: forkClient,
        accountCtx,
        repoConfig: { ...repoConfig, isFork: true },
        workflowId: 301,
        now: new Date('2026-12-10T09:00:00Z'),
      })
      expect(forkReport.verdict).toBe('inconclusive')
      expect(forkReport.checks.find((c) => c.step === '05')?.status).toBe('warn')
      expect(forkReport.verdictTitle).toContain('Fork')
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('parses owner/repo and full GitHub URLs and isolates tokens from settings.json', async () => {
    expect(parseOwnerAndRepo('SculptureTime/wxread')).toEqual({ owner: 'SculptureTime', repo: 'wxread' })
    expect(parseOwnerAndRepo('https://github.com/deepseek-ai/deepseek-harness.git')).toEqual({
      owner: 'deepseek-ai',
      repo: 'deepseek-harness',
    })

    const tempDir = await mkdtemp(join(tmpdir(), 'gat-svc-'))
    try {
      const service = new GitHubActionsManagerService({
        dataDir: tempDir,
        credentialStore: new EncryptedFileCredentialStore(tempDir),
        httpAdapter: {
          async fetch() {
            return jsonResponse(200, { login: 'demo-user', name: 'Demo' })
          },
        },
      })
      const added = await service.addAccount({ token: 'ghp_SuperSecretTokenShouldNotBeInSettingsJson999' })
      expect(added.account.login).toBe('demo-user')
      const serializedSettings = JSON.stringify(added.settings)
      expect(serializedSettings).not.toContain('ghp_SuperSecretTokenShouldNotBeInSettingsJson999')
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('updates on.schedule Cron and timezone in-place while preserving YAML comments and rejecting invalid expressions', () => {
    const original = [
      '# keep header comment',
      'name: wxread',
      'on:',
      '  workflow_dispatch:',
      '  schedule:',
      '    - cron: "7 22 * * *"',
      'jobs:',
      '  run:',
      '    runs-on: ubuntu-latest',
    ].join('\n')

    const updated = updateWorkflowScheduleYaml(original, [
      { cron: '30 6 * * *', timezone: 'Asia/Shanghai' },
      { cron: '15 14 * * 1-5', timezone: 'UTC' },
    ])
    expect(updated).toContain('# keep header comment')
    const parsed = parseWorkflowYaml(updated)
    expect(parsed.schedules).toHaveLength(2)
    expect(parsed.schedules[0]).toEqual({ cron: '30 6 * * *', timezone: 'Asia/Shanghai' })
    expect(parsed.schedules[1]).toEqual({ cron: '15 14 * * 1-5', timezone: 'UTC' })

    expect(() => updateWorkflowScheduleYaml(original, [{ cron: '99 25 * * *', timezone: 'UTC' }])).toThrow()
  })

  it('triggers workflow_dispatch via local scheduler on matching minute and deduplicates within the same minute', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'gat-lsched-'))
    let dispatchCount = 0
    try {
      const service = new GitHubActionsManagerService({
        dataDir: tempDir,
        credentialStore: new EncryptedFileCredentialStore(tempDir),
        httpAdapter: {
          async fetch(req) {
            if (req.url.endsWith('/user')) {
              return jsonResponse(200, { login: 'octo' })
            }
            if (req.url.endsWith('/repos/octo/wxread')) {
              return jsonResponse(200, {
                id: 77,
                name: 'wxread',
                full_name: 'octo/wxread',
                default_branch: 'main',
                private: false,
                fork: true,
                archived: false,
                html_url: 'https://github.com/octo/wxread',
                owner: { login: 'octo' },
              })
            }
            if (req.url.endsWith('/actions/workflows/301')) {
              return jsonResponse(200, {
                id: 301,
                node_id: 'W_301',
                name: 'wxread',
                path: '.github/workflows/deploy.yml',
                state: 'active',
                html_url: 'https://github.com/octo/wxread/actions',
                created_at: '',
                updated_at: '',
              })
            }
            if (req.url.includes('/contents/.github/workflows/deploy.yml')) {
              const yaml = Buffer.from('name: wxread\non:\n  workflow_dispatch:\n').toString('base64')
              return jsonResponse(200, { content: yaml, sha: 'sha-01', encoding: 'base64' })
            }
            if (req.url.endsWith('/actions/workflows/301/dispatches')) {
              dispatchCount += 1
              return jsonResponse(200, {
                workflow_run_id: 99001,
                run_url: 'https://api.github.com/repos/octo/wxread/actions/runs/99001',
                html_url: 'https://github.com/octo/wxread/actions/runs/99001',
              })
            }
            return jsonResponse(404, {})
          },
        },
      })

      const acc = await service.addAccount({ token: 'ghp_TestLocalSchedulerToken1234567890' })
      const repoRes = await service.addWatchedRepository({ accountId: acc.account.id, fullNameOrUrl: 'octo/wxread' })
      await service.saveLocalSchedule({
        name: 'wxread 每日定时',
        repoConfigId: repoRes.repo.id,
        workflowId: 301,
        ref: 'main',
        cron: '7 6 * * *',
        timezone: 'Asia/Shanghai',
        enabled: true,
      })

      // 非命中分钟（北京时间 06:06 = UTC 22:06）不应触发
      const miss = await service.runLocalSchedulerTick(new Date('2026-12-09T22:06:15Z'))
      expect(miss).toBe(0)
      expect(dispatchCount).toBe(0)

      // 命中分钟（北京时间 06:07 = UTC 22:07）触发一次
      const hit = await service.runLocalSchedulerTick(new Date('2026-12-09T22:07:10Z'))
      expect(hit).toBe(1)
      expect(dispatchCount).toBe(1)

      // 同一分钟再次扫描应自动去重，不重复触发
      const dedup = await service.runLocalSchedulerTick(new Date('2026-12-09T22:07:45Z'))
      expect(dedup).toBe(0)
      expect(dispatchCount).toBe(1)

      const boot = await service.getBootstrap()
      expect(boot.settings.localSchedules[0]?.lastRunId).toBe(99001)
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('prevents concurrent addAccount from overwriting preferences, rejects HTTP PAT, rejects invalid cron step, and handles local schedule edge cases', async () => {
    // 1. Cron 步长中的非法尾随字符不可静默忽略
    expect(evaluateCronSchedule('*/5abc * * * *', 'UTC').valid).toBe(false)
    expect(evaluateCronSchedule('*/2.5 * * * *', 'UTC').valid).toBe(false)

    const tempDir = await mkdtemp(join(tmpdir(), 'gat-review-fixes-'))
    try {
      let releaseVerifyUser: (() => void) | null = null
      let verifyStarted: (() => void) | null = null
      const verifyStartedPromise = new Promise<void>((resolve) => {
        verifyStarted = resolve
      })
      let httpSent = false
      let mode: 'normal' | 'no_dispatch' | 'missing_input' | 'choice_input' | 'timeout_dispatch' | 'slow_yaml' = 'normal'
      let releaseYaml: (() => void) | null = null
      let yamlStarted: (() => void) | null = null
      const yamlStartedPromise = new Promise<void>((resolve) => {
        yamlStarted = resolve
      })

      const service = new GitHubActionsManagerService({
        dataDir: tempDir,
        credentialStore: new EncryptedFileCredentialStore(tempDir),
        httpAdapter: {
          async fetch(req) {
            if (req.url.startsWith('http://')) {
              httpSent = true
            }
            if (req.url.endsWith('/user')) {
              if (verifyStarted) {
                verifyStarted()
              }
              await new Promise<void>((resolve) => {
                releaseVerifyUser = resolve
              })
              return jsonResponse(200, { login: 'race-user', name: null })
            }
            if (req.url.endsWith('/repos/race-user/demo')) {
              return jsonResponse(200, {
                id: 88,
                name: 'demo',
                full_name: 'race-user/demo',
                default_branch: 'main',
                private: false,
                fork: false,
                archived: false,
                html_url: 'https://github.com/race-user/demo',
                owner: { login: 'race-user' },
              })
            }
            if (req.url.endsWith('/actions/workflows/401')) {
              return jsonResponse(200, {
                id: 401,
                node_id: 'W_401',
                name: 'ci',
                path: '.github/workflows/ci.yml',
                state: 'active',
                html_url: 'https://github.com/race-user/demo/actions',
                created_at: '',
                updated_at: '',
              })
            }
            if (req.url.includes('/contents/.github/workflows/ci.yml')) {
              let yamlBody = 'name: ci\non:\n  workflow_dispatch:\n'
              if (mode === 'no_dispatch') {
                yamlBody = 'name: ci\non:\n  push:\n'
              } else if (mode === 'missing_input') {
                yamlBody = 'name: ci\non:\n  workflow_dispatch:\n    inputs:\n      env:\n        required: true\n        type: string\n'
              } else if (mode === 'choice_input') {
                yamlBody = 'name: ci\non:\n  workflow_dispatch:\n    inputs:\n      env:\n        required: true\n        type: choice\n        options:\n          - dev\n          - prod\n'
              } else if (mode === 'slow_yaml') {
                if (yamlStarted) {
                  yamlStarted()
                }
                await new Promise<void>((resolve) => {
                  releaseYaml = resolve
                })
              }
              return jsonResponse(200, { content: Buffer.from(yamlBody).toString('base64'), sha: 'sha-1', encoding: 'base64' })
            }
            if (req.url.endsWith('/actions/workflows/401/dispatches')) {
              if (mode === 'timeout_dispatch') {
                throw new Error('AbortError: network timeout')
              }
              return jsonResponse(200, { workflow_run_id: 5001, run_url: '', html_url: '' })
            }
            return jsonResponse(404, {})
          },
        },
      })

      // 2. 禁止明文 HTTP API 地址发送 PAT
      await expect(
        service.addAccount({ token: 'ghp_ShouldNeverBeSentOverPlainHttp1234', apiBaseUrl: 'http://api.github.com' }),
      ).rejects.toThrow('HTTPS')
      expect(httpSent).toBe(false)

      // 3. 并发添加账号期间修改配置，验证完成后不可覆盖新配置
      const addPromise = service.addAccount({ token: 'ghp_ValidRaceTestToken1234567890abcd' })
      await verifyStartedPromise
      await service.updatePreferences({ proxyUrl: 'http://127.0.0.1:7890', theme: 'dark' })
      if (releaseVerifyUser) {
        ;(releaseVerifyUser as () => void)()
      }
      const added = await addPromise
      expect(added.settings.proxyUrl).toBe('http://127.0.0.1:7890')
      expect(added.settings.theme).toBe('dark')
      expect(added.settings.accounts).toHaveLength(1)

      const repoRes = await service.addWatchedRepository({ accountId: added.account.id, fullNameOrUrl: 'race-user/demo' })

      // 4. 本地定时任务拒绝无 workflow_dispatch 或缺必填参数的配置
      mode = 'no_dispatch'
      await expect(
        service.saveLocalSchedule({
          name: 'bad-no-dispatch',
          repoConfigId: repoRes.repo.id,
          workflowId: 401,
          ref: 'main',
          cron: '7 6 * * *',
          timezone: 'Asia/Shanghai',
        }),
      ).rejects.toThrow('workflow_dispatch')

      mode = 'missing_input'
      await expect(
        service.saveLocalSchedule({
          name: 'bad-missing-input',
          repoConfigId: repoRes.repo.id,
          workflowId: 401,
          ref: 'main',
          cron: '7 6 * * *',
          timezone: 'Asia/Shanghai',
        }),
      ).rejects.toThrow('env')

      // 4b. 本地定时任务拒绝无效的 choice 选项值与未声明参数
      mode = 'choice_input'
      await expect(
        service.saveLocalSchedule({
          name: 'bad-choice-val',
          repoConfigId: repoRes.repo.id,
          workflowId: 401,
          ref: 'main',
          inputs: { env: 'staging' },
          cron: '7 6 * * *',
          timezone: 'Asia/Shanghai',
        }),
      ).rejects.toThrow('选项列表')
      await expect(
        service.saveLocalSchedule({
          name: 'bad-extra-key',
          repoConfigId: repoRes.repo.id,
          workflowId: 401,
          ref: 'main',
          inputs: { env: 'prod', extra: '1' },
          cron: '7 6 * * *',
          timezone: 'Asia/Shanghai',
        }),
      ).rejects.toThrow('未声明参数')

      // 5. 本地定时触发发生网络超时（status='unknown_timeout'）不应计为已成功触发，且需保留 lastError
      mode = 'normal'
      await service.saveLocalSchedule({
        name: 'timeout-check',
        repoConfigId: repoRes.repo.id,
        workflowId: 401,
        ref: 'main',
        cron: '7 6 * * *',
        timezone: 'Asia/Shanghai',
      })
      mode = 'timeout_dispatch'
      const triggered = await service.runLocalSchedulerTick(new Date('2026-12-09T22:07:10Z'))
      expect(triggered).toBe(0)
      const bootAfter = await service.getBootstrap()
      expect(bootAfter.settings.localSchedules[0]?.lastError).toBeTruthy()
      expect(bootAfter.settings.localSchedules[0]?.lastRunId).toBeUndefined()

      // 6. 账号在保存本地定时任务的网络校验期间被移除时，不可写入孤立的定时任务
      mode = 'slow_yaml'
      const orphanSavePromise = service.saveLocalSchedule({
        name: 'orphan-schedule',
        repoConfigId: repoRes.repo.id,
        workflowId: 401,
        ref: 'main',
        cron: '7 6 * * *',
        timezone: 'Asia/Shanghai',
      })
      await yamlStartedPromise
      await service.removeAccount({ accountId: added.account.id })
      if (releaseYaml) {
        ;(releaseYaml as () => void)()
      }
      await expect(orphanSavePromise).rejects.toThrow('已被移除')
      const bootFinal = await service.getBootstrap()
      expect(bootFinal.settings.localSchedules).toHaveLength(0)
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })
})
