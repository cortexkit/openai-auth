import { afterEach, expect, test } from 'bun:test'
import {
  type CodexSessionMetadata,
  prepareCodexRequest,
} from '../codex-request'
import { installJsonProbe, largeRequest, MIB } from './fixtures/request-cpu'

let probe: ReturnType<typeof installJsonProbe> | undefined
afterEach(() => {
  probe?.restore()
  probe = undefined
})

test('HTTP shaping parses and stringifies once without round-tripping unchanged large history', async () => {
  const first = largeRequest('http', 'next A')
  const second = largeRequest('http', 'next B')
  expect([first.length, second.length]).toEqual([4 * MIB, 4 * MIB])
  const session: CodexSessionMetadata = {
    threadID: 'thread',
    windowID: 'thread:0',
    turnID: '',
  }
  let turns = 0
  const runtime = { now: () => 1_000, uuid: () => `turn-${++turns}` }
  const shape = (body: string) =>
    prepareCodexRequest({
      init: { body },
      headers: new Headers(),
      metadata: session,
      runtime,
      installationID: 'request-cpu-fixture',
      websocket: false,
      responsesLite: false,
    })
  shape(first)
  const firstTurn = session.turnID

  probe = installJsonProbe()
  const { calls, value } = await probe.measure(() => shape(second))

  expect(session.turnID).not.toBe(firstTurn)
  const sent = value.init?.body
  if (typeof sent !== 'string') throw new Error('Expected a shaped HTTP body')
  // No other large calls: per-item canonicalization used to parse and
  // stringify each large history item in both the old and the new input.
  expect(calls).toEqual([
    {
      operation: 'parse',
      length: second.length,
      request: true,
      arrayItems: undefined,
    },
    {
      operation: 'stringify',
      length: sent.length,
      request: true,
      arrayItems: undefined,
    },
  ])
})
