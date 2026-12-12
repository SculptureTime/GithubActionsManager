# GitHub Actions Manager

面向 **DeepSeek Harness (DSH)** 与 **OpenHanako (HanaAgent)** 双平台的通用 GitHub Actions 本地管理中心插件。

无需额外部署独立后端、Docker 或数据库，一套 TypeScript 核心（`@gat/core`）与公共 React 18 管理界面（`@gat/ui`）同时构建并产出两个平台的独立安装包，支持完整图形界面管理与 AI Agent 工具联动。

## 支持版本信息

| 运行环境 / 宿主 | 支持版本范围 | 已验证版本 | 规范说明 |
| :--- | :--- | :--- | :--- |
| **DeepSeek Harness (DSH)** | `>=0.2.0-rc.1 <0.3.0` | `0.2.2-rc.5` | Cordis Host + Web Client Lazy-CJS 模块 + `webServer` RPC 通道 |
| **OpenHanako (HanaAgent)** | `>=1.6.19-beta` | `1.6.19-beta` / `1.6.60-beta` | v2 App 规范（`manifestVersion: 2`、双卡片 + 受控网络白名单、内嵌官方 Apache-2.0 `@hana/app-sdk@1.6.60-beta`） |
| **Node.js** | `>=22.0.0` | `24.11.1` | 宿主与本地构建运行环境 |
| **GitHub REST API** | `2026-03-10` | `2026-03-10` | `workflow_dispatch` 直返 `workflow_run_id`、`schedule.timezone`（IANA 时区） |

## 核心功能

### 1. 跨仓库执行总览与多账号管理
- 支持绑定多个 GitHub 账号（严格要求 HTTPS API 地址，Token 独立写入宿主安全凭证存储，绝不落盘到 `settings.json`）。
- 支持仓库自动发现、手动输入 `owner/repo` 或仓库链接、收藏置顶与按仓库开启/暂停轮询监控。
- 总览看板汇总关注仓库的运行中/今日成功/今日失败指标、异常提醒（构建失败、60 天休眠停用）及分页展示最近运行记录。

### 2. 工作流管理与动态参数表单
- 工作流列表支持置顶、分页浏览、启停切换、只读查看 YAML 源码。
- 使用 YAML 1.2 解析目标分支 `.github/workflows/*.yml`，自动识别 `workflow_dispatch.inputs`（`string` / `boolean` / `number` / `choice` / `environment`）并生成动态运行表单，支持保存非敏感常用运行模板。
- 支持手动触发（直接追踪返回的新 `workflow_run_id`）、取消运行、全量重跑与仅重跑失败任务。

### 3. 运行记录、步骤树与脱敏日志
- 展示单次运行的完整 Job 与 Step 执行进度树及耗时，运行中按配置频率自动轮询。
- 自动下载并脱敏 Job 归档日志（两步手动 302 重定向下载，跨域跳转自动剥离 `Authorization` 头），支持按单步切片查看、关键字过滤、仅看错误行、时间戳开关、复制与下载。
- 内置失败日志根因定位，一键生成脱敏后的 AI 诊断上下文。

### 4. 定时任务诊断、Cron 修改与本地定时触发器
- **7 步调度证据链诊断**：依次核查仓库 Actions 状态、60 天不活跃休眠 / Fork 默认策略、默认分支 YAML 存在性与跨分支差异、Cron 与 IANA 时区合法性（含整点拥堵预警）、`event=schedule` 历史漏跑窗口、提交账号与活跃度、GitHub Actions 平台状态。
- **Fork 仓库专项支持**：当 Fork 仓库未观测到真实 `event=schedule` 记录时准确给出高风险提示，并提供直达 GitHub Actions 页面开启 Fork 信任的快捷入口。
- **在线修改 Cron**：通过 YAML 1.2 AST 原地更新默认分支的 `on.schedule`（保留原注释与格式），先预览变更并确认 Commit Message 后提交。
- **本地定时触发器（`workflow_dispatch`）**：由本地宿主后台按 5 段 Cron + IANA 时区准点调用 `workflow_dispatch` API 触发，绕开 Fork 限制与 GitHub 整点拥堵（需宿主保持运行）。

### 5. 仓库级 Variables 与 Secrets 管理
- **Variables**：支持单条增删改、搜索以及批量导入（先展示新增/修改 Diff 预览，非事务逐项报告成功与失败）。
- **Secrets**：宿主侧获取仓库公钥并通过 LibSodium Sealed Box（`crypto_box_seal`）加密后上传，单向写入、绝不保存或回显明文。

