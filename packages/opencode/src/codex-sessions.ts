// The on-disk record of each host session's Codex thread id, and on OpenCode 1
// of its pinned reasoning effort too. Both hosts keep the thread id so a
// session's prompt cache key survives a server restart. OpenCode 1 also saves
// `pinnedEffort` and `effortUpdates` beside `threadID`: each update is only an
// input index, a 16-character hash and an effort name, never message text.
// Without them a restart drops the pin, and changing request-level effort
// makes the backend read the whole conversation without its prompt cache.
// The file version stays 1, so an older plugin reads `threadID` and ignores
// the extra fields. A turn id is still minted fresh on load, and no token or
// account is ever written here.
//
// OpenCode 1 and OpenCode 2 use separate files in the same runtime folder
// (`openai-auth-sessions.json` and `openai-auth-sessions-opencode2.json`), so
// neither host's writer can overwrite the other's sessions. OpenCode 2's file
// holds thread ids only: OpenCode 2 keeps effort changes in its own history.
// Both writers hold the file's `sessions` lock while they write, which is also
// what the one-time move of the runtime files (`core/runtime-layout.ts`) takes.

import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { dirname } from 'node:path'
import {
  acquireRefreshFileLock,
  type RefreshFileLock,
} from '@cortexkit/common-auth/fs'
import {
  type CodexSessionMetadata,
  isRecord,
  uuidV7,
} from '@cortexkit/openai-auth-core/internal'

/** The lock every writer of a sessions file holds, named after that file. */
export const CODEX_SESSIONS_LOCK_NAME = 'sessions'
/**
 * Longer than any save holds the lock: OpenCode 2 re-reads the file, and
 * either host writes a small temporary file and renames it into place.
 */
export const CODEX_SESSIONS_LOCK_TTL_MS = 10_000
/** A save gives up after this long and leaves its changes for the next one. */
export const CODEX_SESSIONS_LOCK_WAIT_MS = 5_000
const LOCK_RETRY_MS = 25

/** The file's `sessions` lock, or null when it stayed held for `waitMs`. */
export async function acquireCodexSessionsLock(
  path: string,
  waitMs: number = CODEX_SESSIONS_LOCK_WAIT_MS,
): Promise<RefreshFileLock | null> {
  const deadline = performance.now() + waitMs
  for (;;) {
    const lock = await acquireRefreshFileLock({
      name: CODEX_SESSIONS_LOCK_NAME,
      path,
      ttlMs: CODEX_SESSIONS_LOCK_TTL_MS,
    })
    if (lock || performance.now() >= deadline) return lock
    await new Promise((done) => setTimeout(done, LOCK_RETRY_MS))
  }
}

type SavedEffortUpdate = {
  anchor: number
  fingerprint: string
  effort: string
}

interface PersistedSessionEntry {
  threadID: string
  pinnedEffort?: string
  effortUpdates?: SavedEffortUpdate[]
}

interface PersistedCodexSessions {
  version?: number
  sessions?: Record<string, PersistedSessionEntry>
}

function readPersistedSessions(path: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
  if (!isRecord(parsed) || !isRecord(parsed.sessions)) return {}
  return parsed.sessions
}

/**
 * Reads the thread id saved for each host session. Entries without a string
 * thread id are skipped, and effort fields beside them are ignored. Throws
 * when the file is missing or is not JSON.
 */
export function readCodexSessionThreads(path: string): Map<string, string> {
  const threads = new Map<string, string>()
  for (const [sessionID, state] of Object.entries(
    readPersistedSessions(path),
  )) {
    if (!isRecord(state) || typeof state.threadID !== 'string') continue
    threads.set(sessionID, state.threadID)
  }
  return threads
}

function isSavedEffortUpdate(value: unknown): value is SavedEffortUpdate {
  return (
    isRecord(value) &&
    typeof value.anchor === 'number' &&
    Number.isInteger(value.anchor) &&
    value.anchor >= 0 &&
    typeof value.fingerprint === 'string' &&
    typeof value.effort === 'string'
  )
}

/**
 * The effort pin and updates saved beside a session's thread id. A thread-only
 * entry restores nothing. When effort fields are present but malformed, only
 * they are dropped: the session keeps its thread id and pins again on its next
 * primary request.
 */
function readSavedEffort(
  state: Record<string, unknown>,
): { pinnedEffort: string; effortUpdates: SavedEffortUpdate[] } | undefined {
  if (state.pinnedEffort === undefined && state.effortUpdates === undefined)
    return undefined
  const pinnedEffort = state.pinnedEffort
  const updates = state.effortUpdates
  if (
    typeof pinnedEffort !== 'string' ||
    pinnedEffort.length === 0 ||
    !Array.isArray(updates) ||
    !updates.every(isSavedEffortUpdate)
  )
    return undefined
  return {
    pinnedEffort,
    // Keep only the three known fields from each update, in case a hand-edited
    // entry carried more; rebuilding them also never shares mutable objects.
    effortUpdates: updates.map(({ anchor, fingerprint, effort }) => ({
      anchor,
      fingerprint,
      effort,
    })),
  }
}

/**
 * Loads the saved sessions with a freshly minted turn id each, restoring each
 * session's valid saved effort pin and updates when present. A missing or
 * malformed file loads as no sessions. OpenCode 2's file holds only thread
 * ids, so its loaded sessions carry no effort state.
 */
