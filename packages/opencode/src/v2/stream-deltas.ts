import { AsyncLocalStorage } from 'node:async_hooks'

// Match the whole compact object: a second type or unknown fields can change
// how the response is handled. Only known indexes, strings and empty logprobs
// qualify for the fast path.
const JSON_STRING_CHARS = String.raw`[^"\\\x00-\x1f]*`
const JSON_STRING = String.raw`"${JSON_STRING_CHARS}(?:\\(?:["\\/bfnrt]|u[\da-fA-F]{4})${JSON_STRING_CHARS})*"`
const COMPACT_DELTA_FRAME = new RegExp(
  String.raw`^\{"type":"([\w.]+\.delta)"` +
    String.raw`(?:,"(?:sequence_number|output_index|content_index|summary_index)":(?:0|[1-9]\d*)` +
    `|,"(?:item_id|response_id|delta|obfuscation)":${JSON_STRING}` +
    String.raw`|,"logprobs":\[\])*\}$`,
)

export type ObservedStreamFrame = {
  data: string
  parsed?: { event: unknown; compact: boolean }
}

const observedFrames = new AsyncLocalStorage<ObservedStreamFrame>()

export function withObservedStreamFrame<T>(
  frame: ObservedStreamFrame,
  inspect: () => T,
): T {
  return observedFrames.run(frame, inspect)
}

export function parseCodexStreamEvent(
  data: string,
  frame = observedFrames.getStore(),
): unknown {
  if (frame?.data === data && frame.parsed) return frame.parsed.event
  const deltaType = COMPACT_DELTA_FRAME.exec(data)?.[1]
  let event: unknown
  if (deltaType !== undefined) event = { type: deltaType }
  else {
    try {
      event = JSON.parse(data)
    } catch {
      // Malformed input is neither output nor a terminal response.
    }
  }
  if (frame?.data === data)
    frame.parsed = { event, compact: deltaType !== undefined }
  return event
}

const OUTPUT_INDEX = ',"output_index":'
const DELTA = ',"delta":"'
const STRING_END_OR_ESCAPE = /"|\\(?:u[\da-fA-F]{4}|.)/g

function compactChars(data: string): number | undefined {
  // The compact grammar validates strings, so these unescaped field prefixes
  // cannot occur inside a string. The last duplicate field wins as in JSON.
  const delta = data.lastIndexOf(DELTA)
  if (delta < 0) return undefined
  const start = delta + DELTA.length
  const end = data.indexOf('"', start)
  const firstEscape = data.indexOf('\\', start)
  if (firstEscape < 0 || firstEscape > end) return end - start

  // Count decoded UTF-16 code units without allocating the decoded string.
  STRING_END_OR_ESCAPE.lastIndex = firstEscape
  let escapedChars = 0
  for (
    let match = STRING_END_OR_ESCAPE.exec(data);
    match;
    match = STRING_END_OR_ESCAPE.exec(data)
  ) {
    if (match[0] === '"') return match.index - start - escapedChars
    escapedChars += match[0].length - 1
  }
}

function compactIndex(data: string): number | undefined {
  const index = data.lastIndexOf(OUTPUT_INDEX)
  if (index < 0) return undefined
  const start = index + OUTPUT_INDEX.length
  const end = data.indexOf(',', start)
  return Number(data.slice(start, end < 0 ? -1 : end))
}

type ItemDeltas = {
  item_index: number | null
  kind: 'text' | 'summary'
  frames: number
  chars: number
  firstAt: number
  lastAt: number
}

export class StreamDeltas {
  private readonly items = new Map<string, ItemDeltas>()

  constructor(private readonly fields: Record<string, unknown>) {}

  /** Count the frame and return whether it ends the response. */
  receive(frame: ObservedStreamFrame): boolean {
    const event = parseCodexStreamEvent(frame.data, frame)
    if (typeof event !== 'object' || event === null) return false
    const { type, delta, output_index } = event as Record<string, unknown>
    if (
      type === 'response.completed' ||
      type === 'response.incomplete' ||
      type === 'response.failed' ||
      type === 'error'
    )
      return true
    const kind =
      type === 'response.output_text.delta'
        ? 'text'
        : type === 'response.reasoning_summary_text.delta'
          ? 'summary'
          : undefined
    if (!kind) return false

    const index = frame.parsed?.compact
      ? compactIndex(frame.data)
      : output_index
    const item_index =
      typeof index === 'number' && Number.isSafeInteger(index) && index >= 0
        ? index
        : null
    const key = `${kind}:${item_index}`
    const entry = this.items.get(key)
    if (!entry && this.items.size >= 32) return false
    const chars = frame.parsed?.compact
      ? compactChars(frame.data)
      : typeof delta === 'string'
        ? delta.length
        : undefined
    if (chars === undefined) return false
    const at = performance.now()
    if (entry) {
      entry.frames++
      entry.chars += chars
      entry.lastAt = at
    } else {
      this.items.set(key, {
        item_index,
        kind,
        frames: 1,
        chars,
        firstAt: at,
        lastAt: at,
      })
    }
    return false
  }

  log(log: { info?(message: string, fields: Record<string, unknown>): void }) {
    log.info?.('stream_deltas', {
      ...this.fields,
      items: Array.from(
        this.items.values(),
        ({ firstAt, lastAt, ...item }) => ({
          ...item,
          span_ms: Math.round(lastAt - firstAt),
        }),
      ),
    })
  }
}
