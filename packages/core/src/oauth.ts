import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'
import { explainCertificates } from './certificates'

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann'
export const ISSUER = 'https://auth.openai.com'
export const OAUTH_PORT = 1455
export const OAUTH_POLLING_SAFETY_MARGIN_MS = 3000
/**
 * Product half of the `User-Agent` this client sends. The version half comes
 * from whichever host is running, which is why every call that reaches the
 * provider takes the version as an argument instead of reading it from a file
 * that belongs to one host.
 */
export const USER_AGENT_PRODUCT = 'cortexkit-opencode-openai-auth'

export function buildUserAgent(version: string): string {
  return `${USER_AGENT_PRODUCT}/${version}`
}
export const RESERVED_ACCOUNT_ID = 'main'
export const RESERVED_ACCOUNT_ID_ERROR = `"${RESERVED_ACCOUNT_ID}" is a reserved account id; choose a different label.`

// ---------------------------------------------------------------------------
// PKCE
// ---------------------------------------------------------------------------

export interface PkceCodes {
  verifier: string
  challenge: string
}

export function base64UrlEncode(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  const binary = String.fromCharCode(...bytes)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export async function generatePKCE(): Promise<PkceCodes> {
  const chars =
    'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~'
  const verifier = Array.from(crypto.getRandomValues(new Uint8Array(43)))
    .map((b) => chars[b % chars.length])
    .join('')
  const challenge = base64UrlEncode(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)),
  )
  return { verifier, challenge }
}

// ---------------------------------------------------------------------------
// JWT / account ID
// ---------------------------------------------------------------------------

export interface IdTokenClaims {
  chatgpt_account_id?: string
  email?: string
  organizations?: Array<{ id: string }>
  'https://api.openai.com/auth'?: {
    chatgpt_account_id?: string
    chatgpt_account_user_id?: string
    chatgpt_user_id?: string
    user_id?: string
  }
}

export function parseJwtClaims(token: string): IdTokenClaims | undefined {
  if (token.length > 16384) return undefined
  const parts = token.split('.')
  if (parts.length !== 3) return undefined
  const payload = parts[1]
  if (!payload || payload.length > 8192) return undefined
  try {
    return JSON.parse(Buffer.from(payload, 'base64url').toString())
  } catch {
    return undefined
  }
}

export function extractAccountIdFromClaims(
  claims: IdTokenClaims,
): string | undefined {
  const direct = claims.chatgpt_account_id
  if (typeof direct === 'string' && direct.length > 0) return direct

  const nested = claims['https://api.openai.com/auth']
  if (
    nested &&
    typeof nested === 'object' &&
    !Array.isArray(nested) &&
    typeof nested.chatgpt_account_id === 'string' &&
    nested.chatgpt_account_id.length > 0
  ) {
    return nested.chatgpt_account_id
  }

  const orgs = claims.organizations
  if (Array.isArray(orgs)) {
    const first = orgs[0]
    if (
      first &&
      typeof first === 'object' &&
      !Array.isArray(first) &&
      typeof first.id === 'string' &&
      first.id.length > 0
    ) {
      return first.id
    }
  }

  return undefined
}

// ---------------------------------------------------------------------------
// Token types
// ---------------------------------------------------------------------------

export interface TokenResponse {
  id_token: string
  access_token: string
  refresh_token: string
  expires_in?: number
}

export function extractAccountId(tokens: TokenResponse): string | undefined {
  if (tokens.id_token) {
    const claims = parseJwtClaims(tokens.id_token)
    const accountId = claims && extractAccountIdFromClaims(claims)
    if (accountId) return accountId
  }
  if (tokens.access_token) {
    const claims = parseJwtClaims(tokens.access_token)
    return claims ? extractAccountIdFromClaims(claims) : undefined
  }
  return undefined
}

// ---------------------------------------------------------------------------
// ChatGPT seat identity
// ---------------------------------------------------------------------------
//
// A ChatGPT workspace (the `chatgpt_account_id` claim, sent to OpenAI as the
// `chatgpt-account-id` header) can hold several people, each with their own
// seat and their own Codex allowance. openai-auth therefore compares and keys
// ChatGPT accounts by seat: OpenAI's own seat id `chatgpt_account_user_id`,
// which has the form `<chatgpt_user_id>__<chatgpt_account_id>`. The header
// stays the workspace id; `chatgptWorkspaceOf` recovers it from a seat.

