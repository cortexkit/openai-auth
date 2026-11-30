import { AsyncLocalStorage } from 'node:async_hooks'

export const MIB = 1024 * 1024
const LARGE_ITEM = 64 * 1024
export const HISTORY_GROUPS = 32
export const MODEL = 'gpt-6.2-sol'
export const EFFORT = 'medium'

export const user = (text: string) => ({
  type: 'message',
  role: 'user',
  content: [{ type: 'input_text', text }],
})

export function largeRequest(form: 'http' | 'ws', finalText = 'next A') {
  const outputText = 'x'.repeat(127 * 1024)
  const history = Array.from({ length: HISTORY_GROUPS }, (_, index) => {
    const callId = `call_${index}`
    return {
      message: user(`Read file ${index}`),
      call: {
        type: 'function_call',
        call_id: callId,
        name: 'read',
        arguments: '{}',
      },
      output: {
        type: 'function_call_output',
        call_id: callId,
        output: outputText,
      },
    }
  })
  const body = {
    ...(form === 'ws' ? { type: 'response.create' } : {}),
    model: MODEL,
    input: [
      ...history.flatMap(({ message, call, output }) => [
        message,
        call,
        output,
      ]),
      user(finalText),
    ],
    reasoning: { effort: EFFORT },
    max_output_tokens: 32_000,
    stream: true,
  }
  const first = history[0]
  if (!first) throw new Error('Empty request history')
  first.output.output += 'x'.repeat(4 * MIB - JSON.stringify(body).length)
  return JSON.stringify(body)
}

export type JsonCall = {
  operation: 'parse' | 'stringify'
  length: number
  request: boolean
  arrayItems: number | undefined
  inputItem?: boolean
}

export function installJsonProbe(countInputItems = false) {
  const active = new AsyncLocalStorage<JsonCall[]>()
  const parse = JSON.parse
  const stringify = JSON.stringify
  function record(
    operation: JsonCall['operation'],
    text: unknown,
    value: unknown,
  ) {
    const calls = active.getStore()
    if (!calls || typeof text !== 'string') return
    const inputItem =
      countInputItems &&
      operation === 'stringify' &&
      typeof value === 'object' &&
      value !== null &&
      'type' in value &&
      (value.type === 'message' ||
        value.type === 'function_call' ||
        value.type === 'function_call_output')
    if (!inputItem && text.length <= LARGE_ITEM) return
    calls.push({
      operation,
      length: text.length,
      request:
        typeof value === 'object' &&
        value !== null &&
        'model' in value &&
        'input' in value,
      arrayItems: Array.isArray(value) ? value.length : undefined,
      ...(inputItem ? { inputItem: true } : {}),
    })
  }
  JSON.parse = (...args: Parameters<typeof parse>) => {
    const value: unknown = parse(...args)
    record('parse', args[0], value)
    return value
  }
  JSON.stringify = (
    ...args: [value: unknown, replacer?: unknown, space?: string | number]
  ) => {
    const text: ReturnType<typeof stringify> = Reflect.apply(
      stringify,
      JSON,
      args,
    )
    record('stringify', text, args[0])
    return text
  }

  return {
    async measure<T>(operation: () => T | Promise<T>) {
      const calls: JsonCall[] = []
      const value = await active.run(calls, operation)
      return { value, calls: calls.slice() }
    },
    restore() {
      JSON.parse = parse
      JSON.stringify = stringify
    },
  }
}
