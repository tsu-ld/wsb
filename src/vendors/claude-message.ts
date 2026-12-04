import { latestReset } from '../deadline.ts'
import type { Reading } from '../deadline.ts'

const LIMIT = /hit your (?:[\w-]+ ){0,3}limit|subscription limit reached/i
const RESET = /Resets at (\d{4}-\d{2}-\d{2}T[\d:.]+Z)\.?\s*$/
const DISPLAY_RESET =
  /Resets at (\d{1,2})\/(\d{1,2})\/(\d{4}),\s+(\d{1,2}):(\d{2}):(\d{2})\s+(AM|PM)\s+(?:GMT|UTC)(?:([+-])(\d{1,2})(?::(\d{2}))?)?\.?\s*$/

const monthFirst =
  new Intl.DateTimeFormat()
    .formatToParts(new Date('2026-11-24T12:00:00Z'))
    .filter(({ type }) => type !== 'literal')
    .map(({ type }) => type)
    .join() === 'month,day,year'

function displayReset(message: string) {
  if (!monthFirst) {
    return undefined
  }
  const match = DISPLAY_RESET.exec(message)
  if (!match) {
    return undefined
  }
  const [, m, d, y, h, min, sec, period, sign, offsetHours, offsetMinutes] = match
  const [month, day, year, hour, minute, second] = [m, d, y, h, min, sec].map(Number)
  const zoneHour = Number(offsetHours ?? 0)
  const zoneMinute = Number(offsetMinutes ?? 0)
  if (
    month === undefined ||
    day === undefined ||
    year === undefined ||
    hour === undefined ||
    minute === undefined ||
    second === undefined ||
    year < 2000 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour < 1 ||
    hour > 12 ||
    minute > 59 ||
    second > 59 ||
    zoneHour > 14 ||
    zoneMinute > 59 ||
    (zoneHour === 14 && zoneMinute !== 0)
  ) {
    return undefined
  }
  const local = Date.UTC(
    year,
    month - 1,
    day,
    (hour % 12) + (period === 'PM' ? 12 : 0),
    minute,
    second,
  )
  if (new Date(local).getUTCDate() !== day) {
    return undefined
  }
  const offset = (zoneHour * 60 + zoneMinute) * (sign === '-' ? -1 : 1)
  return local - offset * 60_000
}

export function read(message: unknown, now: number): Reading {
  if (typeof message !== 'string') {
    return { kind: 'other', reason: 'message is not a string' }
  }
  if (!LIMIT.test(message)) {
    return { kind: 'other', reason: 'not a subscription limit' }
  }
  const reset = RESET.exec(message)?.[1]
  const absolute = reset === undefined ? displayReset(message) : Date.parse(reset)
  const until = latestReset([absolute], now)
  if (until === undefined) {
    return { kind: 'unknown', reason: 'no usable reset' }
  }
  return { kind: 'until', until }
}