/** Separates the person from the workspace in a ChatGPT seat identity. */
export const CHATGPT_SEAT_SEPARATOR = '__'

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/**
 * The ChatGPT seat a token's claims sign in as: OpenAI's
 * `chatgpt_account_user_id` when it is exactly `<person>__<workspace id>` of
 * this same token, else `<chatgpt_user_id>__<workspace id>` (`user_id` is
 * accepted for the person), else the workspace id alone, the identity older
 * versions recorded. A seat id that names another workspace is not trusted:
 * the `chatgpt-account-id` header is later read back from the seat.
 */
export function extractChatgptSeatFromClaims(
  claims: IdTokenClaims,
): string | undefined {
  const nested = claims['https://api.openai.com/auth']
  const auth =
    nested && typeof nested === 'object' && !Array.isArray(nested)
      ? nested
      : undefined
  const workspace = extractAccountIdFromClaims(claims)
  if (!workspace) return undefined
  const seat = nonEmptyString(auth?.chatgpt_account_user_id)
  if (seat) {
    const parts = chatgptIdentityParts(seat)
    if (parts.person !== undefined && parts.workspace === workspace) return seat
  }
  const person =
    nonEmptyString(auth?.chatgpt_user_id) ?? nonEmptyString(auth?.user_id)
  return person ? `${person}${CHATGPT_SEAT_SEPARATOR}${workspace}` : workspace
}

/** The ChatGPT seat one JWT signs in as, or undefined for a non-JWT value. */
export function chatgptSeatOfToken(
  token: string | undefined,
): string | undefined {
  if (!token) return undefined
  const claims = parseJwtClaims(token)
  return claims ? extractChatgptSeatFromClaims(claims) : undefined
}

/**
 * The ChatGPT seat a sign-in's tokens name. Either token may carry the
 * person, so a seat with a person wins over a workspace id alone; with no
 * person anywhere this is `extractAccountId`'s workspace id.
 */
export function extractChatgptSeat(tokens: TokenResponse): string | undefined {
  for (const token of [tokens.id_token, tokens.access_token]) {
    const seat = chatgptSeatOfToken(token)
    if (seat && chatgptIdentityParts(seat).person !== undefined) return seat
  }
  return extractAccountId(tokens)
}

/**
 * Splits a ChatGPT identity into its person and workspace. An identity
 * without the separator (a workspace id recorded by an older version, or a
 * vault account) has no person.
 */
export function chatgptIdentityParts(identity: string): {
  person?: string
  workspace: string
} {
  const at = identity.lastIndexOf(CHATGPT_SEAT_SEPARATOR)
  if (at <= 0 || at + CHATGPT_SEAT_SEPARATOR.length >= identity.length)
    return { workspace: identity }
  return {
    person: identity.slice(0, at),
    workspace: identity.slice(at + CHATGPT_SEAT_SEPARATOR.length),
  }
}

/**
 * The workspace id of a ChatGPT identity: the value OpenAI expects in the
 * `chatgpt-account-id` header. A workspace id is returned unchanged.
 */
export function chatgptWorkspaceOf(identity: string): string
export function chatgptWorkspaceOf(
  identity: string | undefined,
): string | undefined
export function chatgptWorkspaceOf(
  identity: string | undefined,
): string | undefined {
  return identity === undefined
    ? undefined
    : chatgptIdentityParts(identity).workspace
}

/**
 * Whether two observations of a ChatGPT identity name the same account: they
 * are equal, or they share a workspace and one of them does not know the
 * person yet (a workspace id saved before seats were recorded). Two different
 * people never match. Synchronous and pure, because common-auth calls it as
 * the pool store's `sameAccount` hook under the store locks.
 */
export function sameChatgptAccount(
  recorded: string,
  observed: string,
): boolean {
  if (recorded === observed) return true
  const a = chatgptIdentityParts(recorded)
  const b = chatgptIdentityParts(observed)
  if (a.workspace !== b.workspace) return false
  return a.person === undefined || b.person === undefined
}

/**
 * `sameChatgptAccount` for optional values: two unknown identities agree, and
 * a known identity never matches an unknown one.
 */
export function sameChatgptIdentity(
  a: string | undefined,
  b: string | undefined,
): boolean {
  if (a === undefined || b === undefined) return a === b
  return sameChatgptAccount(a, b)
}

