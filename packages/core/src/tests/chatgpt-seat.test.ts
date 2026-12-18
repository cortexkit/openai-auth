// Two people with seats in one ChatGPT workspace are two accounts. These tests
// cover how a seat is read from a token, how an identity saved before seats
// were recorded still matches its seat, and that OpenAI keeps receiving the
// workspace id in its `chatgpt-account-id` header.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { quotaCodec } from '@cortexkit/common-auth/quota'
import type { StickyPin } from '@cortexkit/common-auth/routing'
import { openPoolStore, type PoolStore } from '@cortexkit/common-auth/store'
import { buildKeepwarmRequest } from '../cachekeep'
import {
  chatgptSeatRestampTarget,
  restampChatgptSeat,
} from '../chatgpt-seat-restamp'
import { applyCodexClientHeaders } from '../codex-request'
import { loginAddInput, withAccountRules } from '../commands'
import { poolLimitsBinding } from '../limit-identity'
import {
  chatgptRowIdentity,
  chatgptWorkspaceOf,
  extractAccountId,
  extractChatgptSeat,
  extractChatgptSeatFromClaims,
  type IngestAccount,
  sameChatgptAccount,
} from '../oauth'
import { observationFromSnapshot } from '../pool-quota'
import { placeStickyPin } from '../pool-session-pins'
import { whamUsageFn } from '../provider'

const AUTH = 'https://api.openai.com/auth'

function jwt(claims: Record<string, unknown>): string {
  return `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`
}

/** An access token of `person` in `workspace`, shaped like OpenAI's. */
function seatToken(person: string, workspace: string, nonce = 'n'): string {
  return jwt({
    nonce,
    [AUTH]: {
      chatgpt_account_id: workspace,
      chatgpt_user_id: person,
      chatgpt_account_user_id: `${person}__${workspace}`,
    },
  })
}

describe('reading a ChatGPT seat', () => {
  test("prefers OpenAI's chatgpt_account_user_id", () => {
    expect(
      extractChatgptSeatFromClaims({
        [AUTH]: {
          chatgpt_account_id: 'ws',
          chatgpt_user_id: 'user-x',
          chatgpt_account_user_id: 'user-a__ws',
        },
      }),
    ).toBe('user-a__ws')
  })

  test('builds the seat from chatgpt_user_id, or user_id, and the workspace', () => {
    expect(
      extractChatgptSeatFromClaims({
        [AUTH]: { chatgpt_account_id: 'ws', chatgpt_user_id: 'user-a' },
      }),
    ).toBe('user-a__ws')
    expect(
      extractChatgptSeatFromClaims({
        [AUTH]: { chatgpt_account_id: 'ws', user_id: 'user-b' },
      }),
    ).toBe('user-b__ws')
    expect(
      extractChatgptSeatFromClaims({
        [AUTH]: { chatgpt_account_id: 'ws', chatgpt_account_user_id: '' },
      }),
    ).toBe('ws')
  })

  test('distrusts a seat id that disagrees with the workspace of its own token', () => {
    // The seat names another workspace: compose from the person and the
    // token's own chatgpt_account_id instead.
    const disagreeing = {
      [AUTH]: {
        chatgpt_account_id: 'ws',
        chatgpt_user_id: 'user-a',
        chatgpt_account_user_id: 'user-a__other-ws',
      },
    }
    expect(extractChatgptSeatFromClaims(disagreeing)).toBe('user-a__ws')
    // With no person to compose from, the workspace id alone.
    expect(
      extractChatgptSeatFromClaims({
        [AUTH]: {
          chatgpt_account_id: 'ws',
          chatgpt_account_user_id: 'user-a__other-ws',
        },
      }),
    ).toBe('ws')
    // A seat id without a person part is not a seat.
    expect(
      extractChatgptSeatFromClaims({
        [AUTH]: { chatgpt_account_id: 'ws', chatgpt_account_user_id: 'ws' },
      }),
    ).toBe('ws')
    // The header sent for such a sign-in is the token's own workspace id.
    const seat = extractChatgptSeat({
      id_token: '',
      access_token: jwt(disagreeing),
      refresh_token: 'r',
    })
    expect(chatgptWorkspaceOf(seat)).toBe('ws')
    const headers = new Headers()
    applyCodexClientHeaders({ headers, accountId: seat })
    expect(headers.get('chatgpt-account-id')).toBe('ws')
  })

  test('falls back to the workspace id alone, as before', () => {
    expect(
      extractChatgptSeatFromClaims({ [AUTH]: { chatgpt_account_id: 'ws' } }),
    ).toBe('ws')
    expect(extractChatgptSeatFromClaims({ chatgpt_account_id: 'top' })).toBe(
      'top',
    )
    expect(extractChatgptSeatFromClaims({})).toBeUndefined()
  })

  test('takes the person from whichever token names it', () => {
    const tokens = {
      id_token: jwt({ chatgpt_account_id: 'ws' }),
      access_token: seatToken('user-a', 'ws'),
      refresh_token: 'r',
    }
    expect(extractChatgptSeat(tokens)).toBe('user-a__ws')
    // The workspace id the header carries does not change.
    expect(extractAccountId(tokens)).toBe('ws')
    expect(
      extractChatgptSeat({
        id_token: '',
        access_token: jwt({ [AUTH]: { chatgpt_account_id: 'ws' } }),
        refresh_token: 'r',
      }),
    ).toBe('ws')
  })

  test('recovers the workspace id from a seat', () => {
    expect(chatgptWorkspaceOf('user-a__ws')).toBe('ws')
    expect(chatgptWorkspaceOf('ws')).toBe('ws')
    expect(chatgptWorkspaceOf(undefined)).toBeUndefined()
  })
})

