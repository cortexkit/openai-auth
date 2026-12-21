// OpenCode 2 sends requests itself, so the plugin refuses them by throwing from
// the request, handshake and frame hooks before any account is picked.

import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { CatalogTrustRefusal } from '@cortexkit/common-auth/catalog-trust'
import {
  OpenCode2AuthError,
  placeholderSecret,
} from '@cortexkit/common-auth/opencode2'
import {
  installCatalogTrust,
  TRUST_REFUSALS,
} from '../../../core/src/tests/fixtures/catalog-trust.ts'
import { installPoolHooks } from '../v2/setup'
import { fakeOpenCode2Host, scope } from './fixtures/opencode2-host'
import {
  placementRequest,
  restoreRoutingAccessor,
} from './fixtures/opencode2-routing'

const KINDS = ['primary', 'title', 'compaction', 'generate'] as const
const headers = () => ({
  authorization: `Bearer ${placeholderSecret('openai')}`,
})

let trust: ReturnType<typeof installCatalogTrust>
let env: Awaited<ReturnType<typeof placementRequest>> | undefined

beforeEach(() => {
  trust = installCatalogTrust()
})

afterEach(async () => {
  await env?.dispose()
  env = undefined
  trust.restore()
  restoreRoutingAccessor()
})

const answer = { account_id: 'account-b' }
const errorOf = (work: Promise<unknown>) =>
  work.then(
    () => undefined,
    (error: unknown) => error as Error,
  )

async function handshake(
  target: NonNullable<typeof env>,
  kind: (typeof KINDS)[number] = 'primary',
) {
  const draft = {
    ...scope(target.request.sessionID, kind),
    url: 'wss://codex.test/responses',
    headers: headers(),
  }
  await target.host.fire('experimental.ws.handshake', draft)
  return draft
}

describe('OpenCode 2 model list trust', () => {
  for (const [state, message] of TRUST_REFUSALS)
    test(`${state}: every request kind is refused on both transports before routing or the vault`, async () => {
      env = await placementRequest([answer, answer])
      expect(await env.send()).toBe('Bearer vault:b-token')
      expect(env.accountFor).toHaveBeenCalledTimes(1)
      const before = env.authorized.length
      trust.set(state)
      env.openai.beginTurn(env.request.sessionID)
      for (const kind of KINDS)
        for (const work of [env.send(kind), handshake(env, kind)]) {
          const error = await errorOf(work)
          expect(error).toBeInstanceOf(CatalogTrustRefusal)
          expect(error?.message).toBe(message)
        }
      expect(env.accountFor).toHaveBeenCalledTimes(1)
      expect(env.authorized).toHaveLength(before)
      expect(env.providerFetch).toHaveBeenCalledTimes(1)

      trust.set('verified')
      expect(await env.send()).toBe('Bearer vault:b-token')
      expect(env.accountFor).toHaveBeenCalledTimes(2)
    })

  test('a frame on an open socket is refused', async () => {
    env = await placementRequest([answer])
    await handshake(env)
    const send = () =>
      env!.host.fire('experimental.ws.send', {
        ...scope(env!.request.sessionID),
        frame: JSON.stringify({ type: 'response.create', input: [] }),
      })
    await send()
    trust.set('withdrawn')
    expect(await errorOf(send())).toBeInstanceOf(CatalogTrustRefusal)
  })

  test('a list withdrawn while routing picks an account is refused before the vault read', async () => {
    env = await placementRequest([answer])
    env.accountFor.mockImplementation(async () => {
      trust.set('withdrawn')
      return answer
    })
    expect(await errorOf(env.send())).toBeInstanceOf(CatalogTrustRefusal)
    expect(env.authorized).toEqual([])
    expect(env.providerFetch).not.toHaveBeenCalled()
  })

  test('a list withdrawn during a capacity wait is refused without asking routing again', async () => {
    const full = {
      refused: {
        code: 'account_selection_refused',
        routing_code: 'account_selection_unavailable',
        retry_after_secs: 3,
      },
    }
    env = await placementRequest([full, answer])
    const sent = env.send()
    const refused = errorOf(sent)
    const wait = await env.waitBeforeSend(sent)
    trust.set('withdrawn')
    wait.wake()
    expect(await refused).toBeInstanceOf(CatalogTrustRefusal)
    expect(env.accountFor).toHaveBeenCalledTimes(1)
    expect(env.authorized).toEqual([])
  })

  test("a request with the host's own OpenAI key is refused as well", async () => {
    const host = fakeOpenCode2Host()
    const refuse = mock(() => {
      throw new OpenCode2AuthError({
        kind: 'no-account',
        providerID: 'openai',
        sessionID: 'ses_1',
        requestKind: 'primary',
      })
    })
    const installation = await installPoolHooks(
      host.ctx,
      { providerID: 'openai', chooseAccount: refuse, accountHeaders: refuse },
      { warn() {}, info() {} },
    )
    const send = () =>
      host.fire('http.request', {
        ...scope(),
        request: new Request('https://api.openai.com/v1/responses', {
          headers: { authorization: 'Bearer sk-own' },
        }),
      })
    try {
      await send()
      trust.set('withdrawn')
      expect(await errorOf(send())).toBeInstanceOf(CatalogTrustRefusal)
      expect(refuse).not.toHaveBeenCalled()
    } finally {
      await installation.dispose()
    }
  })

  describe('retry', () => {
    const retryDraft = (message: string, retry = true) => ({
      ...scope('fleet-session'),
      error: { type: 'unknown', message },
      attempt: 1,
      decision: retry
        ? { retry: true as const, delay: 30_000 }
        : { retry: false as const },
    })

    test('a refusal is never retried, even after the list is trusted again', async () => {
      env = await placementRequest([answer])
      for (const [, message] of TRUST_REFUSALS) {
        const draft = retryDraft(message)
        await env.host.fire('retry', draft)
        expect(draft.decision as unknown).toEqual({ retry: false })
      }
      expect(env.accountFor).not.toHaveBeenCalled()
    })

    test('a provider failure retried after a withdrawal goes straight to the refusal', async () => {
      env = await placementRequest([answer, answer])
      await env.send()
      trust.set('withdrawn')
      const planned = retryDraft('Provider request failed')
      await env.host.fire('retry', planned)
      // The host's own delay could be long, and nothing will be sent after it.
      expect(planned.decision).toEqual({ retry: true, delay: 0 })
      const final = retryDraft('Provider request failed', false)
      await env.host.fire('retry', final)
      expect(final.decision).toEqual({ retry: false })
      expect(env.accountFor).toHaveBeenCalledTimes(1)
      expect(await errorOf(env.send())).toBeInstanceOf(CatalogTrustRefusal)
    })
  })
})
