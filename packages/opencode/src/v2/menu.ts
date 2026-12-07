import {
  applyOpenAiMenu,
  type OpenCodeMenuContext,
  openOpenAiMenu,
} from '../commands'
import type { ControlPlaneMenu } from './control-plane'

// SessionPins tracks only sticky-balanced pins. The action names the route
// and pool row key without sending the row's ChatGPT identity or credentials.
const PIN_ACTION_PREFIX = 'clear-pin:sticky-balanced:'

function pinActionId(accountKey: string) {
  return PIN_ACTION_PREFIX + Buffer.from(accountKey).toString('base64url')
}

function isPinAction(actionId: string): boolean {
  if (!actionId.startsWith(PIN_ACTION_PREFIX)) return false
  const key = actionId.slice(PIN_ACTION_PREFIX.length)
  return (
    /^[\w-]+$/.test(key) &&
    pinActionId(Buffer.from(key, 'base64url').toString()) === actionId
  )
}

/** Only the menu actions supported by this host may run. */
function allowed(request: {
  sectionId: string
  actionId: string
  itemId?: string
}) {
  const item = request.itemId !== undefined
  // Check the capability here, but leave validation of the original pin
  // against the current menu to common-auth.
  const row = item && /^row:([a-z]+):([\w-]+)$/.exec(request.actionId)
  const pin = row ? row[2] : undefined
  const rowVerb =
    row && pin && Buffer.from(pin, 'base64url').toString('base64url') === pin
      ? row[1]
      : undefined
  switch (request.sectionId) {
    case 'accounts':
      return item
        ? ['enable', 'disable', 'remove', 'move'].includes(rowVerb ?? '')
        : request.actionId === 'add'
    case 'routing':
      return (
        !item &&
        (['mode', 'maxSameAccountWait'].includes(request.actionId) ||
          /^order:[\w-]{42}[AEIMQUYcgkosw048]$/.test(request.actionId))
      )
    case 'quota':
      // The vault menu issues its own unpinned Check action.
      return request.actionId === 'check' || (item && rowVerb === 'check')
    case 'limits':
      return item ? rowVerb === 'floors' : request.actionId === 'killswitch'
    case 'session':
      return !item && isPinAction(request.actionId)
    case 'vault':
      return item
        ? ['enable', 'disable'].includes(request.actionId)
        : ['connect', 'disconnect'].includes(request.actionId)
    case 'diagnostics':
      return !item && ['logging', 'dump'].includes(request.actionId)
    case 'cache':
      return (
        !item &&
        ['enabled', 'subagents', 'sustain', 'window'].includes(request.actionId)
      )
    case 'reset':
      // Spend and retry still need `confirmed: true`, which the shared menu
      // checks before it runs either one; preview spends nothing.
      return (
        item &&
        ['preview', 'spend', 'retry'].includes(rowVerb ?? request.actionId)
      )
    default:
      return false
  }
}

/** OpenCode's shared menu with a server-side capability fence. */
export function createControlPlaneMenu(
  context: OpenCodeMenuContext,
): ControlPlaneMenu {
  const controls: OpenCodeMenuContext = {
    ...context,
    allowAction: allowed,
    unavailableSections: [],
    cacheTogglesShowCurrent: true,
    sessionPinActionId: pinActionId,
  }
  return {
    open: (sessionId) => openOpenAiMenu(controls, sessionId),
    apply: async (input) => {
      const request =
        input !== null && typeof input === 'object'
          ? (input as Record<string, unknown>)
          : {}
      // Copy only primitive knob values. The engine validates them against the
      // selected action and ignores unknown names; no arbitrary RPC object is echoed.
      const values =
        request.values &&
        typeof request.values === 'object' &&
        !Array.isArray(request.values)
          ? Object.fromEntries(
              Object.entries(request.values).filter(
                ([, value]) =>
                  value === null ||
                  ['string', 'number', 'boolean'].includes(typeof value),
              ),
            )
          : undefined
      const result = await applyOpenAiMenu(controls, {
        command: 'openai',
        sectionId:
          typeof request.sectionId === 'string' ? request.sectionId : '',
        actionId: typeof request.actionId === 'string' ? request.actionId : '',
        ...(values ? { values } : {}),
        ...(request.confirmed === true ? { confirmed: true } : {}),
        ...(typeof request.itemId === 'string'
          ? { itemId: request.itemId }
          : {}),
        ...(typeof request.sessionId === 'string'
          ? { sessionId: request.sessionId }
          : {}),
      })
      // The menu resolves actions against the current pin, so a stale ID
      // cannot reach the action. Use the freshly built menu's pin in the alert.
      if (
        request.sectionId === 'session' &&
        request.itemId === undefined &&
        !controls.readOnly &&
        (result.code === 'unavailable' || result.code === 'pin-changed')
      ) {
        const current = result.menu?.sections.find((s) => s.id === 'session')
          ?.lines[0]
        if (current)
          return {
            ...result,
            code: 'pin-changed',
            text: `The session pin changed. ${current}`,
          }
      }
      return result
    },
  }
}
