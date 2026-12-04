import { read } from '../../vendors/meridian.ts'
import type { ResponseReading } from './index.ts'
import type { Reading } from '../../deadline.ts'
import type { Fetch } from '../../vendors/meridian.ts'

export type ResponseEvent = Readonly<{
  sessionID: string
  kind: string
  model: Readonly<{ providerID?: string | undefined; id: string }>
  request: Request
  response: Response
}>

export type ErrorEvent = Readonly<{
  error?: Readonly<{ status?: number | undefined }> | undefined
}>

const other = (reason: string): Reading => ({ kind: 'other', reason })

export function meridianSource(fetchImpl: Fetch = globalThis.fetch) {
  return {
    async atResponse(event: ResponseEvent, now: number): Promise<ResponseReading> {
      if (event.model.providerID !== 'anthropic') {
        return other('not the anthropic provider')
      }
      if (event.kind !== 'primary') {
        return other('not a primary request')
      }
      if (event.request.headers.get('x-opencode-session') !== event.sessionID) {
        return other('request from another session')
      }
      const route = {
        origin: event.request.url,
        key: event.request.headers.get('x-api-key'),
        profile: event.request.headers.get('x-meridian-profile'),
        modelID: event.model.id,
        fetch: fetchImpl,
      }
      if (event.response.status === 429) {
        const body: unknown = await event.response
          .clone()
          .json()
          .catch(() => undefined)
        return read({ ...route, status: 429, body, now })
      }
      if (
        event.response.status === 200 &&
        event.response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ===
          'text/event-stream'
      ) {
        return {
          kind: 'deferred',
          read: (error, at) => {
            if (
              error.type !== 'provider.rate-limit' ||
              (error.status !== undefined && error.status !== 200)
            ) {
              return Promise.resolve(other('not a streaming rate limit'))
            }
            const raw = error.response?.body
            let body: unknown
            if (typeof raw === 'string' && raw.length <= 4096) {
              try {
                body = JSON.parse(raw)
              } catch {
                body = undefined
              }
            }
            return read({ ...route, status: undefined, body, now: at })
          },
        }
      }
      return other(`status ${event.response.status}`)
    },

    atError(event: ErrorEvent, earlier: Reading | undefined, _now: number): Reading {
      if (event.error?.status !== 429) {
        return other('not a 429 retry')
      }
      return earlier ?? { kind: 'unknown', reason: 'no response observed' }
    },
  }
}
