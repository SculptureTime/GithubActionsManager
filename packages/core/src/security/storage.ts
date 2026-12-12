import { createCipheriv, createDecipheriv, randomBytes, randomUUID, scryptSync } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import type { CredentialStore, ManagerSettings, OperationRecord } from '../types/index.ts'
import { redactSensitiveText } from './sealed-box.ts'

const MAX_OPERATIONS = 200

const pollingSchema = z.object({
  activeRunIntervalSec: z.number().int().min(5).max(300).default(8),
  backgroundRunIntervalSec: z.number().int().min(10).max(600).default(25),
  overviewIntervalSec: z.number().int().min(15).max(1800).default(60),
  requestTimeoutMs: z.number().int().min(3000).max(120000).default(15000),
})

const accountSchema = z.object({
  id: z.string().min(1),
  login: z.string().min(1),
  name: z.string().nullish().transform((v) => v ?? undefined),
  avatarUrl: z.string().nullish().transform((v) => v ?? undefined),
  apiBaseUrl: z
    .string()
    .url()
    .refine((val) => val.startsWith('https://'), 'GitHub API 地址必须使用 HTTPS 协议')
    .default('https://api.github.com'),
  credentialRef: z.string().min(1),
  createdAt: z.string(),
  updatedAt: z.string(),
})

const repoSchema = z.object({
  id: z.string().min(1),
  accountId: z.string().min(1),
  repositoryId: z.number().int(),
  owner: z.string().min(1),
  name: z.string().min(1),
  fullName: z.string().min(1),
  defaultBranch: z.string().min(1),
  isPrivate: z.boolean().default(false),
  isFork: z.boolean().default(false),
  archived: z.boolean().default(false),
  htmlUrl: z.string(),
  favorite: z.boolean().default(true),
  monitoringEnabled: z.boolean().default(true),
})

const presetSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  accountId: z.string().min(1),
  repositoryId: z.number().int(),
  workflowId: z.number().int(),
  ref: z.string().min(1),
  inputs: z.record(z.union([z.string(), z.number(), z.boolean()])),
  schemaHash: z.string().min(1),
  updatedAt: z.string(),
})

const localScheduleSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  repoConfigId: z.string().min(1),
  workflowId: z.number().int(),
  workflowName: z.string().min(1),
  ref: z.string().min(1),
  inputs: z.record(z.union([z.string(), z.number(), z.boolean()])).default({}),
  cron: z.string().min(1),
  timezone: z.string().default('UTC'),
  enabled: z.boolean().default(true),
  lastTriggeredAt: z.string().optional(),
  lastRunId: z.number().int().optional(),
  lastRunUrl: z.string().optional(),
  lastError: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
})

const settingsSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  activeAccountId: z.string().nullable().default(null),
  activeRepoId: z.string().nullable().default(null),
  language: z.enum(['zh', 'en']).default('zh'),
  theme: z.enum(['system', 'light', 'dark']).default('system'),
  proxyUrl: z.string().default(''),
  notificationsEnabled: z.boolean().default(true),
  polling: pollingSchema.default({}),
  accounts: z.array(accountSchema).default([]),
  repositories: z.array(repoSchema).default([]),
  favoriteWorkflowKeys: z.array(z.string()).default([]),
  presets: z.array(presetSchema).default([]),
  localSchedules: z.array(localScheduleSchema).default([]),
})

const operationRecordSchema = z.object({
  id: z.string().min(1),
  operation: z.string().min(1),
  accountId: z.string(),
  repository: z.string().optional(),
  resource: z.string(),
  source: z.enum(['ui', 'ai-tool']),
  result: z.enum(['success', 'failure', 'unknown']),
  detail: z.string().optional(),
  timestamp: z.string(),
})

/**
 * 创建默认插件设置快照。
 */
export function createDefaultSettings(): ManagerSettings {
  return settingsSchema.parse({})
}

/**
 * 原子写入 UTF-8 JSON 文件，避免进程中断造成配置文件半写损坏。
 */
