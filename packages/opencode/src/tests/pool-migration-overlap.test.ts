import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { opencode1ClientSlot, readOpencodeAuthMap } from '../core/host-slot.ts'
import {
  migrateToPool,
  POOL_MIGRATION_KEY,
  type PoolMigrationStep,
} from '../core/pool-migration.ts'
import {
  type Harness,
  harness,
  poolTokens,
  SHORT_LOCKS,
  seedLegacyInstall,
} from './fixtures/pool-migration-harness.ts'

let h: Harness
beforeEach(() => {
  h = harness()
})
afterEach(() => h.cleanup())

function pause() {
  const arrived = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()
  return {
    arrived: arrived.promise,
    release: released.resolve,
    async wait() {
      arrived.resolve()
      await released.promise
    },
  }
}

function expireTransferLeases() {
  for (const path of [
    `${h.authPath}.pool-slot-transfer.lock`,
    `${h.paths.configPath}.pool-migration.lock`,
    `${h.paths.configPath}.main-refresh.lock`,
  ]) {
    const lease = JSON.parse(readFileSync(path, 'utf8'))
    expect(lease.expiresAt).toBeGreaterThan(Date.now())
    // A missed renewal leaves the owner in place but the expiry in the past.
    writeFileSync(path, `${JSON.stringify({ ...lease, expiresAt: 0 })}\n`)
  }
}

const cases = [
  {
    pauseAt: 'after the adapter fence read',
    winnerPlaceholder: 'written',
    staleStep: 'placeholder-write',
    totalWrites: 1,
  },
  {
    pauseAt: 'inside the server write',
    winnerPlaceholder: 'written',
    staleStep: 'write-finished',
    // A pre-write fence cannot recall a write the adapter has already issued.
    totalWrites: 2,
  },
  {
    pauseAt: 'after the placeholder write',
    winnerPlaceholder: 'already-present',
    staleStep: 'write-finished',
    totalWrites: 1,
  },
] as const

describe('migration after losing the transfer leases', () => {
  for (const row of cases) {
    it(`stops the stale run held ${row.pauseAt}`, async () => {
      await seedLegacyInstall(h)
      const held = pause()
      const stepsA: PoolMigrationStep[] = []
      const stepsB: PoolMigrationStep[] = []
      const warningsA: (Record<string, unknown> | undefined)[] = []
      const slotA = opencode1ClientSlot({
        path: h.authPath,
        env: {},
        async readBeforeWrite(path, env) {
          const map = await readOpencodeAuthMap(path, env)
          if (row.pauseAt === 'after the adapter fence read') await held.wait()
          return map
        },
        async set(input) {
          if (row.pauseAt === 'inside the server write') await held.wait()
          return h.slot.set(input)
        },
      })
      const slotB = opencode1ClientSlot({
        path: h.authPath,
        env: {},
        set: (input) => h.slot.set(input),
      })
      const runA = migrateToPool(
        h.deps({
          ...SHORT_LOCKS,
          // A's leases stay live until the test explicitly expires them.
          legacyLocks: {
            ...SHORT_LOCKS.legacyLocks,
            mainRefreshTtlMs: 600_000,
            renew: false,
          },
          slot: slotA,
          log: { info() {}, warn: (_message, data) => warningsA.push(data) },
          async onStep(step) {
            stepsA.push(step)
            if (
              row.pauseAt === 'after the placeholder write' &&
              step === 'after-placeholder-write'
            )
              await held.wait()
          },
        }),
      )
      try {
        await Promise.race([
          held.arrived,
          runA.then((outcome) => {
            throw new Error(
              `Migration exited before the pause: ${outcome.status}`,
            )
          }),
        ])
        expireTransferLeases()
        const outcomeB = await migrateToPool(
          h.deps({
            ...SHORT_LOCKS,
            slot: slotB,
            onStep: (step) => {
              stepsB.push(step)
            },
          }),
        )
        expect(outcomeB).toMatchObject({
          status: 'completed',
          operation: 'resumed',
          placeholder: row.winnerPlaceholder,
        })
        expect(await h.placeholderWrites()).toBe(1)
      } finally {
        held.release()
        await runA
      }

      expect(await runA).toEqual({ status: 'lease-lost', step: row.staleStep })
      expect(warningsA).toEqual([
        expect.objectContaining({ step: row.staleStep }),
      ])
      expect(stepsA).not.toContain('after-record-clear')
      expect(
        stepsB.filter((step) => step === 'after-record-clear'),
      ).toHaveLength(1)
      const book = (await h.config())[POOL_MIGRATION_KEY]
      expect(book.pending).toBeUndefined()
      expect(book.migratedAt).toBeNumber()
      expect(await h.placeholderWrites()).toBe(row.totalWrites)
      expect((await h.rows()).map((entry) => entry.id).sort()).toEqual([
        'fb1',
        'key1',
        'main',
      ])
      expect(await poolTokens(h)).toEqual(['r-fb1', 'r-main'])
    })
  }
})
