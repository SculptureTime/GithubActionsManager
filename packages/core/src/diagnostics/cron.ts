import type { CronPreviewResult } from '../types/index.ts'

const MONTH_ALIASES: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
}

const DOW_ALIASES: Record<string, number> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
}

interface ParsedCronFields {
  minutes: Set<number>
  hours: Set<number>
  daysOfMonth: Set<number>
  months: Set<number>
  daysOfWeek: Set<number>
  domWildcard: boolean
  dowWildcard: boolean
}

function parseCronField(
  rawToken: string,
  min: number,
  max: number,
  aliases?: Record<string, number>,
  normalizeSevenToZero = false,
): { values: Set<number>; isWildcard: boolean } {
  const token = rawToken.trim().toLowerCase()
  const isWildcard = token === '*'
  const values = new Set<number>()

  for (const part of token.split(',')) {
    if (part.length === 0) {
      throw new Error(`空的 Cron 分段：${rawToken}`)
    }
    const stepSplit = part.split('/')
    if (stepSplit.length > 2) {
      throw new Error(`非法的步长语法：${part}`)
    }
    let step = 1
    if (stepSplit.length === 2) {
      const rawStep = stepSplit[1] ?? ''
      if (!/^\d+$/.test(rawStep)) {
        throw new Error(`步长必须为正整数：${part}`)
      }
      step = Number.parseInt(rawStep, 10)
      if (!Number.isInteger(step) || step <= 0) {
        throw new Error(`步长必须为正整数：${part}`)
      }
    }

    const rangePart = stepSplit[0] ?? ''
    let rangeStart = min
    let rangeEnd = max

    if (rangePart !== '*') {
      const bounds = rangePart.split('-')
      if (bounds.length > 2) {
        throw new Error(`非法的区间语法：${part}`)
      }
      const parseAtom = (atom: string): number => {
        if (aliases && atom in aliases) {
          return aliases[atom] as number
        }
        if (!/^\d+$/.test(atom)) {
          throw new Error(`无法识别的 Cron 数值：${atom}`)
        }
        let num = Number.parseInt(atom, 10)
        if (normalizeSevenToZero && num === 7) {
          num = 0
        }
        if (num < min || num > max) {
          throw new Error(`Cron 数值 ${String(num)} 超出允许范围 [${String(min)}, ${String(max)}]`)
        }
        return num
      }

      if (bounds.length === 1) {
        const single = parseAtom(bounds[0] ?? '')
        if (stepSplit.length === 2) {
          rangeStart = single
          rangeEnd = max
        } else {
          rangeStart = single
          rangeEnd = single
        }
      } else {
        rangeStart = parseAtom(bounds[0] ?? '')
        rangeEnd = parseAtom(bounds[1] ?? '')
        if (normalizeSevenToZero && rangeEnd === 0 && (bounds[1] === '7' || bounds[1] === 'sun')) {
          rangeEnd = 7
        }
        if (rangeEnd < rangeStart) {
          throw new Error(`Cron 区间起点大于终点：${part}`)
        }
      }
    }

    for (let v = rangeStart; v <= rangeEnd; v += step) {
      if (normalizeSevenToZero && v === 7) {
        values.add(0)
      } else {
        values.add(v)
      }
    }
  }

  return { values, isWildcard }
}

function parseFiveFieldCron(expression: string): ParsedCronFields {
  const parts = expression.trim().split(/\s+/)
  if (parts.length !== 5) {
    throw new Error(`GitHub Actions schedule 仅支持标准 5 段 POSIX Cron 表达式，当前为 ${String(parts.length)} 段`)
  }
  const minuteField = parseCronField(parts[0] ?? '', 0, 59)
  const hourField = parseCronField(parts[1] ?? '', 0, 23)
  const domField = parseCronField(parts[2] ?? '', 1, 31)
  const monthField = parseCronField(parts[3] ?? '', 1, 12, MONTH_ALIASES)
  const dowField = parseCronField(parts[4] ?? '', 0, 6, DOW_ALIASES, true)

  return {
    minutes: minuteField.values,
    hours: hourField.values,
    daysOfMonth: domField.values,
    months: monthField.values,
    daysOfWeek: dowField.values,
    domWildcard: domField.isWildcard,
    dowWildcard: dowField.isWildcard,
  }
}

interface ZonedWallClock {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  weekday: number
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
}

function createTimezoneExtractor(timeZone: string): (epochMs: number) => ZonedWallClock {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    weekday: 'short',
    hourCycle: 'h23',
  })

  return (epochMs: number): ZonedWallClock => {
    const parts = formatter.formatToParts(new Date(epochMs))
    let year = 1970
    let month = 1
    let day = 1
    let hour = 0
    let minute = 0
    let weekday = 0
    for (const p of parts) {
      if (p.type === 'year') {
        year = Number.parseInt(p.value, 10)
      } else if (p.type === 'month') {
        month = Number.parseInt(p.value, 10)
      } else if (p.type === 'day') {
        day = Number.parseInt(p.value, 10)
      } else if (p.type === 'hour') {
        hour = Number.parseInt(p.value, 10) % 24
      } else if (p.type === 'minute') {
        minute = Number.parseInt(p.value, 10)
      } else if (p.type === 'weekday') {
        weekday = WEEKDAY_MAP[p.value] ?? 0
      }
    }
    return { year, month, day, hour, minute, weekday }
  }
}