/**
 * The seat a stored row signs in as. A row saved before seats were recorded
 * holds only its workspace id until its next refresh restamps it; when the
 * access token it holds names the person in that workspace, that seat is the
 * row's identity already. Anything else is the recorded identity.
 */
export function chatgptRowIdentity(row: {
  identity?: string
  credential?: { type: string; access?: string } | undefined
}): string | undefined {
  const recorded = row.identity
  const access =
    row.credential?.type === 'oauth' ? row.credential.access : undefined
  const seat = chatgptSeatOfToken(access)
  if (recorded === undefined || seat === undefined) return recorded
  return chatgptIdentityParts(recorded).person === undefined &&
    chatgptIdentityParts(seat).person !== undefined &&
    sameChatgptAccount(recorded, seat)
    ? seat
    : recorded
}

export function isReservedAccountId(value: string | undefined): boolean {
  return (
    typeof value === 'string' && value.toLowerCase() === RESERVED_ACCOUNT_ID
  )
}

export function assertFallbackAccountIdAllowed<T extends string | undefined>(
  value: T,
): T {
  if (isReservedAccountId(value)) {
    throw new Error(RESERVED_ACCOUNT_ID_ERROR)
  }
  return value
}

// ---------------------------------------------------------------------------
// OAuth URL builder
// ---------------------------------------------------------------------------

export function buildAuthorizeUrl(
  redirectUri: string,
  pkce: PkceCodes,
  state: string,
): string {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: CLIENT_ID,
    redirect_uri: redirectUri,
    scope: 'openid profile email offline_access',
    code_challenge: pkce.challenge,
    code_challenge_method: 'S256',
    id_token_add_organizations: 'true',
    codex_cli_simplified_flow: 'true',
    state,
    originator: 'opencode',
  })
  return `${ISSUER}/oauth/authorize?${params.toString()}`
}

// ---------------------------------------------------------------------------
// Token exchange
// ---------------------------------------------------------------------------

export async function exchangeCodeForTokens(
  code: string,
  redirectUri: string,
  pkce: PkceCodes,
  signal?: AbortSignal,
): Promise<TokenResponse> {
  const response = await explainCertificates(
    fetch(`${ISSUER}/oauth/token`, {
      method: 'POST',
      signal,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        client_id: CLIENT_ID,
        code_verifier: pkce.verifier,
      }).toString(),
    }),
  )
  if (!response.ok) {
    throw new Error(`Token exchange failed: ${response.status}`)
  }
  const tokens = (await response.json()) as TokenResponse
  signal?.throwIfAborted()
  return tokens
}

// ---------------------------------------------------------------------------
// HTML pages
// ---------------------------------------------------------------------------

export function escapeHtml(value: string) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

export const HTML_SUCCESS = `<!doctype html>
<html>
  <head>
    <title>CortexKit OpenAI Auth - Authorization Successful</title>
    <style>
      body {
        font-family:
          system-ui,
          -apple-system,
          sans-serif;
        display: flex;
        justify-content: center;
        align-items: center;
        height: 100vh;
        margin: 0;
        background: #131010;
        color: #f1ecec;
      }
      .container {
        text-align: center;
        padding: 2rem;
      }
      h1 {
        color: #f1ecec;
        margin-bottom: 1rem;
      }
      p {
        color: #b7b1b1;
      }
    </style>
  </head>
  <body>
    <div class="container">
      <h1>Authorization Successful</h1>
      <p>You can close this window and return to OpenCode.</p>
    </div>
    <script>
      setTimeout(() => window.close(), 2000)
    </script>
  </body>
</html>`

export const HTML_ERROR = (error: string) => `<!doctype html>
<html>
  <head>
    <title>CortexKit OpenAI Auth - Authorization Failed</title>
    <style>
      body {
        font-family:
          system-ui,
          -apple-system,
          sans-serif;
        display: flex;
        justify-content: center;
        align-items: center;
        height: 100vh;
        margin: 0;
        background: #131010;
        color: #f1ecec;
      }
      .container {
        text-align: center;
        padding: 2rem;
      }
      h1 {
        color: #fc533a;
        margin-bottom: 1rem;
      }
      p {
        color: #b7b1b1;
      }
      .error {
        color: #ff917b;
        font-family: monospace;
        margin-top: 1rem;
        padding: 1rem;
        background: #3c140d;
        border-radius: 0.5rem;
      }
    </style>
  </head>
  <body>
    <div class="container">
      <h1>Authorization Failed</h1>
      <p>An error occurred during authorization.</p>
      <div class="error">${escapeHtml(error)}</div>
    </div>
  </body>
</html>`

