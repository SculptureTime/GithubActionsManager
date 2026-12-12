import { createHash } from 'node:crypto'
import { isMap, isSeq, parse, parseDocument } from 'yaml'
import { evaluateCronSchedule } from '../diagnostics/cron.ts'
import type {
  ParsedWorkflowYaml,
  WorkflowInputDefinition,
  WorkflowInputType,
  WorkflowScheduleEntry,
} from '../types/index.ts'

const VALID_INPUT_TYPES = new Set<WorkflowInputType>(['string', 'boolean', 'number', 'choice', 'environment'])

/**
 * 使用 YAML 1.2 标准解析工作流文件，避免 YAML 1.1 将 `on` 误解析为布尔值 true。
 * 提取触发器列表、workflow_dispatch 动态参数定义及 schedule（含 IANA timezone）。
 */
export function parseWorkflowYaml(rawYaml: string): ParsedWorkflowYaml {
  let doc: unknown
  try {
    doc = parse(rawYaml, { version: '1.2' })
  } catch (error) {
    let parseError = String(error)
    if (error instanceof Error) {
      parseError = error.message
    }
    return {
      triggers: [],
      hasWorkflowDispatch: false,
      inputs: [],
      schedules: [],
      schemaHash: 'invalid',
      rawYaml,
      parseError,
    }
  }

  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return {
      triggers: [],
      hasWorkflowDispatch: false,
      inputs: [],
      schedules: [],
      schemaHash: 'empty',
      rawYaml,
    }
  }

  const root = doc as Record<string, unknown>
  let workflowName: string | undefined
  if (typeof root['name'] === 'string' && root['name'].trim().length > 0) {
    workflowName = root['name'].trim()
  }

  // 兼容极端情况下被外部工具转写为 "true" 键名的历史 YAML
  let onNode = root['on']
  if (onNode === undefined && 'true' in root) {
    onNode = root['true']
  }

  const triggers: string[] = []
  let hasWorkflowDispatch = false
  const inputs: WorkflowInputDefinition[] = []
  const schedules: WorkflowScheduleEntry[] = []

  if (typeof onNode === 'string') {
    triggers.push(onNode)
    if (onNode === 'workflow_dispatch') {
      hasWorkflowDispatch = true
    }
  } else if (Array.isArray(onNode)) {
    for (const item of onNode) {
      if (typeof item === 'string') {
        triggers.push(item)
        if (item === 'workflow_dispatch') {
          hasWorkflowDispatch = true
        }
      }
    }
  } else if (onNode && typeof onNode === 'object') {
    const onMap = onNode as Record<string, unknown>
    for (const [triggerName, triggerConfig] of Object.entries(onMap)) {
      triggers.push(triggerName)
      if (triggerName === 'workflow_dispatch') {
        hasWorkflowDispatch = true
        if (triggerConfig && typeof triggerConfig === 'object' && !Array.isArray(triggerConfig)) {
          const dispatchObj = triggerConfig as Record<string, unknown>
          const rawInputs = dispatchObj['inputs']
          if (rawInputs && typeof rawInputs === 'object' && !Array.isArray(rawInputs)) {
            for (const [inputName, rawDef] of Object.entries(rawInputs as Record<string, unknown>)) {
              let defObj: Record<string, unknown> = {}
              if (rawDef && typeof rawDef === 'object' && !Array.isArray(rawDef)) {
                defObj = rawDef as Record<string, unknown>
              }
              let inputType: WorkflowInputType = 'string'
              if (typeof defObj['type'] === 'string' && VALID_INPUT_TYPES.has(defObj['type'] as WorkflowInputType)) {
                inputType = defObj['type'] as WorkflowInputType
              }
              let description = ''
              if (typeof defObj['description'] === 'string') {
                description = defObj['description']
              }
              const required = defObj['required'] === true

              // 严格区分空字符串、false、0 与未设置默认值
              let defaultValue: string | number | boolean | undefined
              if ('default' in defObj && defObj['default'] !== null && defObj['default'] !== undefined) {
                const rawDefault = defObj['default']
                if (inputType === 'boolean') {
                  if (typeof rawDefault === 'boolean') {
                    defaultValue = rawDefault
                  } else if (rawDefault === 'true' || rawDefault === 'false') {
                    defaultValue = rawDefault === 'true'
                  }
                } else if (inputType === 'number') {
                  if (typeof rawDefault === 'number' && Number.isFinite(rawDefault)) {
                    defaultValue = rawDefault
                  } else if (typeof rawDefault === 'string' && rawDefault.trim().length > 0) {
                    const parsedNum = Number(rawDefault)
                    if (Number.isFinite(parsedNum)) {
                      defaultValue = parsedNum
                    }
                  }
                } else {
                  defaultValue = String(rawDefault)
                }
              }

              let options: string[] | undefined
              if (Array.isArray(defObj['options'])) {
                options = []
                for (const opt of defObj['options']) {
                  if (opt !== null && opt !== undefined) {
                    options.push(String(opt))
                  }
                }
              }

              inputs.push({
                name: inputName,
                description,
                type: inputType,
                required,
                defaultValue,
                options,
              })
            }
          }
        }
      } else if (triggerName === 'schedule' && Array.isArray(triggerConfig)) {
        for (const entry of triggerConfig) {
          if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
            const schedObj = entry as Record<string, unknown>
            if (typeof schedObj['cron'] === 'string' && schedObj['cron'].trim().length > 0) {
              let timezone = 'UTC'
              if (typeof schedObj['timezone'] === 'string' && schedObj['timezone'].trim().length > 0) {
                timezone = schedObj['timezone'].trim()
              }
              schedules.push({
                cron: schedObj['cron'].trim(),
                timezone,
              })
            }
          }
        }
      }
    }
  }

  const hashPayload = JSON.stringify({
    hasWorkflowDispatch,
    inputs: inputs.map((item) => ({
      name: item.name,
      type: item.type,
      required: item.required,
      options: item.options ?? null,
    })),
  })
  const schemaHash = createHash('sha256').update(hashPayload).digest('hex').slice(0, 16)

  return {
    name: workflowName,
    triggers,
    hasWorkflowDispatch,
    inputs,
    schedules,
    schemaHash,
    rawYaml,
  }
}