function matchesCronAtWallClock(fields: ParsedCronFields, clock: ZonedWallClock): boolean {
  if (!fields.months.has(clock.month)) {
    return false
  }
  if (!fields.hours.has(clock.hour)) {
    return false
  }
  if (!fields.minutes.has(clock.minute)) {
    return false
  }

  const domMatch = fields.daysOfMonth.has(clock.day)
  const dowMatch = fields.daysOfWeek.has(clock.weekday)

  // POSIX 与 GitHub Cron 规范：当日期和星期同时非 * 时，取两者并集（OR）；否则按各自约束匹配
  if (!fields.domWildcard && !fields.dowWildcard) {
    return domMatch || dowMatch
  }
  if (!fields.domWildcard) {
    return domMatch
  }
  if (!fields.dowWildcard) {
    return dowMatch
  }
  return true
}

/**
 * 解析并预览 GitHub Actions Cron 表达式（支持 2026-03-19 新增的 IANA timezone 字段及夏令时转换）。
 */
export function evaluateCronSchedule(
  expression: string,
  timezone = 'UTC',
  referenceDate: Date = new Date(),
  nextCount = 5,
): CronPreviewResult {
  const tz = timezone.trim() || 'UTC'
  let extractClock: (epochMs: number) => ZonedWallClock
  try {
    extractClock = createTimezoneExtractor(tz)
  } catch {
    return {
      expression,
      timezone: tz,
      valid: false,
      error: `无效的 IANA 时区名称：${tz}`,
      description: '时区配置无效',
      nextRunsIso: [],
    }
  }

  let fields: ParsedCronFields
  try {
    fields = parseFiveFieldCron(expression)
  } catch (error) {
    let errMsg = String(error)
    if (error instanceof Error) {
      errMsg = error.message
    }
    return {
      expression,
      timezone: tz,
      valid: false,
      error: errMsg,
      description: 'Cron 语法错误',
      nextRunsIso: [],
    }
  }

  // 以整分钟为步长向前搜索未来运行点，并通过二段跳步避免逐分钟盲扫整年
  const baseMinuteMs = Math.floor(referenceDate.getTime() / 60000) * 60000
  const nextRunsIso: string[] = []
  const maxForwardMinutes = 366 * 24 * 60
  let cursorMs = baseMinuteMs + 60000
  let scannedMinutes = 0

  while (nextRunsIso.length < nextCount && scannedMinutes < maxForwardMinutes) {
    const clock = extractClock(cursorMs)
    if (!fields.months.has(clock.month)) {
      cursorMs += 60 * 60000
      scannedMinutes += 60
      continue
    }
    if (!fields.hours.has(clock.hour)) {
      const skipMins = Math.max(1, 60 - clock.minute)
      cursorMs += skipMins * 60000
      scannedMinutes += skipMins
      continue
    }
    if (matchesCronAtWallClock(fields, clock)) {
      nextRunsIso.push(new Date(cursorMs).toISOString())
    }
    cursorMs += 60000
    scannedMinutes += 1
  }

  // 向后回溯最近一次理论上应当触发的时间点（最多回溯 65 天）
  let previousExpectedIso: string | undefined
  let backCursorMs = baseMinuteMs
  let backScanned = 0
  const maxBackwardMinutes = 65 * 24 * 60

  while (backScanned < maxBackwardMinutes) {
    const clock = extractClock(backCursorMs)
    if (!fields.months.has(clock.month)) {
      backCursorMs -= 60 * 60000
      backScanned += 60
      continue
    }
    if (!fields.hours.has(clock.hour)) {
      const skipBack = clock.minute + 1
      backCursorMs -= skipBack * 60000
      backScanned += skipBack
      continue
    }
    if (matchesCronAtWallClock(fields, clock)) {
      previousExpectedIso = new Date(backCursorMs).toISOString()
      break
    }
    backCursorMs -= 60000
    backScanned += 1
  }

  let estimatedIntervalMinutes: number | undefined
  if (nextRunsIso.length >= 2) {
    const firstMs = Date.parse(nextRunsIso[0] ?? '')
    const secondMs = Date.parse(nextRunsIso[1] ?? '')
    if (!Number.isNaN(firstMs) && !Number.isNaN(secondMs) && secondMs > firstMs) {
      estimatedIntervalMinutes = Math.round((secondMs - firstMs) / 60000)
    }
  }

  let highCollisionWarning: string | undefined
  if (fields.minutes.size === 1 && (fields.minutes.has(0) || fields.minutes.has(30))) {
    highCollisionWarning = '当前定在整点或半点（00 / 30 分），处于 GitHub 全局调度拥堵高峰，存在延迟或被队列丢弃风险，建议错峰至非整点分钟（如 07、13、42 分）'
  }
  if (estimatedIntervalMinutes !== undefined && estimatedIntervalMinutes < 5) {
    highCollisionWarning = '触发间隔小于 GitHub Actions 规定的最短 5 分钟下限，实际调度将被平台节流至至少 5 分钟一次'
  }

  const minsText = Array.from(fields.minutes).sort((a, b) => a - b).slice(0, 4).map((m) => String(m).padStart(2, '0')).join(',')
  const hrsText = fields.hours.size === 24
    ? '每小时'
    : `${Array.from(fields.hours).sort((a, b) => a - b).slice(0, 4).map((h) => String(h).padStart(2, '0')).join(',')} 时`
  const description = `时区 ${tz} · ${hrsText} 第 ${minsText} 分触发`

  return {
    expression,
    timezone: tz,
    valid: true,
    description,
    highCollisionWarning,
    estimatedIntervalMinutes,
    nextRunsIso,
    previousExpectedIso,
  }
}