// ---------------------------------------------------------------------------
// OAuth server (browser flow)
// ---------------------------------------------------------------------------

export interface PendingOAuth {
  pkce: PkceCodes
  state: string
  resolve: (tokens: TokenResponse) => void
  reject: (error: Error) => void
}

type OAuthServer = ReturnType<typeof createServer>

let oauthServers: OAuthServer[] = []
let serverStarting:
  | Promise<{
      port: number
      redirectUri: string
    }>
  | undefined

type PendingFlow = PendingOAuth & { signal: AbortSignal }

/**
 * Map of in-flight OAuth flows, keyed by the opaque state parameter.
 * Multiple concurrent flows share the same loopback HTTP server;
 * each callback is routed to the correct flow via the state query param.
 */
const pendingFlows = new Map<string, PendingFlow>()

function listenOAuthServer(server: OAuthServer, host: '127.0.0.1' | '::1') {
  return new Promise<void>((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException) => {
      server.off('listening', onListening)
      reject(error)
    }
    const onListening = () => {
      server.off('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(OAUTH_PORT, host)
  })
}

function closeOAuthServer(server: OAuthServer) {
  server.close(() => {})
  server.closeIdleConnections?.()
  const closeConnections = setTimeout(() => {
    server.closeAllConnections?.()
  }, 25)
  closeConnections.unref?.()
}

function flowCount(): number {
  return pendingFlows.size
}

export function flowCleanup(state: string) {
  pendingFlows.delete(state)
  if (flowCount() === 0) {
    stopOAuthServer()
  }
}

export async function startOAuthServer(): Promise<{
  port: number
  redirectUri: string
}> {
  // MUST be `localhost`, not `127.0.0.1` or `[::1]`. This exact string is sent
  // as the OAuth `redirect_uri` (in the authorize URL and the token exchange),
  // and OpenAI matches it exactly against the URI registered for the Codex
  // client; any other host fails with `authorize_hydra_invalid_request`. The
  // listeners below bind both loopback addresses so whichever one the browser
  // resolves `localhost` to reaches the callback.
  const redirectUri = `http://localhost:${OAUTH_PORT}/auth/callback`
  if (oauthServers.length > 0) {
    return { port: OAUTH_PORT, redirectUri }
  }
  if (serverStarting) return serverStarting

  serverStarting = (async () => {
    const handler = (req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url || '/', `http://127.0.0.1:${OAUTH_PORT}`)

      if (url.pathname === '/auth/callback') {
        const code = url.searchParams.get('code')
        const state = url.searchParams.get('state')
        const error = url.searchParams.get('error')
        const errorDescription = url.searchParams.get('error_description')

        if (error) {
          const errorMsg = errorDescription || error
          if (state) {
            const entry = pendingFlows.get(state)
            if (entry) {
              entry.reject(new Error(errorMsg))
              flowCleanup(state)
            } else if (flowCount() === 0) {
              stopOAuthServer()
            }
          } else if (flowCount() === 0) {
            stopOAuthServer()
          }
          res.writeHead(200, { 'Content-Type': 'text/html' })
          res.end(HTML_ERROR(errorMsg))
          return
        }

        if (!state) {
          if (flowCount() === 0) {
            stopOAuthServer()
          }
          res.writeHead(400, { 'Content-Type': 'text/html' })
          res.end(HTML_ERROR('Missing state parameter'))
          return
        }

        if (!code) {
          // A callback that only echoes state back does not prove the OAuth flow
          // finished, so keep the pending login alive until a code or provider
          // error arrives.
          if (flowCount() === 0) {
            stopOAuthServer()
          }
          res.writeHead(400, { 'Content-Type': 'text/html' })
          res.end(HTML_ERROR('Missing authorization code'))
          return
        }

        const entry = pendingFlows.get(state)
        if (!entry) {
          // Unknown state does not match an in-flight login; close an idle listener.
          const errorMsg = 'Unknown state — authorization may have expired'
          if (flowCount() === 0) stopOAuthServer()
          res.writeHead(400, { 'Content-Type': 'text/html' })
          res.end(HTML_ERROR(errorMsg))
          return
        }

        flowCleanup(state)

        exchangeCodeForTokens(code, redirectUri, entry.pkce, entry.signal)
          .then((tokens) => entry.resolve(tokens))
          .catch((err) => entry.reject(err))

        res.writeHead(200, { 'Content-Type': 'text/html' })
        res.end(HTML_SUCCESS)
        return
      }

      if (url.pathname === '/cancel') {
        const state = url.searchParams.get('state')
        const states = state ? [state] : [...pendingFlows.keys()]
        res.writeHead(200)
        res.end('Login cancelled')
        for (const flowState of states) {
          const entry = pendingFlows.get(flowState)
          if (!entry) continue
          entry.reject(new Error('Login cancelled'))
          flowCleanup(flowState)
        }
        if (flowCount() === 0) stopOAuthServer()
        return
      }

      res.writeHead(404)
      res.end('Not found')
    }

    const ipv4Server = createServer(handler)
    await listenOAuthServer(ipv4Server, '127.0.0.1')

    const listeners = [ipv4Server]
    const ipv6Server = createServer(handler)
    try {
      await listenOAuthServer(ipv6Server, '::1')
      listeners.push(ipv6Server)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EADDRNOTAVAIL' && code !== 'EAFNOSUPPORT') {
        closeOAuthServer(ipv4Server)
        throw error
      }
    }

    // Publish listeners only after required IPv4 and any available IPv6 bind.
    oauthServers = listeners

    return { port: OAUTH_PORT, redirectUri }
  })()

  try {
    return await serverStarting
  } finally {
    serverStarting = undefined
  }
}

