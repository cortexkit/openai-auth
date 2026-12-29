import { afterEach, expect, mock, test } from 'bun:test'
import {
  fixture,
  restoreRoutingAccessor,
  routingKey,
} from './fixtures/opencode2-routing'

afterEach(restoreRoutingAccessor)

const pick = (account: 'a' | 'b', paid = false) => ({
  account_id: `account-${account}`,
  ...(paid ? { paid_credits: true } : {}),
})

test('main steps place once per turn until the choice, model or paid credits require another question', async () => {
  let choice = 'normal-speed'
  const accountChoice = mock(() => choice)
  const offers = [pick('a'), pick('b'), pick('b', true), pick('a')]
  const accountFor = mock(async (_ask: unknown) => offers.shift())
  Reflect.set(globalThis, routingKey, () => ({
    account_choice: accountChoice,
    accountFor,
  }))
  const env = fixture()
  const { adapter } = env.openai
  try {
    env.openai.beginTurn(env.request.sessionID)
    expect(await adapter.chooseAccount(env.request)).toBe('vault:a')
    expect(await adapter.chooseAccount(env.request)).toBe('vault:a')
    expect(accountFor).toHaveBeenCalledTimes(1)

    choice = 'fast'
    const reads = accountChoice.mock.calls.length
    expect(
      await adapter.chooseAccount({
        ...env.request,
        pinnedAccountId: 'vault:a',
      }),
    ).toBe('vault:a')
    for (const kind of ['title', 'compaction', 'generate'] as const) {
      expect(await adapter.chooseAccount({ ...env.request, kind })).toBe(
        'vault:a',
      )
    }
    expect(accountChoice).toHaveBeenCalledTimes(reads)
    expect(accountFor).toHaveBeenCalledTimes(1)
    expect(await adapter.chooseAccount(env.request)).toBe('vault:b')
    expect(await adapter.chooseAccount(env.request)).toBe('vault:b')
    expect(accountFor).toHaveBeenCalledTimes(2)

    const newModel = { ...env.request, modelID: 'gpt-6.1-sol' }
    expect(await adapter.chooseAccount(newModel)).toBe('vault:b')
    expect(accountFor).toHaveBeenCalledTimes(3)
    expect(await adapter.chooseAccount(newModel)).toBe('vault:a')
    expect(await adapter.chooseAccount(newModel)).toBe('vault:a')
    expect(accountFor).toHaveBeenCalledTimes(4)

    const asks = accountFor.mock.calls.map(([ask]) => ask)
    expect(asks).toMatchObject([
      { step: 'main', modelId: env.request.modelID },
      {
        step: 'main',
        modelId: env.request.modelID,
        warm_credential: 'credential-a',
      },
      {
        step: 'main',
        modelId: newModel.modelID,
        warm_credential: 'credential-b',
      },
      {
        step: 'main',
        modelId: newModel.modelID,
        warm_credential: 'credential-b',
      },
    ])
    expect(
      new Set(asks.map((ask) => (ask as { request_id: string }).request_id))
        .size,
    ).toBe(4)

    offers.push(pick('a'))
    env.openai.beginTurn(env.request.sessionID)
    expect(await adapter.chooseAccount(newModel)).toBe('vault:a')
    expect(accountFor).toHaveBeenCalledTimes(5)
  } finally {
    env.openai.dispose()
  }
})

test.each(['refused', 'unanswered', 'aborted', 'unauthorized'] as const)(
  'a changed main step that is %s asks again at the next step',
  async (outcome) => {
    const abort = new AbortController()
    let choice = 'normal-speed'
    const accountFor = mock(async () => {
      switch (accountFor.mock.calls.length) {
        case 1:
          return pick('a')
        case 2:
          if (outcome === 'refused')
            return { refused: { code: 'account_selection_final' } }
          if (outcome === 'unanswered') return null
          if (outcome === 'aborted') abort.abort()
      }
      return pick('b')
    })
    Reflect.set(globalThis, routingKey, () => ({
      account_choice: () => choice,
      accountFor,
    }))
    const env = fixture()
    const { adapter } = env.openai
    try {
      env.openai.beginTurn(env.request.sessionID)
      expect(await adapter.chooseAccount(env.request)).toBe('vault:a')
      choice = 'fast'
      if (outcome === 'unauthorized') env.refused.add('vault:b')
      const step = adapter.chooseAccount({
        ...env.request,
        signal: abort.signal,
      })
      if (outcome === 'unanswered') expect(await step).toBe('vault:a')
      else if (outcome === 'refused') {
        await expect(step).rejects.toMatchObject({
          kind: 'no-account',
          message:
            'Thalamus routing declined this request, so it was not sent.',
        })
      } else if (outcome === 'aborted') {
        await expect(step).rejects.toMatchObject({ name: 'AbortError' })
      } else await expect(step).rejects.toMatchObject({ kind: 'no-account' })
      expect(accountFor).toHaveBeenCalledTimes(2)
      expect(env.openai.activeAccount(env.request.sessionID)).toBe('vault:a')

      env.refused.clear()
      expect(await adapter.chooseAccount(env.request)).toBe('vault:b')
      expect(await adapter.chooseAccount(env.request)).toBe('vault:b')
      expect(accountFor).toHaveBeenCalledTimes(3)
    } finally {
      env.openai.dispose()
    }
  },
)

test('a main question remembers the choice read before its answer', async () => {
  let choice = 'normal-speed'
  const accountFor = mock(async () => {
    if (accountFor.mock.calls.length === 1) {
      choice = 'fast'
      return pick('a')
    }
    return pick('b')
  })
  Reflect.set(globalThis, routingKey, () => ({
    account_choice: () => choice,
    accountFor,
  }))
  const env = fixture()
  try {
    expect(await env.openai.adapter.chooseAccount(env.request)).toBe('vault:a')
    expect(await env.openai.adapter.chooseAccount(env.request)).toBe('vault:b')
    expect(accountFor).toHaveBeenCalledTimes(2)
  } finally {
    env.openai.dispose()
  }
})

test('missing or invalid account choice leaves the legacy questions byte for byte', async () => {
  const questions = async (choice?: () => unknown) => {
    const accountFor = mock(async (_ask: Record<string, unknown>) =>
      pick('a', true),
    )
    Reflect.set(globalThis, routingKey, () => ({
      ...(choice && { account_choice: choice }),
      accountFor,
    }))
    const env = fixture()
    try {
      for (let turn = 0; turn < 2; turn++) {
        env.openai.beginTurn(env.request.sessionID)
        expect(await env.openai.adapter.chooseAccount(env.request)).toBe(
          'vault:a',
        )
        expect(
          await env.openai.adapter.chooseAccount({
            ...env.request,
            modelID: 'gpt-6.1-sol',
          }),
        ).toBe('vault:a')
      }
      expect(accountFor).toHaveBeenCalledTimes(2)
      return accountFor.mock.calls.map(([ask]) => {
        expect(ask).not.toHaveProperty('step')
        expect(ask.request_id).toEqual(expect.any(String))
        return JSON.stringify({ ...ask, request_id: '<fresh id>' })
      })
    } finally {
      env.openai.dispose()
    }
  }
  const legacy = await questions()
  for (const value of [
    undefined,
    null,
    '',
    'x'.repeat(257),
    3,
    Promise.resolve('fast'),
  ]) {
    expect(await questions(() => value)).toEqual(legacy)
  }
  expect(
    await questions(() => {
      throw new Error('choice unavailable')
    }),
  ).toEqual(legacy)
})
