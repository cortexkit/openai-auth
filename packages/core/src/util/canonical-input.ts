import { stableStringify } from './stable-json'

// The WebSocket pool keeps canonical text between sends only below these
// limits. Larger inputs still get an exact comparison without this cache.
const MAX_CACHED_ITEMS = 512
const MAX_CACHED_CHARS = 2 * 1024 * 1024

export interface CanonicalInput {
  texts: string[]
  // Detached JSON snapshots, never host objects: an in-place edit must not
  // change the baseline against which the next request is checked.
  snapshots: unknown[]
  retainable: boolean
}

type JsonCursor =
  | { left: unknown[]; right: unknown[]; index: number; length: number }
  | {
      left: Record<string, unknown>
      right: Record<string, unknown>
      index: number
      keys: string[]
    }

// Compare all JSON values to avoid sorting and serialization for unchanged items.
function sameJson(snapshot: unknown, value: unknown): boolean {
  const cursors: JsonCursor[] = []
  let left = snapshot
  let right = value
  for (;;) {
    if (typeof left === 'function' || typeof right === 'function') return false
    // A serialization hook can hide function-valued keys from its detached
    // snapshot. Keep objects and arrays with their own hook off the fast path.
    if (
      right !== null &&
      typeof right === 'object' &&
      Object.hasOwn(right, 'toJSON') &&
      typeof (right as { toJSON?: unknown }).toJSON === 'function'
    )
      return false
    // JSON.parse can produce non-finite numbers. JSON.stringify treats them as null.
    if (
      left !== right &&
      !(
        (left === null ||
          (typeof left === 'number' && !Number.isFinite(left))) &&
        (right === null ||
          (typeof right === 'number' && !Number.isFinite(right)))
      )
    ) {
      if (Array.isArray(left)) {
        if (!Array.isArray(right) || left.length !== right.length) return false
        cursors.push({ left, right, index: 0, length: left.length })
      } else {
        if (
          left === null ||
          right === null ||
          typeof left !== 'object' ||
          typeof right !== 'object' ||
          Array.isArray(right)
        )
          return false
        const keys = Object.keys(left)
        if (keys.length !== Object.keys(right).length) return false
        cursors.push({
          left: left as Record<string, unknown>,
          right: right as Record<string, unknown>,
          index: 0,
          keys,
        })
      }
    }

    // Preserve the old canonical cache fast path's property read order and
    // short-circuiting, not the reads of a full serialization.
    for (;;) {
      const cursor = cursors[cursors.length - 1]
      if (!cursor) return true
      const index = cursor.index++
      if ('keys' in cursor) {
        const key = cursor.keys[index]
        if (key === undefined) {
          cursors.pop()
          continue
        }
        if (!Object.prototype.propertyIsEnumerable.call(cursor.right, key))
          return false
        left = cursor.left[key]
        right = cursor.right[key]
      } else {
        if (index >= cursor.length) {
          cursors.pop()
          continue
        }
        if (!(index in cursor.left)) continue
        left = cursor.left[index]
        right = cursor.right[index]
      }
      break
    }
  }
}

/** Compare decoded JSON history, not arbitrary JavaScript objects. */
export function matchesJsonInputPrefix(
  prefix: readonly unknown[],
  input: readonly unknown[],
): boolean {
  if (prefix.length > input.length) return false
  for (let index = 0; index < prefix.length; index++) {
    if (!sameJson(prefix[index], input[index])) return false
  }
  return true
}

export function canonicalInput(
  input: unknown[],
  prior?: CanonicalInput,
): CanonicalInput {
  const texts: string[] = []
  const snapshots: unknown[] = []
  let chars = 0
  for (let index = 0; index < input.length; index++) {
    const oldText = prior?.texts[index]
    const unchanged =
      oldText !== undefined && sameJson(prior?.snapshots[index], input[index])
    const text = unchanged ? oldText : stableStringify(input[index])
    texts.push(text)
    snapshots.push(
      unchanged
        ? prior?.snapshots[index]
        : text === 'undefined'
          ? undefined
          : JSON.parse(text),
    )
    chars += text.length
  }
  return {
    texts,
    snapshots,
    retainable: input.length <= MAX_CACHED_ITEMS && chars <= MAX_CACHED_CHARS,
  }
}

export function retainedInput(input: CanonicalInput) {
  return input.retainable ? input : undefined
}

export function canonicalPrefixLength(
  prefix: CanonicalInput,
  input: CanonicalInput,
): number | undefined {
  if (prefix.texts.length > input.texts.length) return undefined
  for (let index = 0; index < prefix.texts.length; index++) {
    if (prefix.texts[index] !== input.texts[index]) return undefined
  }
  return prefix.texts.length
}
