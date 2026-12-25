import { readFileSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { createLogger } from './logger'
import { isRecord } from './util/record'

const CODEX_EFFORTS = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const
type CodexEffort = (typeof CODEX_EFFORTS)[number]

export interface ChatGPTModelFacts {
  name?: string
  limit: { context?: number; input?: number; output?: number }
  inputModalities?: readonly string[]
  reasoningOptions?: readonly CodexEffort[]
  reasoningDefault?: CodexEffort
}

/** An undefined value means the slug is offered but has no entry in `models`. */
export type ChatGPTModelCatalog = ReadonlyMap<
  string,
  ChatGPTModelFacts | undefined
>

const log = createLogger('model-facts')
const CACHE = Symbol.for('cortexkit.openai-auth.model-facts.v1')
type ProcessCache = {
  [CACHE]?: {
    warnings: Set<string>
    unknownEfforts: Set<string>
  }
}

// Some hosts can load a new copy of the bundled plugin in the same process.
// Copies share only which warnings were logged, so each warns once per
// process. Parsed facts stay per copy: a newer copy may parse the file into
// a different shape, so it must never read an older copy's result.
function processCache() {
  const global = globalThis as ProcessCache
  global[CACHE] ??= { warnings: new Set(), unknownEfforts: new Set() }
  return global[CACHE]
}
const readByPath = new Map<
  string,
  { version: string | undefined; catalog: ChatGPTModelCatalog | undefined }
>()

function warnOnce(message: string) {
  const { warnings } = processCache()
  if (warnings.has(message)) return
  warnings.add(message)
  log.warn(message)
}

function isCodexEffort(effort: string): effort is CodexEffort {
  if (CODEX_EFFORTS.some((known) => known === effort)) return true
  const { unknownEfforts } = processCache()
  if (!unknownEfforts.has(effort)) {
    unknownEfforts.add(effort)
    log.warn('Ignoring unsupported effort in CortexKit model facts', { effort })
  }
  return false
}

function stringList(value: unknown): string[] | undefined {
  if (Array.isArray(value) && value.every((item) => typeof item === 'string'))
    return [...new Set<string>(value)]
}

function tokenLimit(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
    return value
}

function mergeFacts(
  base: Record<string, unknown>,
  plane: unknown,
): ChatGPTModelFacts {
  const overrides = isRecord(plane) ? plane : undefined
  const row = { ...base, ...overrides }
  const limits = {
    ...(isRecord(base.limit) ? base.limit : undefined),
    ...(isRecord(overrides?.limit) ? overrides.limit : undefined),
  }
  const context = tokenLimit(limits.context)
  const output = tokenLimit(limits.output)
  const input =
    tokenLimit(limits.input) ??
    (context !== undefined && output !== undefined && context >= output
      ? context - output
      : undefined)
  const name = typeof row.name === 'string' && row.name ? row.name : undefined
  const inputModalities = stringList(row.input_modalities)
  const reasoningOptions = stringList(row.reasoning_options)?.filter(
    isCodexEffort,
  )
  const defaultEffort = row.reasoning_default
  const reasoningDefault =
    typeof defaultEffort === 'string' &&
    isCodexEffort(defaultEffort) &&
    (reasoningOptions === undefined || reasoningOptions.includes(defaultEffort))
      ? defaultEffort
      : undefined
  if (
    name === undefined ||
    context === undefined ||
    input === undefined ||
    output === undefined ||
    inputModalities === undefined ||
    reasoningOptions === undefined
  )
    warnOnce(
      'Incomplete CortexKit model facts; using built-in values for missing facts',
    )
  return {
    ...(name === undefined ? {} : { name }),
    limit: {
      ...(context === undefined ? {} : { context }),
      ...(input === undefined ? {} : { input }),
      ...(output === undefined ? {} : { output }),
    },
    ...(inputModalities === undefined ? {} : { inputModalities }),
    ...(reasoningOptions === undefined ? {} : { reasoningOptions }),
    ...(reasoningDefault === undefined ? {} : { reasoningDefault }),
  }
}

function parseCatalog(value: unknown): ChatGPTModelCatalog | undefined {
  if (
    !isRecord(value) ||
    value.schema !== 1 ||
    !isRecord(value.models) ||
    !isRecord(value.sign_ins) ||
    !isRecord(value.sign_ins.chatgpt)
  )
    return
  const prefix = 'openai/'
  const catalog = new Map<string, ChatGPTModelFacts | undefined>()
  for (const [id, plane] of Object.entries(value.sign_ins.chatgpt)) {
    if (!id.startsWith(prefix) || id.length === prefix.length) continue
    const base = value.models[id]
    if (isRecord(base)) {
      catalog.set(id.slice(prefix.length), mergeFacts(base, plane))
    } else {
      warnOnce(
        'Missing CortexKit model facts row; using the built-in model record',
      )
      catalog.set(id.slice(prefix.length), undefined)
    }
  }
  return catalog
}

/** Which content a path holds: the host replaces the file by a rename. */
function fileVersion(path: string): string | undefined {
  try {
    const { ino, size, mtimeMs } = statSync(path)
    return `${ino}:${size}:${mtimeMs}`
  } catch {
    return undefined
  }
}

/**
 * The hosted picker facts. The host can replace the file while it runs, so
 * this reads it again when it has changed and otherwise returns the same
 * object. A file that can't be used leaves the last good facts in place.
 */
export function loadChatGPTModelCatalog(): ChatGPTModelCatalog | undefined {
  const path = process.env.CORTEXKIT_MODEL_FACTS
  if (path === undefined) return
  // Taken before the read: a file replaced in between is read again next time.
  const version = isAbsolute(path) ? fileVersion(path) : undefined
  const last = readByPath.get(path)
  if (last && last.version === version) return last.catalog
  let catalog: ChatGPTModelCatalog | undefined
  try {
    if (version !== undefined)
      catalog = parseCatalog(JSON.parse(readFileSync(path, 'utf8')))
  } catch {
    // Handled below, like a file with an unknown shape.
  }
  if (!catalog)
    warnOnce(
      last?.catalog
        ? 'Cannot use the changed CortexKit model facts file; keeping the last good one'
        : 'Cannot use CortexKit model facts file; using the built-in model catalog',
    )
  else if (last) log.info('Model facts read again', { models: catalog.size })
  const current = catalog ?? last?.catalog
  readByPath.set(path, { version, catalog: current })
  return current
}