export function loadCodexSessions(
  path: string,
  mint: () => string = uuidV7,
): Map<string, CodexSessionMetadata> {
  const sessions = new Map<string, CodexSessionMetadata>()
  let saved: Record<string, unknown>
  try {
    saved = readPersistedSessions(path)
  } catch {
    // Missing or malformed state should not break auth.
    return sessions
  }
  for (const [sessionID, state] of Object.entries(saved)) {
    if (!isRecord(state) || typeof state.threadID !== 'string') continue
    const threadID = state.threadID
    const metadata: CodexSessionMetadata = {
      threadID,
      turnID: mint(),
      windowID: `${threadID}:0`,
    }
    const effort = readSavedEffort(state)
    if (effort) {
      metadata.pinnedEffort = effort.pinnedEffort
      metadata.effortUpdates = effort.effortUpdates
    }
    sessions.set(sessionID, metadata)
  }
  return sessions
}

// Real Codex mints the session/thread id (which becomes prompt_cache_key,
// session-id, thread-id, x-client-request-id, window_id) as a UUIDv7 — a
// time-ordered id whose first 48 bits are the unix-ms timestamp. crypto.randomUUID()
// only produces UUIDv4 (uniform random). OpenAI's prompt_cache_key is a routing
// hint; matching Codex's v7 shape exactly removes the only remaining wire-level
// difference from the Codex client when probing prompt-cache routing behavior.

/**
 * The session's metadata, minting a new thread id and starting a background
 * save for a session not in the map yet. `persist` is called without awaiting
 * it, so a request never waits for the write.
 */
export function getCodexSessionMetadata(
  sessions: Map<string, CodexSessionMetadata>,
  sessionID: string,
  persist?: () => void,
): CodexSessionMetadata {
  const existing = sessions.get(sessionID)
  if (existing) return existing
  const threadID = uuidV7()
  const next: CodexSessionMetadata = {
    threadID,
    turnID: uuidV7(),
    windowID: `${threadID}:0`,
  }
  sessions.set(sessionID, next)
  persist?.()
  return next
}

/**
 * Only the persisted effort state of a session, as a comparable string for
 * telling whether a request changed it. Turn ids and recorded input are left
 * out, so an unchanged request has the same snapshot before and after it.
 */
export function codexEffortSnapshot(
  metadata: CodexSessionMetadata | undefined,
): string | undefined {
  if (!metadata) return undefined
  return JSON.stringify([
    metadata.pinnedEffort ?? null,
    metadata.effortUpdates ?? null,
  ])
}

function writeCodexSessionEntries(
  path: string,
  entries: Record<string, PersistedSessionEntry>,
): void {
  const tmp = `${path}.tmp-${process.pid}`
  mkdirSync(dirname(path), { recursive: true })
  const payload: PersistedCodexSessions = {
    version: 1,
    sessions: entries,
  }
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  })
  // The mode above applies only when the file is created; a leftover from a
  // crashed save keeps its own.
  chmodSync(tmp, 0o600)
  renameSync(tmp, path)
}

/**
 * Replaces the file with exactly these thread ids, through a temporary file
 * and a rename so a reader never sees a partial write. The file is owner-only
 * (0600). The caller holds the file's `sessions` lock. Throws on failure.
 */
export function writeCodexSessionThreads(
  path: string,
  threads: Iterable<readonly [string, string]>,
): void {
  writeCodexSessionEntries(
    path,
    Object.fromEntries(
      [...threads].map(([sessionID, threadID]) => [sessionID, { threadID }]),
    ),
  )
}

// OpenCode 1's saves to one file run one at a time in this process.
const saving = new Map<string, Promise<void>>()

/**
 * Resolves once every save to `path` started so far has finished (saves never
 * reject). The plugin's dispose waits on it, so a session minted or updated
 * just before a restart keeps its thread id and effort state instead of losing
 * them to a save still in flight.
 */
export function codexSessionsSettled(path: string): Promise<void> {
  return saving.get(path) ?? Promise.resolve()
}

function effortFieldsForSave(state: CodexSessionMetadata): {
  pinnedEffort?: string
  effortUpdates?: SavedEffortUpdate[]
} {
  if (typeof state.pinnedEffort !== 'string' || state.pinnedEffort.length === 0)
    return {}
  return {
    pinnedEffort: state.pinnedEffort,
    effortUpdates: (state.effortUpdates ?? []).map((update) => ({
      anchor: update.anchor,
      fingerprint: update.fingerprint,
      effort: update.effort,
    })),
  }
}

/**
 * OpenCode 1's writer: writes every session in the map under the file's
 * `sessions` lock — its thread id, plus `pinnedEffort` and `effortUpdates`
 * when the session has a pin, still under `version` 1. OpenCode 2 saves
 * through `writeCodexSessionThreads` instead, so its file stays thread ids
 * only. Saves to one file run one after another; a lock that stays held or a
 * failed write is ignored, and the next save writes the whole map again.
 */
export function saveCodexSessions(
  path: string,
  sessions: Map<string, CodexSessionMetadata>,
): Promise<void> {
  const previous = saving.get(path) ?? Promise.resolve()
  const next = previous.then(async () => {
    let lock: RefreshFileLock | null = null
    try {
      mkdirSync(dirname(path), { recursive: true })
      lock = await acquireCodexSessionsLock(path)
      if (!lock) return
      writeCodexSessionEntries(
        path,
        Object.fromEntries(
          [...sessions.entries()].map(([sessionID, state]) => [
            sessionID,
            { threadID: state.threadID, ...effortFieldsForSave(state) },
          ]),
        ),
      )
    } catch {
      // State persistence only improves cache continuity; never fail a request.
    } finally {
      await lock?.release().catch(() => {})
    }
  })
  saving.set(path, next)
  void next.then(() => {
    if (saving.get(path) === next) saving.delete(path)
  })
  return next
}