async function writeJsonAtomic(filePath: string, value: unknown): Promise<void> {
  const dir = dirname(filePath)
  await mkdir(dir, { recursive: true })
  const tempPath = `${filePath}.${randomUUID()}.tmp`
  const serialized = `${JSON.stringify(value, null, 2)}\n`
  await writeFile(tempPath, serialized, { encoding: 'utf8', mode: 0o600 })
  try {
    await rename(tempPath, filePath)
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined)
    throw error
  }
}

/**
 * 管理 settings.json 与最近 200 条 operations.json 的本地持久化存储。
 * GitHub Token 明文严禁写入此存储。
 */
export class LocalDataStore {
  private readonly settingsPath: string
  private readonly operationsPath: string
  private writeQueue: Promise<void> = Promise.resolve()

  constructor(dataDir: string) {
    this.settingsPath = join(dataDir, 'settings.json')
    this.operationsPath = join(dataDir, 'operations.json')
  }

  /**
   * 读取并校验 settings.json，文件不存在时返回默认值。
   */
  async loadSettings(): Promise<ManagerSettings> {
    try {
      const content = await readFile(this.settingsPath, 'utf8')
      const parsed = JSON.parse(content) as unknown
      return settingsSchema.parse(parsed)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') {
        return createDefaultSettings()
      }
      return createDefaultSettings()
    }
  }

  /**
   * 串行原子保存 settings.json。
   */
  async saveSettings(settings: ManagerSettings): Promise<ManagerSettings> {
    const validated = settingsSchema.parse(settings)
    const nextWrite = this.writeQueue.then(async () => {
      await writeJsonAtomic(this.settingsPath, validated)
    })
    this.writeQueue = nextWrite.catch(() => undefined)
    await nextWrite
    return validated
  }

  /**
   * 在串行写队列内执行“读取最新快照 -> 修改 -> 原子落盘”，防止并发写操作或长耗时网络校验覆盖期间保存的配置。
   */
  async updateSettings(
    mutator: (current: ManagerSettings) => ManagerSettings | void | Promise<ManagerSettings | void>,
  ): Promise<ManagerSettings> {
    let savedResult: ManagerSettings | null = null
    const nextWrite = this.writeQueue.then(async () => {
      const latest = await this.loadSettings()
      const mutated = await mutator(latest)
      const validated = settingsSchema.parse(mutated ?? latest)
      await writeJsonAtomic(this.settingsPath, validated)
      savedResult = validated
    })
    this.writeQueue = nextWrite.catch(() => undefined)
    await nextWrite
    if (!savedResult) {
      throw new Error('更新配置失败：未能生成有效的设置快照')
    }
    return savedResult
  }

  /**
   * 读取最近操作审计记录。
   */
  async loadOperations(): Promise<OperationRecord[]> {
    try {
      const content = await readFile(this.operationsPath, 'utf8')
      const parsed = JSON.parse(content) as unknown
      if (!Array.isArray(parsed)) {
        return []
      }
      const valid: OperationRecord[] = []
      for (const item of parsed) {
        const result = operationRecordSchema.safeParse(item)
        if (result.success) {
          valid.push(result.data)
        }
      }
      return valid.slice(0, MAX_OPERATIONS)
    } catch {
      return []
    }
  }

  /**
   * 追加一条脱敏后的操作审计记录，最多保留最近 200 条。
   */
  async appendOperation(entry: Omit<OperationRecord, 'id' | 'timestamp'>): Promise<OperationRecord> {
    let sanitizedDetail: string | undefined
    if (entry.detail) {
      sanitizedDetail = redactSensitiveText(entry.detail)
    }
    const record: OperationRecord = {
      id: randomUUID(),
      operation: entry.operation,
      accountId: entry.accountId,
      repository: entry.repository,
      resource: redactSensitiveText(entry.resource),
      source: entry.source,
      result: entry.result,
      detail: sanitizedDetail,
      timestamp: new Date().toISOString(),
    }
    const nextWrite = this.writeQueue.then(async () => {
      const existing = await this.loadOperations()
      const merged = [record, ...existing].slice(0, MAX_OPERATIONS)
      await writeJsonAtomic(this.operationsPath, merged)
    })
    this.writeQueue = nextWrite.catch(() => undefined)
    await nextWrite
    return record
  }
}

