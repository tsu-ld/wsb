import { describe, expect, it } from 'bun:test'
import { read } from '../../src/vendors/claude-message.ts'

const NOW = Date.parse('2026-11-24T17:00:00.000Z')
const RESET = Date.parse('2026-11-24T19:30:00.000Z')
const real =
  "You've hit your 5-hour limit · resets 4:30pm (America/Argentina/Buenos_Aires) Resets at 2026-11-24T19:30:00.000Z."

const noDeadline = (message: unknown, kind: 'other' | 'unknown') => {
  const reading = read(message, NOW)
  expect(reading.kind).not.toBe('until')
  expect(reading.kind).toBe(kind)
}

describe('claudeMessage.read', () => {
  it('the native Claude Code refusal carries its own absolute reset', () => {
    expect(read(real, NOW)).toEqual({ kind: 'until', until: RESET })
  })

  it('the bare subscription message with only the reset is also read', () => {
    expect(
      read(
        'Claude Code subscription limit reached (five hour). Resets at 2026-11-24T19:30:00.000Z.',
        NOW,
      ),
    ).toEqual({ kind: 'until', until: RESET })
  })

  it('accepts an OpenCode display reset only with an explicit UTC offset', () => {
    const text = "You've hit your 5-hour limit. Resets at "
    expect(read(text + '11/24/2026, 4:30:00 PM GMT-3.', NOW)).toEqual({
      kind: 'until',
      until: RESET,
    })
    expect(read(text + '11/24/2026, 7:30:00 PM UTC.', NOW)).toEqual({ kind: 'until', until: RESET })
    expect(read(text + '11/25/2026, 1:00:00 AM GMT+5:30.', NOW)).toEqual({
      kind: 'until',
      until: RESET,
    })
    noDeadline(text + '11/24/2026, 4:30:00 PM CST.', 'unknown')
    noDeadline(text + '11/24/2026, 4:30:00 PM.', 'unknown')
    noDeadline(text + '11/31/2026, 4:30:00 PM GMT-3.', 'unknown')
  })

  it('a limit without a reset time, an elapsed reset or an unrelated error leaves the host decision alone', () => {
    noDeadline("You've hit your 5-hour limit", 'unknown')
    noDeadline(real.replace('19:30', '16:30'), 'unknown')
    noDeadline('Claude Code could not finish its reply (HTTP 401)', 'other')
    noDeadline('Anthropic is overloaded (529). Resets at 2026-11-24T19:30:00.000Z.', 'other')
    noDeadline(undefined, 'other')
  })
})
