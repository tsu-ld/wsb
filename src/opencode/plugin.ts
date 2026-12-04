import { setTimeout as sleep } from 'node:timers/promises'
import { plausible } from '../deadline.ts'
import { record } from '../wire.ts'
import { dispatchDecision, key, project, sameRoute } from './hold.ts'
import { SessionLocks } from './locks.ts'
import { Definition, changedSession } from './rpc.ts'
import { sources } from './sources/index.ts'
import type { Reading } from '../deadline.ts'
import type { ConnectionAPI } from './sources/chatgpt.ts'
import type { Route } from './hold.ts'
import type { Reason } from './rpc.ts'
import type { ResponseReading, Source } from './sources/index.ts'
import type { Plugin } from '@opencode/plugin'

export const MAX_SLEEP_MS = 2_147_483_647

export const WALL_CLOCK_SLICE_MS = 60_000

export type Registry = Readonly<{ [providerID: string]: Source }>

export type Options = Readonly<{ maxSleepMs?: number; wallClockSliceMs?: number }>

export const MAX_REASONS = 200

const threw = (error: unknown): Reading => ({
  kind: 'other',
  reason: `threw ${error instanceof Error ? error.name : typeof error}`,
})

export async function setup(
  ctx: Plugin.Context,
  registry: Registry,
  onChange?: (sessionID: string) => void,
  { maxSleepMs = MAX_SLEEP_MS, wallClockSliceMs = WALL_CLOCK_SLICE_MS }: Options = {},
) {
  const slice = Math.min(maxSleepMs, wallClockSliceMs)
  const adapted = new Map<string, Source>(Object.entries(registry))
  const locks = new SessionLocks()
  const hostOwned = new Set<string>()
  const listening = { value: true }
  const sleepers = new Map<string, number>()
  const observations = new Map<string, Route & Readonly<{ reading: ResponseReading }>>()
  const epochs = new Map<string, number>()
  const wakes = new Map<string, PromiseWithResolvers<void>>()
  const reasons = new Map<string, Reason>()
  const unloading = new AbortController()
  const unloaded = Promise.withResolvers<void>()

  const epoch = (sessionID: string) => epochs.get(sessionID) ?? 0
  const current = (sessionID: string, started: number) =>
    !unloading.signal.aborted && epoch(sessionID) === started

  const woken = (sessionID: string) => {
    const existing = wakes.get(sessionID)
    if (existing) {
      return existing.promise
    }
    const created = Promise.withResolvers<void>()
    wakes.set(sessionID, created)
    return created.promise
  }

  const wake = (sessionID: string) => {
    wakes.get(sessionID)?.resolve()
    wakes.delete(sessionID)
  }

  const nap = async (ms: number, wakeup: Promise<void>) => {
    const timer = new AbortController()
    await Promise.race([
      sleep(ms, undefined, { signal: timer.signal, ref: false }).catch(() => undefined),
      wakeup,
      unloaded.promise,
    ])
    timer.abort()
  }

  const remember = (sessionID: string, reason: string) => {
    reasons.delete(sessionID)
    reasons.set(sessionID, { at: Date.now(), reason })
    for (const oldest of reasons.keys()) {
      if (reasons.size <= MAX_REASONS) {
        break
      }
      reasons.delete(oldest)
      onChange?.(oldest)
    }
    onChange?.(sessionID)
  }

  const release = async (sessionID: string) => {
    observations.delete(sessionID)
    reasons.delete(sessionID)
    epochs.set(sessionID, epoch(sessionID) + 1)
    await locks.run(sessionID, () => ctx.storage.remove(key(sessionID)))
    wake(sessionID)
    onChange?.(sessionID)
  }

  await ctx.session.hook('http.response', async (event) => {
    if (event.kind !== 'primary') {
      return
    }
    const sessionID = event.sessionID
    observations.delete(sessionID)
    if ((event.response?.status ?? 400) < 400 && reasons.delete(sessionID)) {
      onChange?.(sessionID)
    }
    const atResponse = adapted.get(event.model.providerID)?.atResponse
    if (!atResponse) {
      return
    }
    const started = epoch(sessionID)
    const reading = await Promise.resolve()
      .then(() => atResponse(event, Date.now()))
      .catch(threw)
    if (current(sessionID, started)) {
      observations.set(sessionID, { model: event.model, agent: event.agent, reading })
    }
  })

  await ctx.session.hook('prompt', async ({ sessionID }) => {
    if (listening.value && hostOwned.has(sessionID) && !sleepers.get(sessionID)) {
      observations.delete(sessionID)
      epochs.set(sessionID, epoch(sessionID) + 1)
      return
    }
    await release(sessionID)
  })

  void (async () => {
    for await (const event of ctx.event.subscribe({
      types: [
        'session.execution.interrupted',
        'session.execution.failed',
        'session.execution.succeeded',
      ],
      signal: unloading.signal,
    })) {
      const sessionID = event.data.sessionID
      if (event.type === 'session.execution.succeeded') {
        hostOwned.delete(sessionID)
        if (reasons.delete(sessionID)) {
          onChange?.(sessionID)
        }
      } else if (event.type === 'session.execution.failed') {
        if (hostOwned.delete(sessionID)) {
          await release(sessionID)
        }
      } else if (event.data.reason !== 'shutdown') {
        hostOwned.delete(sessionID)
        await release(sessionID)
      }
    }
  })()
    .catch(() => undefined)
    .finally(() => {
      if (!unloading.signal.aborted) {
        listening.value = false
        hostOwned.clear()
      }
    })

  await ctx.session.hook('retry', async (event) => {
    const sessionID = event.sessionID
    const source = adapted.get(event.model.providerID)
    if (!source) {
      return
    }
    const observed = observations.get(sessionID)
    observations.delete(sessionID)
    const started = epoch(sessionID)
    const earlier = observed && sameRoute(observed, event) ? observed.reading : undefined
    const reading = await Promise.resolve()
      .then(() =>
        earlier?.kind === 'deferred'
          ? earlier.read(event.error, Date.now())
          : source.atError(event, earlier, Date.now()),
      )
      .catch(threw)
    if (!current(sessionID, started)) {
      return
    }
    if (reading.kind === 'unknown') {
      remember(sessionID, reading.reason)
      return
    }
    if (reading.kind !== 'until' || !plausible(reading.until, Date.now())) {
      return
    }
    const until = reading.until
    const base = { providerID: event.model.providerID, id: event.model.id }
    const model = event.model.variant ? { ...base, variant: event.model.variant } : base
    await locks.run(sessionID, async () => {
      if (!current(sessionID, started)) {
        return
      }
      await ctx.storage.set(key(sessionID), {
        until,
        since: Date.now(),
        agent: event.agent,
        model,
      })
      if (unloading.signal.aborted) {
        return
      }
      if (!current(sessionID, started)) {
        await ctx.storage.remove(key(sessionID))
        onChange?.(sessionID)
        return
      }
      event.decision = { retry: true, delay: Math.max(0, until - Date.now()) }
      hostOwned.add(sessionID)
      reasons.delete(sessionID)
      wake(sessionID)
      onChange?.(sessionID)
    })
  })

  await ctx.session.hook('context', async (event) => {
    const sessionID = event.sessionID
    hostOwned.delete(sessionID)
    sleepers.set(sessionID, (sleepers.get(sessionID) ?? 0) + 1)
    try {
      while (!unloading.signal.aborted) {
        const wakeup = woken(sessionID)
        const decision = await locks.run(sessionID, async () => {
          const next = dispatchDecision(await ctx.storage.get(key(sessionID)), event, Date.now())
          if (next.kind === 'remove') {
            await ctx.storage.remove(key(sessionID))
          }
          return next
        })
        if (decision.kind === 'remove') {
          onChange?.(sessionID)
        }
        if (decision.kind !== 'sleep') {
          return
        }
        await nap(Math.min(slice, decision.delay), wakeup)
      }
    } finally {
      const left = (sleepers.get(sessionID) ?? 1) - 1
      if (left > 0) {
        sleepers.set(sessionID, left)
      } else {
        sleepers.delete(sessionID)
      }
    }
  })

  return Object.assign(
    () => {
      hostOwned.clear()
      unloading.abort()
      unloaded.resolve()
    },
    { why: (sessionID: string) => reasons.get(sessionID) ?? null },
  )
}