### 6. AI Tools 与安全审批闭环
- 双宿主统一暴露 12 个 `github_*` 逻辑工具（查询仓库/工作流/运行/日志/定时诊断，以及触发/重跑/取消/启停工作流）。
- 所有写操作工具强制经宿主原生审批门禁（DSH `tools/pre-execute` / Hanako `sessionPermission`）由用户确认后方可执行；不向 AI 暴露任何 Secret 明文写入工具。

### 7. 界面与运行体验
- 支持简体中文 / English、浅色 / 深色主题（自动跟随宿主或系统）、浮动自动消失 Toast 提示、HTTPS 代理（DSH Node 环境）、ETag 条件缓存与分级轮询、最近 200 条外部操作与 AI 审计记录分页查看。

## GitHub Token (PAT) 权限建议

推荐使用按仓库最小授权的 **Fine-grained Personal Access Token**：

| 权限项（Repository permissions） | 建议级别 | 说明 |
| :--- | :--- | :--- |
| **Metadata** | Read-only | 仓库列表与基础信息（勾选其他仓库权限后自动带出） |
| **Contents** | Read-only（如需在线改 Cron 则选 Read and write） | 读取分支/Tag、解析工作流 YAML 生成动态表单、定时诊断 |
| **Actions** | Read and write | 查看工作流/运行/日志，以及触发、重跑、取消、启停工作流 |
| **Variables** | Read and write | 仓库级 Variables 增删改查 |
| **Secrets** | Read and write | 获取公钥与新增/覆盖/删除仓库级 Secrets |
| **Workflows** | 仅在线修改 Cron 时需要 Read and write | 向默认分支提交 `.github/workflows/*.yml` 变更 |
| **Administration** | Read-only（可选） | 定时诊断第 1 步读取仓库级 Actions 总开关状态 |

## 目录结构

```text
github-actions-manager/
├── packages/
│   ├── core/       # 零宿主耦合核心层（2026-03-10 REST API、ETag、302 安全下载、Sealed Box、步骤日志切片、7 步定时诊断、本地调度器、12 个逻辑工具）
│   ├── ui/         # 公共 React 18 三视图管理界面（总览、仓库详情、设置与审计）
│   ├── dsh/        # DeepSeek Harness 组合包（Cordis Host + Web Client Lazy-CJS 模块 + webServer RPC 路由）
│   └── hanako/     # OpenHanako / HanaAgent v2 App（manifestVersion: 2 + Hono 路由 + 双卡片）
├── scripts/
│   └── build-all.mjs
├── vendor/
│   └── hana-sdk/   # 固定版本的官方 @hana/app-sdk@1.6.60-beta 运行时子集（Apache-2.0，附 LICENSE 与 SHA256 校验清单）
├── tests/
├── LICENSE
└── README.md
```

## 本地构建与测试

构建完全独立，**不需要本机预装 OpenHanako / HanaAgent**，支持 Windows 与 Linux 环境：

```bash
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm run test:unit
pnpm run build:hanako # 仅构建 Hanako v2 App ZIP 安装包与 SHA256 校验文件
pnpm run build:dsh    # 仅构建 DSH 预构建组合包
pnpm run build        # 同时构建 Hanako 与 DSH 双平台安装包
pnpm test             # 全量单元测试与双平台产物烟测（含 ZIP 结构与 SDK 校验）
```

完整构建后会在 `release/` 目录生成：
- `github-actions-manager-hanako-1.0.0.zip`：OpenHanako / HanaAgent v2 App 完整安装包
- `github-actions-manager-hanako-1.0.0.zip.sha256`：Hanako 安装包 SHA256 校验文件
- `dsh-plugin-github-actions-1.0.0.tgz`：DSH 预构建组合包
- `SHA256SUMS.txt`：全部产物校验摘要

## 安装方式

### DeepSeek Harness (DSH)

从预构建安装包安装：

```bash
dsh plugin --profile web add ./release/dsh-plugin-github-actions-1.0.0.tgz
```

或从本地源码目录以链接方式安装（修改后运行 `pnpm run build:dsh` 并重启 DSH 即生效）：

```bash
dsh plugin --profile web add <absolute-path>/packages/dsh
```

重启 DSH 后，左侧导航栏会出现 **GitHub Actions** 入口，对话中自动挂载 12 个 `github_*` 工具。

### OpenHanako (HanaAgent)

1. 在 HanaAgent 的 **扩展 / 应用管理** 中选择本地安装，导入 `release/github-actions-manager-hanako-1.0.0.zip`（或将 `dist/hanako/github-actions-manager` 复制到 `<HANA_HOME>/apps/github-actions-manager/`）。
2. 完成权限确认后，即可在左侧导航栏打开 **GitHub Actions** 管理中心，或在画布中添加状态概览卡片。

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源。