describe('sameChatgptAccount', () => {
  test.each([
    ['equal seats', 'user-a__ws', 'user-a__ws', true],
    ['equal workspace ids', 'ws', 'ws', true],
    ['recorded workspace id, observed seat', 'ws', 'user-a__ws', true],
    ['recorded seat, observed workspace id', 'user-a__ws', 'ws', true],
    ['two different people', 'user-a__ws', 'user-b__ws', false],
    ['different workspaces, both seats', 'user-a__ws1', 'user-a__ws2', false],
    ['different workspaces, person missing', 'ws1', 'user-a__ws2', false],
    ['different workspace ids', 'ws1', 'ws2', false],
  ] as const)('%s', (_name, recorded, observed, expected) => {
    expect(sameChatgptAccount(recorded, observed)).toBe(expected)
  })
})

describe('a row saved with only its workspace id', () => {
  test('counts as the seat its own token names', () => {
    const row = (access: string) => ({
      identity: 'ws',
      credential: { type: 'oauth', access },
    })
    expect(chatgptRowIdentity(row(seatToken('user-a', 'ws')))).toBe(
      'user-a__ws',
    )
    // A token of another workspace, or none, leaves the recorded identity.
    expect(chatgptRowIdentity(row(seatToken('user-a', 'other')))).toBe('ws')
    expect(chatgptRowIdentity(row('not-a-jwt'))).toBe('ws')
    expect(
      chatgptRowIdentity({
        identity: 'user-a__ws',
        credential: { type: 'oauth', access: seatToken('user-b', 'ws') },
      }),
    ).toBe('user-a__ws')
  })

  test('is restamped only to a seat of its own workspace', () => {
    expect(chatgptSeatRestampTarget('ws', seatToken('user-a', 'ws'))).toBe(
      'user-a__ws',
    )
    expect(
      chatgptSeatRestampTarget('ws', seatToken('user-a', 'other')),
    ).toBeUndefined()
    expect(
      chatgptSeatRestampTarget('user-a__ws', seatToken('user-a', 'ws')),
    ).toBeUndefined()
    expect(
      chatgptSeatRestampTarget(
        'ws',
        jwt({ [AUTH]: { chatgpt_account_id: 'ws' } }),
      ),
    ).toBeUndefined()
  })
})

