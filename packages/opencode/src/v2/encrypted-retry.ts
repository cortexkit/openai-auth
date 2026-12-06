import type {
  Attempt,
  SameAccountRetryInput,
  Transport,
} from '@cortexkit/common-auth/opencode2'
import { isRecord } from '@cortexkit/openai-auth-core/internal'
import type { SessionHooks } from '@opencode/plugin/promise/session'
import type { OpenAIAdapterLogger, OpenAIAttemptData } from './adapter'

const CODE = 'invalid_encrypted_content'
const MAX_PENDING = 512
type Refusal = { code: typeof CODE; message: string }
type Outcome = 'completed' | 'failed' | 'cancelled'
type Scope = Pick<Attempt, 'modelID' | 'agent' | 'accountId'>

function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text)
    return isRecord(value) ? value : undefined
  } catch {
    return undefined
  }
}

export function encryptedReasoningRefusal(
  value: Record<string, unknown>,
): Refusal | undefined {
  const envelope = isRecord(value.response) ? value.response : value
  const error = isRecord(envelope.error) ? envelope.error : envelope
  return error.code === CODE && typeof error.message === 'string'
    ? { code: CODE, message: error.message }
    : undefined
}

const refusalMessage = (error: Refusal) => `${error.code}: ${error.message}`
const terminal = (type: unknown) =>
  type === 'response.completed' || type === 'response.incomplete'
const rejected = (type: unknown) =>
  type === 'response.failed' || type === 'error'
const terminalFrame = /"(?:response\.(?:completed|failed|incomplete)|error)"/

function accountIdentity(
  attempt: Attempt<OpenAIAttemptData>,
): string | undefined {
  const data = attempt.data
  if (data?.kind === 'pool')
    return data.identity !== undefined
      ? `pool:${data.identity}`
      : data.credentialEpoch === undefined
        ? undefined
        : `pool-epoch:${data.credentialEpoch}`
  if (data?.kind === 'vault')
    return JSON.stringify([
      'vault',
      data.receipt.credentialId,
      data.receipt.accountIdentity,
    ])
  return undefined
}

type Pending = {
  error: Refusal
  scope: Scope
  identity: string
  nativeResend: boolean
  approved: boolean
  resend?: {
    attemptID: string
    transport: Transport
    itemsDropped: number
    reported: boolean
  }
}

export class EncryptedReasoningRetry {
  readonly #pending = new Map<string, Pending>()

  constructor(private readonly log: Pick<OpenAIAdapterLogger, 'info'>) {}