export function stopOAuthServer() {
  const servers = oauthServers
  oauthServers = []
  for (const server of servers) closeOAuthServer(server)
}

export function resetOAuthStateForTest() {
  pendingFlows.clear()
  stopOAuthServer()
}

export function waitForOAuthCallback(
  pkce: PkceCodes,
  state: string,
  timeoutMs = 5 * 60 * 1000,
  signal?: AbortSignal,
): Promise<TokenResponse> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      flowCleanup(state)
      reject(new Error('Login cancelled'))
      return
    }

    const controller = new AbortController()
    const settle = () => {
      clearTimeout(timeout)
      signal?.removeEventListener('abort', onAbort)
    }
    const abort = (error: Error) => {
      if (pendingFlows.get(state) === entry) flowCleanup(state)
      controller.abort(error)
      entry.reject(error)
    }
    // Receiving the callback consumes the state but does not end the flow:
    // the same deadline must still cover the exchange and its response body.
    const timeout = setTimeout(() => {
      abort(new Error('OAuth callback timeout — authorization took too long'))
    }, timeoutMs)
    const onAbort = () => abort(new Error('Login cancelled'))

    const entry: PendingFlow = {
      pkce,
      state,
      signal: controller.signal,
      resolve: (tokens) => {
        settle()
        resolve(tokens)
      },
      reject: (error) => {
        settle()
        reject(error)
      },
    }
    signal?.addEventListener('abort', onAbort)
    pendingFlows.set(state, entry)
  })
}

// ---------------------------------------------------------------------------
// Device code flow (headless)
// ---------------------------------------------------------------------------

export interface DeviceAuthInit {
  device_auth_id: string
  user_code: string
  interval: string
  expires_in?: number | string
}

export async function beginDeviceAuth(version: string): Promise<{
  deviceData: DeviceAuthInit
  url: string
  instructions: string
}> {
  const deviceResponse = await explainCertificates(
    fetch(`${ISSUER}/api/accounts/deviceauth/usercode`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': buildUserAgent(version),
      },
      body: JSON.stringify({ client_id: CLIENT_ID }),
    }),
  )

  if (!deviceResponse.ok)
    throw new Error('Failed to initiate device authorization')

  const deviceData = (await deviceResponse.json()) as DeviceAuthInit

  return {
    deviceData,
    url: `${ISSUER}/codex/device`,
    instructions: `Enter code: ${deviceData.user_code}`,
  }
}