export async function start(ctx: Plugin.Context, registry: Registry, options: Options = {}) {
  const state = new Map<'notify', (sessionID: string) => void>()
  const dispose = await setup(
    ctx,
    registry,
    (sessionID) => state.get('notify')?.(sessionID),
    options,
  )
  const registration = await ctx.rpc.register(Definition, {
    get: async (input) => {
      const sessionID = changedSession(input)
      return sessionID
        ? project(sessionID, await ctx.storage.get(key(sessionID)), Date.now())
        : null
    },
    why: async (input) => {
      const sessionID = changedSession(input)
      return sessionID ? dispose.why(sessionID) : null
    },
  })
  state.set('notify', (sessionID) => {
    void registration.events.emit('changed', { sessionID }).catch(() => undefined)
  })
  return async () => {
    await registration.dispose()
    dispose()
  }
}

type Host = Plugin.Context['integration']['connection']

function linked(host: Host): ConnectionAPI {
  const seen = new WeakMap<object, Parameters<Host['resolve']>[0]>()
  return {
    active: async (id) => {
      const info = await host.active(id)
      if (info) {
        seen.set(info, info)
      }
      return info
    },
    resolve: async (connection) => {
      const info = seen.get(connection)
      return info ? record(await host.resolve(info)) : undefined
    },
  }
}

export default {
  id: 'wsb',
  setup: (ctx: Plugin.Context) =>
    start(
      ctx,
      sources({
        connection: () => {
          const host = ctx.integration?.connection
          return host ? linked(host) : undefined
        },
      }),
    ),
}