  #report(sessionID: string, retry: Pending, outcome: Outcome) {
    const resend = retry.resend
    if (!resend || resend.reported || resend.itemsDropped === 0) return
    resend.reported = true
    this.log.info?.('opencode2 encrypted reasoning retry', {
      sessionID,
      transport: resend.transport,
      itemsDropped: resend.itemsDropped,
      outcome,
    })
  }

  finish(sessionID: string, outcome: Outcome) {
    const retry = this.#pending.get(sessionID)
    if (!retry) return
    this.#report(sessionID, retry, outcome)
    this.#pending.delete(sessionID)
  }

  dispose() {
    for (const sessionID of this.#pending.keys())
      this.finish(sessionID, 'cancelled')
  }

  #remember(
    attempt: Attempt<OpenAIAttemptData>,
    error: Refusal,
    nativeResend: boolean,
  ) {
    if (attempt.kind !== 'primary' || this.#pending.has(attempt.sessionID))
      return
    const identity = accountIdentity(attempt)
    if (!identity) return
    this.#pending.set(attempt.sessionID, {
      error,
      scope: {
        modelID: attempt.modelID,
        agent: attempt.agent,
        accountId: attempt.accountId,
      },
      identity,
      approved: false,
      nativeResend,
    })
    if (this.#pending.size > MAX_PENDING) {
      const first = this.#pending.keys().next().value
      if (first !== undefined) this.finish(first, 'cancelled')
    }
  }

  #matching(scope: { sessionID: string; modelID: string; agent: string }) {
    const retry = this.#pending.get(scope.sessionID)
    return retry?.scope.modelID === scope.modelID &&
      retry.scope.agent === scope.agent
      ? retry
      : undefined
  }

  approve(input: SameAccountRetryInput) {
    if (
      input.kind !== 'primary' ||
      input.limit ||
      input.continuation ||
      input.signal?.aborted
    )
      return undefined
    const retry = this.#matching(input)
    if (!retry || retry.resend || retry.scope.accountId !== input.accountId)
      return undefined
    if (
      !input.error.message.includes(CODE) &&
      !input.error.message.includes(retry.error.message)
    )
      return undefined
    retry.approved = true
    return { accountId: input.accountId }
  }

  release(input: SameAccountRetryInput) {
    const retry = this.#matching(input)
    if (
      retry?.approved &&
      !retry.resend &&
      retry.scope.accountId === input.accountId
    )
      this.finish(input.sessionID, 'cancelled')
  }

  afterDecision(draft: SessionHooks['retry']) {
    const retry = this.#matching({
      sessionID: draft.sessionID,
      modelID: draft.model.id,
      agent: draft.agent,
    })
    if (retry?.resend) {
      draft.decision = { retry: false }
      Object.assign(draft.error, { message: refusalMessage(retry.error) })
      this.finish(draft.sessionID, 'failed')
    } else if (retry && !draft.decision.retry)
      this.finish(draft.sessionID, 'failed')
  }

  #forSend(attempt: Attempt<OpenAIAttemptData>) {
    if (attempt.kind !== 'primary') return undefined
    const retry = this.#matching(attempt)
    if (!retry) return undefined
    if (retry.resend) throw new Error(refusalMessage(retry.error))
    if (!retry.approved && !retry.nativeResend) return undefined
    if (
      retry.scope.accountId !== attempt.accountId ||
      retry.identity !== accountIdentity(attempt)
    )
      throw new Error(refusalMessage(retry.error))
    return retry
  }

  beforeHandshake(attempt: Attempt<OpenAIAttemptData>) {
    this.#forSend(attempt)
  }

  #body(
    attempt: Attempt<OpenAIAttemptData>,
    transport: Transport,
    retry: Pending,
    text: string,
  ) {
    const resend = {
      attemptID: attempt.attemptId,
      transport,
      itemsDropped: 0,
      reported: false,
    }
    retry.resend = resend
    const body = parseObject(text)
    // A continuation has only the suffix. Refuse it instead of losing history.
    if (!body || 'previous_response_id' in body || !Array.isArray(body.input))
      throw new Error(refusalMessage(retry.error))
    const input = body.input.filter(
      (item: unknown) =>
        !(
          isRecord(item) &&
          item.type === 'reasoning' &&
          'encrypted_content' in item
        ),
    )
    resend.itemsDropped = body.input.length - input.length
    if (resend.itemsDropped === 0) throw new Error(refusalMessage(retry.error))
    // Both transport rewrites have already serialized the initial input as JSON.
    body.input = input
    return JSON.stringify(body)
  }

  wsSend(attempt: Attempt<OpenAIAttemptData>, frame: string) {
    const retry = this.#forSend(attempt)
    return retry ? this.#body(attempt, 'ws', retry, frame) : frame
  }

  async httpSend(
    attempt: Attempt<OpenAIAttemptData>,
    request: Request,
    prepared?: string,
  ) {
    const retry = this.#forSend(attempt)
    if (!retry) return undefined
    return this.#body(
      attempt,
      'http',
      retry,
      prepared ?? (await request.clone().text()),
    )
  }

  isResend(attempt: Attempt<OpenAIAttemptData>) {
    return (
      this.#pending.get(attempt.sessionID)?.resend?.attemptID ===
      attempt.attemptId
    )
  }

  wsReceive(
    attempt: Attempt<OpenAIAttemptData>,
    frame: string,
    mayRetry: boolean,
    chained: boolean,
  ) {
    const retry = this.#pending.get(attempt.sessionID)
    if (retry?.resend?.attemptID === attempt.attemptId) {
      if (!terminalFrame.test(frame)) return frame
      const event = parseObject(frame)
      if (terminal(event?.type)) this.finish(attempt.sessionID, 'completed')
      else if (rejected(event?.type)) {
        this.#report(attempt.sessionID, retry, 'failed')
        // Do not replay a response.failed ID from the old exchange.
        return JSON.stringify({
          type: 'error',
          status: 400,
          error: retry.error,
        })
      }
    } else if (mayRetry && frame.includes(CODE)) {
      const event = parseObject(frame)
      const error =
        event && rejected(event.type)
          ? encryptedReasoningRefusal(event)
          : undefined
      // A rejected delta can be resent by the host before its retry hook runs.
      if (error) this.#remember(attempt, error, chained)
    }
    return frame
  }

  async httpReceive(
    attempt: Attempt<OpenAIAttemptData>,
    response: Response,
    signal: AbortSignal,
  ) {
    if (attempt.kind !== 'primary') return response
    const retry = this.#pending.get(attempt.sessionID)
    if (retry?.resend?.attemptID === attempt.attemptId) {
      if (!response.ok) {
        this.#report(attempt.sessionID, retry, 'failed')
        void response.body?.cancel().catch(() => {})
        return Response.json({ error: retry.error }, { status: 400 })
      }
      if (!response.body || response.status === 204) {
        this.finish(attempt.sessionID, 'completed')
        return response
      }
      return preserveStreamError(response, retry.error, signal, (outcome) => {
        if (outcome === 'failed')
          this.#report(attempt.sessionID, retry, outcome)
        else if (this.#pending.get(attempt.sessionID) === retry)
          this.finish(attempt.sessionID, outcome)
      })
    }
    if (response.status === 400 && !signal.aborted) {
      const body = parseObject(
        await response
          .clone()
          .text()
          .catch(() => ''),
      )
      const error = body && encryptedReasoningRefusal(body)
      if (error) this.#remember(attempt, error, false)
    }
    return response
  }
}

function preserveStreamError(
  response: Response,
  error: Refusal,
  signal: AbortSignal,
  done: (outcome: Outcome) => void,
) {
  const reader = response.body?.getReader()
  if (!reader) return response
  const decoder = new TextDecoder()
  const errorFrame = new TextEncoder().encode(
    `event: error\ndata: ${JSON.stringify({ type: 'error', error })}\n\n`,
  )
  let ended = false
  return new Response(
    new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const next = await reader.read()
          if (!next.done) {
            // The credential redactor sends one complete SSE event per chunk.
            const data = /^data: ?([^\r\n]*)/m.exec(
              decoder.decode(next.value),
            )?.[1]
            const type = data ? parseObject(data)?.type : undefined
            if (rejected(type)) {
              ended = true
              done('failed')
              controller.enqueue(errorFrame)
            } else {
              if (terminal(type)) {
                ended = true
                done('completed')
              }
              controller.enqueue(next.value)
            }
            return
          }
        } catch (error) {
          if (signal.aborted || ended) {
            controller.error(error)
            return
          }
        }
        if (!ended && !signal.aborted) {
          done('failed')
          controller.enqueue(errorFrame)
        }
        controller.close()
        reader.releaseLock()
      },
      async cancel(reason) {
        if (!ended) done('cancelled')
        try {
          await reader.cancel(reason)
        } finally {
          reader.releaseLock()
        }
      },
    }),
    response,
  )
}