interface EncryptedVaultPayload {
  version: 1
  entries: Record<string, { iv: string; tag: string; ciphertext: string }>
}

/**
 * 独立于 settings.json 的 AES-256-GCM 加密凭证存储，供无原生密钥环的宿主环境使用。
 */
export class EncryptedFileCredentialStore implements CredentialStore {
  private readonly vaultPath: string
  private readonly masterSaltPath: string
  private derivedKey: Buffer | null = null
  private mutex: Promise<void> = Promise.resolve()

  constructor(dataDir: string) {
    this.vaultPath = join(dataDir, 'credentials.vault.json')
    this.masterSaltPath = join(dataDir, 'credentials.key')
  }

  private async getEncryptionKey(): Promise<Buffer> {
    if (this.derivedKey !== null) {
      return this.derivedKey
    }
    await mkdir(dirname(this.masterSaltPath), { recursive: true })
    let keyMaterial: Buffer
    try {
      keyMaterial = await readFile(this.masterSaltPath)
      if (keyMaterial.length < 32) {
        throw new Error('Invalid key material length')
      }
    } catch {
      keyMaterial = randomBytes(32)
      await writeFile(this.masterSaltPath, keyMaterial, { mode: 0o600 })
    }
    let osUsername = 'local-user'
    try {
      osUsername = userInfo().username
    } catch {
      osUsername = 'local-user'
    }
    this.derivedKey = scryptSync(keyMaterial, `gat-vault:${osUsername}`, 32)
    return this.derivedKey
  }

  private async readVault(): Promise<EncryptedVaultPayload> {
    try {
      const raw = await readFile(this.vaultPath, 'utf8')
      const parsed = JSON.parse(raw) as EncryptedVaultPayload
      if (parsed && parsed.version === 1 && typeof parsed.entries === 'object' && parsed.entries !== null) {
        return parsed
      }
      return { version: 1, entries: {} }
    } catch {
      return { version: 1, entries: {} }
    }
  }

  async get(credentialRef: string): Promise<string | null> {
    const vault = await this.readVault()
    const item = vault.entries[credentialRef]
    if (!item) {
      return null
    }
    try {
      const key = await this.getEncryptionKey()
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(item.iv, 'base64'))
      decipher.setAuthTag(Buffer.from(item.tag, 'base64'))
      const decrypted = Buffer.concat([decipher.update(Buffer.from(item.ciphertext, 'base64')), decipher.final()])
      return decrypted.toString('utf8')
    } catch {
      return null
    }
  }

  async set(credentialRef: string, token: string): Promise<void> {
    const trimmed = token.trim()
    if (trimmed.length === 0) {
      throw new Error('Token must not be empty')
    }
    const op = this.mutex.then(async () => {
      const key = await this.getEncryptionKey()
      const vault = await this.readVault()
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      const encrypted = Buffer.concat([cipher.update(trimmed, 'utf8'), cipher.final()])
      const tag = cipher.getAuthTag()
      vault.entries[credentialRef] = {
        iv: iv.toString('base64'),
        tag: tag.toString('base64'),
        ciphertext: encrypted.toString('base64'),
      }
      await writeJsonAtomic(this.vaultPath, vault)
    })
    this.mutex = op.catch(() => undefined)
    await op
  }

  async remove(credentialRef: string): Promise<void> {
    const op = this.mutex.then(async () => {
      const vault = await this.readVault()
      if (credentialRef in vault.entries) {
        delete vault.entries[credentialRef]
        await writeJsonAtomic(this.vaultPath, vault)
      }
    })
    this.mutex = op.catch(() => undefined)
    await op
  }
}