/**
 * 保留原有注释与键顺序，原地更新工作流 YAML 中的 on.schedule 定时规则。
 * 写入前逐条校验 5 段 POSIX Cron 语法与 IANA 时区，避免将非法调度提交到默认分支。
 */
export function updateWorkflowScheduleYaml(
  rawYaml: string,
  schedules: Array<{ cron: string; timezone?: string }>,
): string {
  const normalizedEntries: Array<{ cron: string; timezone?: string }> = []
  for (const item of schedules) {
    const cronText = item.cron.trim()
    if (cronText.length === 0) {
      throw new Error('Cron 表达式不能为空')
    }
    let tz = 'UTC'
    if (typeof item.timezone === 'string' && item.timezone.trim().length > 0) {
      tz = item.timezone.trim()
    }
    const preview = evaluateCronSchedule(cronText, tz)
    if (!preview.valid) {
      throw new Error(`定时规则 "${cronText}" (${tz}) 无效：${preview.error ?? '语法错误'}`)
    }
    if (tz === 'UTC') {
      normalizedEntries.push({ cron: cronText })
    } else {
      normalizedEntries.push({ cron: cronText, timezone: tz })
    }
  }

  const doc = parseDocument(rawYaml, { version: '1.2' })
  if (doc.errors.length > 0) {
    throw new Error(`原工作流 YAML 存在语法错误，无法自动修改：${doc.errors[0]?.message ?? 'parse error'}`)
  }
  if (!isMap(doc.contents)) {
    throw new Error('原工作流 YAML 根节点不是映射对象，无法修改 on.schedule')
  }

  let onKey = 'on'
  if (!doc.has('on') && doc.has('true')) {
    onKey = 'true'
  }

  let onNode = doc.get(onKey, true)
  if (onNode === undefined || onNode === null) {
    const created = doc.createNode({})
    doc.set(onKey, created)
    onNode = doc.get(onKey, true)
  } else if (typeof onNode === 'string') {
    const converted: Record<string, null> = {}
    converted[onNode] = null
    doc.set(onKey, doc.createNode(converted))
    onNode = doc.get(onKey, true)
  } else if (isSeq(onNode)) {
    const converted: Record<string, null> = {}
    for (const seqItem of onNode.items) {
      const val = seqItem && typeof seqItem === 'object' && 'value' in seqItem ? String((seqItem as { value: unknown }).value) : ''
      if (val.length > 0) {
        converted[val] = null
      }
    }
    doc.set(onKey, doc.createNode(converted))
    onNode = doc.get(onKey, true)
  } else if (!isMap(onNode)) {
    // 兼容 YAML 标量节点对象形式（例如 on: push）
    const scalarVal = typeof onNode === 'object' && 'value' in onNode ? (onNode as { value: unknown }).value : null
    if (typeof scalarVal === 'string' && scalarVal.length > 0) {
      const converted: Record<string, null> = {}
      converted[scalarVal] = null
      doc.set(onKey, doc.createNode(converted))
      onNode = doc.get(onKey, true)
    }
  }

  if (!isMap(onNode)) {
    throw new Error('工作流 on 字段结构不受支持，无法自动修改 schedule')
  }

  if (normalizedEntries.length === 0) {
    onNode.delete('schedule')
  } else {
    onNode.set('schedule', doc.createNode(normalizedEntries))
  }

  return doc.toString({ lineWidth: 0 })
}
