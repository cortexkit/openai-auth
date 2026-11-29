import { afterEach, expect, test } from 'bun:test'
import {
  type CodexSessionMetadata,
  updateHttpTurnMetadata,
} from '../codex-request'
import { installJsonProbe, largeRequest, MIB } from './fixtures/request-cpu'

let probe: ReturnType<typeof installJsonProbe> | undefined
afterEach(() => {
  probe?.restore()
  probe = undefined
})

test('HTTP turn tracking does not round-trip unchanged large history on the second request', async () => {
  const first = largeRequest('http', 'next A')
  const second = largeRequest('http', 'next B')
  expect([first.length, second.length]).toEqual([4 * MIB, 4 * MIB])
  const firstBody = JSON.parse(first)
  const secondBody = JSON.parse(second)
  const session: CodexSessionMetadata = {
    threadID: 'thread',
    windowID: 'thread:0',
    turnID: '',
  }
  let turns = 0
  const runtime = { now: () => 1_000, uuid: () => `turn-${++turns}` }
  updateHttpTurnMetadata(session, firstBody, runtime)
  const firstTurn = session.turnID

  probe = installJsonProbe()
  const { calls } = await probe.measure(() =>
    updateHttpTurnMetadata(session, secondBody, runtime),
  )

  expect(session.turnID).not.toBe(firstTurn)
  expect({
    parses: calls.filter(({ operation }) => operation === 'parse').length,
    stringifies: calls.filter(({ operation }) => operation === 'stringify')
      .length,
  }).toEqual({ parses: 0, stringifies: 0 })
})
