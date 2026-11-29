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

// Compare all JSON values to avoid sorting and serialization for unchanged items.
function sameJson(snapshot: unknown, value: unknown): boolean {
  if (typeof snapshot === 'function' || typeof value === 'function')
    return false
  // A serialization hook can hide function-valued keys from its detached
  // snapshot. Keep objects and arrays with their own hook off the fast path.
  if (
    value !== null &&
    typeof value === 'object' &&
    Object.hasOwn(value, 'toJSON') &&
    typeof (value as { toJSON?: unknown }).toJSON === 'function'
  )
    return false
  if (snapshot === value) return true
  // JSON.parse can produce non-finite numbers. JSON.stringify treats them as null.
  if (
    (snapshot === null ||
      (typeof snapshot === 'number' && !Number.isFinite(snapshot))) &&
    (value === null || (typeof value === 'number' && !Number.isFinite(value)))
  )
    return true
  if (Array.isArray(snapshot)) {
    return (
      Array.isArray(value) &&
      snapshot.length === value.length &&
      snapshot.every((item, index) => sameJson(item, value[index]))
    )
  }
  if (
    snapshot === null ||
    value === null ||
    typeof snapshot !== 'object' ||
    typeof value !== 'object' ||
    Array.isArray(value)
  )
    return false
  const left = snapshot as Record<string, unknown>
  const right = value as Record<string, unknown>
  const keys = Object.keys(left)
  return (
    keys.length === Object.keys(right).length &&
    keys.every(
      (key) =>
        Object.prototype.propertyIsEnumerable.call(right, key) &&
        sameJson(left[key], right[key]),
    )
  )
}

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