export async function completeDeviceAuth(
  deviceData: DeviceAuthInit,
  version: string,
  signal?: AbortSignal,
): Promise<TokenResponse> {
  const interval = Math.max(parseInt(deviceData.interval, 10) || 5, 1) * 1000
  const expires_in =
    typeof deviceData.expires_in === 'number'
      ? deviceData.expires_in
      : parseInt(deviceData.expires_in || '', 10)
  const maxDurationMs =
    !Number.isNaN(expires_in) && expires_in > 0
      ? expires_in * 1000
      : 15 * 60 * 1000 // default 15 minutes
  if (signal?.aborted) throw new Error('Device authorization cancelled')
  const deadline = new AbortController()
  const expired = new Error('Device authorization expired')
  const expiresAt = Date.now() + maxDurationMs
  const timeout = setTimeout(() => deadline.abort(expired), maxDurationMs)
  const flowSignal = signal
    ? AbortSignal.any([signal, deadline.signal])
    : deadline.signal
  try {
    return await pollDeviceAuth(
      deviceData,
      version,
      interval,
      expiresAt,
      flowSignal,
    )
  } catch (error) {
    if (flowSignal.aborted) {
      if (flowSignal.reason === expired) throw expired
      throw new Error('Device authorization cancelled')
    }
    throw error
  } finally {
    clearTimeout(timeout)
  }
}

async function pollDeviceAuth(
  deviceData: DeviceAuthInit,
  version: string,
  interval: number,
  expiresAt: number,
  signal: AbortSignal,
): Promise<TokenResponse> {
  while (true) {
    signal.throwIfAborted()
    if (Date.now() >= expiresAt) {
      throw new Error('Device authorization expired')
    }

    const response = await explainCertificates(
      fetch(`${ISSUER}/api/accounts/deviceauth/token`, {
        method: 'POST',
        signal,
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': buildUserAgent(version),
        },
        body: JSON.stringify({
          device_auth_id: deviceData.device_auth_id,
          user_code: deviceData.user_code,
        }),
      }),
    )

    if (response.ok) {
      const data = (await response.json()) as {
        authorization_code: string
        code_verifier: string
      }

      const tokenResponse = await explainCertificates(
        fetch(`${ISSUER}/oauth/token`, {
          method: 'POST',
          signal,
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams({
            grant_type: 'authorization_code',
            code: data.authorization_code,
            redirect_uri: `${ISSUER}/deviceauth/callback`,
            client_id: CLIENT_ID,
            code_verifier: data.code_verifier,
          }).toString(),
        }),
      )

      if (!tokenResponse.ok) {
        throw new Error(`Token exchange failed: ${tokenResponse.status}`)
      }

      const tokens = (await tokenResponse.json()) as TokenResponse
      signal.throwIfAborted()
      return tokens
    }

    if (response.status !== 403 && response.status !== 404) {
      throw new Error(`Device authorization failed: ${response.status}`)
    }

    const remainingMs = expiresAt - Date.now()
    if (remainingMs <= 0) {
      throw new Error('Device authorization expired')
    }
    const sleepMs = Math.min(
      interval + OAUTH_POLLING_SAFETY_MARGIN_MS,
      remainingMs,
    )
    await sleep(sleepMs, undefined, { signal })
  }
}

// ---------------------------------------------------------------------------
// Shared ingestion core
// ---------------------------------------------------------------------------

/**
 * Minimal shape of a fallback OAuth account for ingestion. Matches the
 * fields used by upsertAccount and beginAccountLogin, compatible with
 * the full OAuthAccount type in accounts.ts.
 */
export interface IngestAccount {
  id: string
  label?: string
  type: 'oauth'
  access?: string
  refresh: string
  expires?: number
  enabled: boolean
  addedAt: number
  lastUsed: number
  /**
   * When the token was obtained. Stamped at login so a freshly added account
   * carries a refresh marker — without it, the runtime-state merge cannot tell a
   * rotated token from a stale one (both default to 0) and a concurrent stale
   * save could roll the token back.
   */
  lastRefreshedAt?: number
  /** Stable ChatGPT account identifier from the OAuth token claims. */
  accountId?: string
}

export interface AccountStorageLike {
  version: 1
  mainAccountId?: string
  accounts: IngestAccount[]
}

/**
 * Dedup by stable accountId first (strongest signal — same ChatGPT account
 * added twice with different labels must merge), then by id, then by label.
 * If found, merge-update preserving addedAt. Otherwise push.
 * Re-running `add --label work` is idempotent.
 *
 * Accepts the accounts array directly (not the whole storage object) to
 * avoid coupling to any particular storage shape.
 */
export function upsertAccount<
  T extends {
    id: string
    label?: string
    accountId?: string
    addedAt?: number
  },
