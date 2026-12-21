import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CATALOG_TRUST_REFUSED_MESSAGE,
  CatalogTrustRefusal,
  createCatalogTrustCheck,
} from '@cortexkit/common-auth/catalog-trust'
import { createCacheKeepManager } from '../cachekeep'
import {
  assertCatalogTrusted,
  catalogTrustEnabled,
  isCatalogTrustRefusalText,
  setCatalogTrustCheckForTest,
} from '../catalog-trust'
import { flushForTest, initLogger, resetLoggerForTest } from '../logger'
import { redactCredentialError } from '../util/credential-redaction'
import { installCatalogTrust, TRUST_REFUSALS } from './fixtures/catalog-trust'

let logDir: string
let logFile: string
let trust: ReturnType<typeof installCatalogTrust> | undefined

beforeEach(() => {
  logDir = mkdtempSync(join(tmpdir(), 'catalog-trust-log-'))
  logFile = join(logDir, 'test.log')
  initLogger({ file: logFile, level: 'info' })
})

afterEach(async () => {
  trust?.restore()
  trust = undefined
  await flushForTest()
  resetLoggerForTest()
  rmSync(logDir, { recursive: true, force: true })
})

test('without a trust file path the check is off and reads nothing', async () => {
  let reads = 0
  try {
    setCatalogTrustCheckForTest(
      createCatalogTrustCheck({
        env: { CORTEXKIT_MODEL_FACTS_TRUST_ID: 'unused' },
        readFile: async () => {
          reads++
          return ''
        },
      }),
    )
    expect(catalogTrustEnabled()).toBe(false)
    await assertCatalogTrusted()
    expect(reads).toBe(0)
  } finally {
    setCatalogTrustCheckForTest(createCatalogTrustCheck({ env: {} }))
  }
})

test('a refusal keeps its type through credential redaction', async () => {
  trust = installCatalogTrust()
  await assertCatalogTrusted()
  for (const [state, message] of TRUST_REFUSALS) {
    trust.set(state)
    const error = await assertCatalogTrusted().catch((error) => error)
    expect(error).toBeInstanceOf(CatalogTrustRefusal)
    expect(error.message).toBe(message)
    expect(isCatalogTrustRefusalText(`Error: ${error.message}`)).toBe(true)
    expect(redactCredentialError(error, 'token')).toBe(error)
  }
  expect(isCatalogTrustRefusalText('Provider request failed')).toBe(false)
})

test('without a launch id only a withdrawn list refuses', async () => {
  trust = installCatalogTrust({ launchId: false })
  for (const state of ['changed', 'missing'] as const) {
    trust.set(state)
    await assertCatalogTrusted()
  }
  trust.set('withdrawn')
  await expect(assertCatalogTrusted()).rejects.toThrow(
    CATALOG_TRUST_REFUSED_MESSAGE,
  )
})

test('logs one info line per change of refusal reason, without the path or id', async () => {
  trust = installCatalogTrust()
  const refused = () => assertCatalogTrusted().catch(() => {})
  for (const state of [
    'withdrawn',
    'withdrawn',
    'changed',
    'verified',
    'changed',
    'missing',
  ] as const) {
    trust.set(state)
    await refused()
    await refused()
  }
  await flushForTest()
  const log = readFileSync(logFile, 'utf8')
  const lines = log.split('\n').filter((line) => line.includes('refused'))
  expect(
    lines.map((line) => /withdrawn|changed|unchecked/.exec(line)?.[0]),
  ).toEqual(['withdrawn', 'changed', 'changed', 'unchecked'])
  expect(log).not.toContain(trust.file)
  expect(log).not.toContain('list-at-launch')
})

test('keep-warm skips an untrusted replay at debug level without reading a credential', async () => {
  trust = installCatalogTrust()
  let now = 1_800_000_000_000
  let tokens = 0
  let sends = 0
  const logged: string[] = []
  const manager = createCacheKeepManager({
    codexResponsesUrl: 'https://codex.invalid/responses',
    getMainToken: async () => {
      tokens++
      return 'token'
    },
    refreshFallback: async () => {
      throw new Error('Unexpected account')
    },
    fetchImpl: Object.assign(
      async () => {
        sends++
        return Response.json({})
      },
      { preconnect() {} },
    ),
    vault: {
      owns: (id) => id === 'vault',
      authority: async () => 'vault',
      reportUsage() {},
      send: async () => {
        tokens++
        return undefined
      },
    },
    logger: {
      debug: (message) => logged.push(`debug ${message}`),
      warn: (message) => logged.push(`warn ${message}`),
    },
    now: () => now,
    ttlMs: 300_000,
    leadMs: 75_000,
  })
  try {
    for (const accountId of ['main', 'vault'])
      manager.track({
        sessionKey: accountId,
        accountId,
        bodyText: '{"model":"gpt-5.4"}',
        meta: { replayHeaders: {} },
      })
    trust.set('withdrawn')
    now += 226_000
    await manager.tick()
    expect({ tokens, sends }).toEqual({ tokens: 0, sends: 0 })
    expect(manager.status().targets).toEqual([])
    expect(
      logged.filter((line) => line.includes('model list is not trusted')),
    ).toHaveLength(2)
    expect(logged.filter((line) => line.startsWith('warn'))).toEqual([])
    await flushForTest()
    expect(readFileSync(logFile, { encoding: 'utf8', flag: 'a+' })).toBe('')
  } finally {
    manager.stop()
  }
})