describe('the chatgpt-account-id header stays the workspace id', () => {
  test('on a Codex request', () => {
    const seat = new Headers()
    applyCodexClientHeaders({ headers: seat, accountId: 'user-a__ws' })
    const workspace = new Headers()
    applyCodexClientHeaders({ headers: workspace, accountId: 'ws' })
    expect([...seat]).toEqual([...workspace])
    expect(seat.get('chatgpt-account-id')).toBe('ws')
  })

  test('on a keep-warm replay', () => {
    const request = (identity: string) =>
      buildKeepwarmRequest({
        body: '{}',
        replayHeaders: {},
        credential: { token: 'token', identity },
        signal: new AbortController().signal,
      })
    const seat = new Headers(request('user-a__ws').headers)
    expect([...seat]).toEqual([...new Headers(request('ws').headers)])
    expect(seat.get('chatgpt-account-id')).toBe('ws')
  })

  test('on a quota poll', async () => {
    const sent: Headers[] = []
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      sent.push(new Headers(init?.headers))
      return Response.json({})
    }) as typeof fetch
    for (const accountId of ['user-a__ws', 'ws'])
      await whamUsageFn({
        accessToken: 'token',
        fetchImpl,
        now: () => 0,
        accountId,
      }).catch(() => undefined)
    expect(sent).toHaveLength(2)
    expect([...(sent[0] ?? [])]).toEqual([...(sent[1] ?? [])])
    expect(sent[0]?.get('chatgpt-account-id')).toBe('ws')
  })
})

describe('sticky pins and limit marks per seat', () => {
  const place = (pin: StickyPin, current: string) => {
    const pins = new Map([['s', pin]])
    return placeStickyPin(
      pins,
      {
        sessionId: 's',
        requestBytes: 1,
        validPinnedAccountIds: ['row-1', 'row-2'],
        excludeAccountIds: [],
        quotaCheckedAtByAccount: {},
        wireAccountIdByAccount: { 'row-1': current, 'row-2': 'user-z__ws' },
        select: () => ({ accountId: 'row-2', source: 'weighted' }),
        persist: false,
      },
      () => {},
    )
  }

  test('a pin never follows its row to another person of the workspace', () => {
    const pin = { accountId: 'row-1', wireIdentity: 'user-a__ws' }
    expect(place(pin, 'user-a__ws')).toEqual({ accountId: 'row-1' })
    expect(place(pin, 'user-b__ws')).toEqual({ accountId: 'row-2' })
  })

  test('a pin recorded with the workspace id holds on its seat', () => {
    const pin = { accountId: 'row-1', wireIdentity: 'ws' }
    expect(place(pin, 'user-a__ws')).toEqual({ accountId: 'row-1' })
  })

  test('two seats keep separate limit marks', () => {
    const a = poolLimitsBinding('ns', {
      id: 'seat-a',
      credentialEpoch: 1,
      identity: 'user-a__ws',
    })
    const b = poolLimitsBinding('ns', {
      id: 'seat-b',
      credentialEpoch: 1,
      identity: 'user-b__ws',
    })
    expect(a?.account).not.toEqual(b?.account)
    expect(a?.identity).not.toBe(b?.identity)
  })
})