>(accounts: T[], account: T): number {
  let index = -1

  // Strongest: dedup by stable ChatGPT accountId
  if (account.accountId) {
    index = accounts.findIndex(
      (candidate) =>
        candidate.accountId && candidate.accountId === account.accountId,
    )
  }

  // Fallback: dedup by id
  if (index < 0) {
    index = accounts.findIndex((candidate) => candidate.id === account.id)
  }

  // Last resort: dedup by label (only when the incoming account has no
  // stable accountId — if we know the identity, label-dedup could silently
  // merge over a different ChatGPT account).
  if (index < 0 && account.label && !account.accountId) {
    index = accounts.findIndex((candidate) => candidate.label === account.label)
  }

  if (index >= 0) {
    accounts[index] = {
      ...accounts[index],
      ...account,
      addedAt: accounts[index]?.addedAt ?? account.addedAt,
    }
    return index
  }
  accounts.push(account)
  return accounts.length - 1
}

export interface BeginAccountLoginOptions {
  label?: string
  headless?: boolean
  signal?: AbortSignal
  /** Host package version, sent as the version half of the `User-Agent`. */
  version: string
}

export interface BeginAccountLoginResult {
  url: string
  instructions: string
  /** Resolves after the user completes the OAuth flow with a ready-to-ingest account. */
  completion: Promise<IngestAccount>
}

/**
 * Split-return OAuth flow entry point.
 *
 * Browser flow (default):
 *   1. Start OAuth server, generate PKCE, build authorize URL
 *   2. Return { url, instructions, completion } — url is ready immediately
 *   3. completion resolves after browser callback + token exchange
 *
 * Headless flow:
 *   1. Begin device auth
 *   2. Return { url, instructions, completion }
 *   3. completion polls device endpoint + exchanges for tokens
 *
 * The split return allows the TUI command to show the URL before the
 * (potentially 30-60s) wait, avoiding a deadlock.
 */
export async function beginAccountLogin(
  opts: BeginAccountLoginOptions,
): Promise<BeginAccountLoginResult> {
  const { label, headless = false, signal, version } = opts
  assertFallbackAccountIdAllowed(label)

  if (headless) {
    const { deviceData, url, instructions } = await beginDeviceAuth(version)

    const completion = (async (): Promise<IngestAccount> => {
      const tokens = await completeDeviceAuth(deviceData, version, signal)
      const now = Date.now()
      // The seat, so two people of one workspace become two accounts.
      const accountId = extractChatgptSeat(tokens)
      return {
        id: assertFallbackAccountIdAllowed(
          label || accountId || crypto.randomUUID(),
        ),
        label: label || undefined,
        type: 'oauth',
        access: tokens.access_token,
        refresh: tokens.refresh_token,
        expires: now + (tokens.expires_in ?? 3600) * 1000,
        enabled: true,
        addedAt: now,
        lastUsed: now,
        lastRefreshedAt: now,
        accountId,
      }
    })()

    return { url, instructions, completion }
  }

  // Browser flow
  const { redirectUri } = await startOAuthServer()
  const pkce = await generatePKCE()
  const state = base64UrlEncode(
    crypto.getRandomValues(new Uint8Array(32)).buffer,
  )
  const authUrl = buildAuthorizeUrl(redirectUri, pkce, state)

  const completion = (async (): Promise<IngestAccount> => {
    try {
      if (signal?.aborted) {
        throw new Error('Login cancelled')
      }
      const tokens = await waitForOAuthCallback(pkce, state, undefined, signal)
      const now = Date.now()
      // The seat, so two people of one workspace become two accounts.
      const accountId = extractChatgptSeat(tokens)
      return {
        id: assertFallbackAccountIdAllowed(
          label || accountId || crypto.randomUUID(),
        ),
        label: label || undefined,
        type: 'oauth',
        access: tokens.access_token,
        refresh: tokens.refresh_token,
        expires: now + (tokens.expires_in ?? 3600) * 1000,
        enabled: true,
        addedAt: now,
        lastUsed: now,
        lastRefreshedAt: now,
        accountId,
      }
    } finally {
      // Clean up this flow's entry. The shared server is stopped only when
      // no other flow is still in flight.
      flowCleanup(state)
    }
  })()

  return {
    url: authUrl,
    instructions:
      'Complete authorization in your browser. This window will close automatically.',
    completion,
  }
}
