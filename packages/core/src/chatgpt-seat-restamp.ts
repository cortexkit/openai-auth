// Rows saved before openai-auth recorded ChatGPT seats hold only the workspace
// id. Once a refresh hands back a token that names the person, the row's saved
// identity is rewritten to the seat in place, keeping its credential, quota and
// provider state, so no one has to sign in again.

import type { PoolStore } from '@cortexkit/common-auth/store'
import {
  chatgptIdentityParts,
  chatgptSeatOfToken,
  sameChatgptAccount,
} from './oauth'

export interface ChatgptSeatRestamp {
  /** The identity the row records now (a rotated refresh outcome's identity). */
  recorded: string | undefined
  /** The access token the refresh stored on the row. */
  access: string | undefined
  /** The credential epoch the refresh rotated. */
  credentialEpoch: number | undefined
}

/**
 * The seat a row's saved workspace id should become, or undefined when there
 * is nothing to rewrite: the row already records a person, the token names no
 * person, or the token's seat belongs to another workspace.
 */
export function chatgptSeatRestampTarget(
  recorded: string | undefined,
  access: string | undefined,
): string | undefined {
  if (recorded === undefined) return undefined
  if (chatgptIdentityParts(recorded).person !== undefined) return undefined
  const seat = chatgptSeatOfToken(access)
  if (seat === undefined || seat === recorded) return undefined
  if (chatgptIdentityParts(seat).person === undefined) return undefined
  return sameChatgptAccount(recorded, seat) ? seat : undefined
}

/**
 * Rewrites a row's saved workspace id to the seat its refreshed token names.
 * Returns the new identity, or undefined when nothing was rewritten. A store
 * refusal (the row moved on meanwhile) is left to the caller to log: the next
 * refresh tries again.
 */
export async function restampChatgptSeat(
  store: Pick<PoolStore, 'restampIdentity'>,
  rowId: string,
  input: ChatgptSeatRestamp,
): Promise<string | undefined> {
  const to = chatgptSeatRestampTarget(input.recorded, input.access)
  if (to === undefined || input.recorded === undefined) return undefined
  if (input.credentialEpoch === undefined) return undefined
  await store.restampIdentity(
    rowId,
    { from: input.recorded, to },
    { credentialEpoch: input.credentialEpoch },
  )
  return to
}