describe('the pool store', () => {
  let dir: string
  let store: PoolStore

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'oai-seats-'))
    const configPath = join(dir, 'openai-auth.json')
    const statePath = join(dir, 'openai-auth-state.json')
    writeFileSync(
      configPath,
      JSON.stringify({
        version: 1,
        accounts: [],
        commonAuthPool: { schemaVersion: 1, rows: {} },
      }),
    )
    writeFileSync(statePath, JSON.stringify({ version: 1, accounts: {} }))
    store = openPoolStore({
      provider: 'openai',
      configPath,
      statePath,
      quota: quotaCodec,
      sameAccount: sameChatgptAccount,
    })
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  const login = (person: string): IngestAccount => {
    const access = seatToken(person, 'ws', person)
    const accountId = extractChatgptSeat({
      id_token: '',
      access_token: access,
      refresh_token: `refresh-${person}`,
    })
    return {
      id: accountId ?? person,
      type: 'oauth',
      access,
      refresh: `refresh-${person}`,
      expires: Date.now() + 3_600_000,
      enabled: true,
      addedAt: 1,
      lastUsed: 1,
      ...(accountId ? { accountId } : {}),
    }
  }

  test('adds a second person of one workspace as its own enabled account', async () => {
    const rules = withAccountRules(store, {})
    await rules.add(loginAddInput(login('user-a')))
    const second = await rules.add(loginAddInput(login('user-b')))
    expect(second.outcome).toBe('added')
    const load = await store.read()
    if (load.status !== 'ready') throw new Error(load.status)
    expect(
      load.rows.map((row) => [row.identity, row.enabled, row.disabledReason]),
    ).toEqual([
      ['user-a__ws', true, undefined],
      ['user-b__ws', true, undefined],
    ])
    // Each keeps its own quota.
    const [a, b] = load.rows
    if (!a || !b) throw new Error('rows missing')
    await store.recordQuota(
      a.id,
      { credentialEpoch: a.credentialEpoch ?? 1, identity: 'user-a__ws' },
      observationFromSnapshot(
        {
          primary: {
            usedPercent: 90,
            windowMinutes: 300,
            checkedAt: Date.now(),
          },
        },
        Date.now(),
        true,
      ),
    )
    const after = await store.read()
    if (after.status !== 'ready') throw new Error(after.status)
    expect(after.rows.find((row) => row.id === a.id)?.quota).toBeDefined()
    expect(after.rows.find((row) => row.id === b.id)?.quota).toBeUndefined()
  })

  test('signs the same person in again onto their row', async () => {
    const rules = withAccountRules(store, {})
    await rules.add(loginAddInput(login('user-a')))
    const again = await rules.add(loginAddInput(login('user-a')))
    expect(again.outcome).toBe('rotated')
    const load = await store.read()
    if (load.status !== 'ready') throw new Error(load.status)
    expect(load.rows).toHaveLength(1)
  })

  test('restamps a workspace-only row after a refresh names the person', async () => {
    await store.add({
      id: 'work',
      credential: {
        type: 'oauth',
        access: 'old-access',
        refresh: 'old-refresh',
        expires: Date.now() - 1,
      },
      identity: 'ws',
    })
    const access = seatToken('user-a', 'ws', 'rotated')
    let epoch: number | undefined
    const outcome = await store.refresh('work', async (_credential, row) => {
      epoch = row.credentialEpoch
      return {
        access,
        refresh: 'new-refresh',
        expires: Date.now() + 3_600_000,
        identity: 'user-a__ws',
      }
    })
    expect(outcome.status).toBe('rotated')
    if (outcome.status !== 'rotated') return
    expect(outcome.identity).toBe('ws')
    const seat = await restampChatgptSeat(store, 'work', {
      recorded: outcome.identity,
      access,
      credentialEpoch: epoch,
    })
    expect(seat).toBe('user-a__ws')
    const load = await store.read()
    if (load.status !== 'ready') throw new Error(load.status)
    expect(load.rows).toHaveLength(1)
    const row = load.rows[0]
    expect(row?.id).toBe('work')
    expect(row?.identity).toBe('user-a__ws')
    expect(row?.enabled).toBe(true)
    expect(row?.credentialEpoch).toBe(epoch)
    expect(row?.credential).toMatchObject({ access, refresh: 'new-refresh' })
  })
})
