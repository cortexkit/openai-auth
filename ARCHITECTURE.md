# Architecture

openai-auth lets coding agents use ChatGPT subscriptions (the Codex backend at `chatgpt.com/backend-api/codex`) with more than one account. It signs requests with a ChatGPT login instead of an API key, chooses which account serves each request, follows each account's quota, and moves work to another account when one runs out. It can also take its accounts from the Claustrum vault instead of holding credentials itself.

It runs in three hosts:

- **OpenCode 1**, as `@cortexkit/opencode-openai-auth` (`packages/opencode`). The package root is the OpenCode 1 plugin. It replaces OpenCode's built-in `openai` auth hook and sends every request itself.
- **OpenCode 2**, through the same package's `./server` export (`packages/opencode/src/v2/server.ts`). OpenCode 2 sends requests itself, over its own OpenAI driver; the plugin edits them through host hooks.
- **Pi**, as `@cortexkit/pi-openai-auth` (`packages/pi`), registering the `openai-codex` provider.

Both npm packages bundle two pieces of shared code at build time: `@cortexkit/openai-auth-core` (`packages/core`, private, never published) and `@cortexkit/common-auth`, the library all CortexKit auth plugins share. At run time they load three packages that must exist once per install: `@cortexkit/private-files`, `@cortexkit/claustrum-client` and `@cortexkit/subc-client` (kept external in each build script).

Paths below are relative to the repository root.

## Where state lives

On OpenCode (both versions share the files):

- **Account roster:** `openai-auth.json` in OpenCode's config folder (`OPENCODE_CONFIG_DIR`, else `$XDG_CONFIG_HOME/opencode`, else `~/.config/opencode`), or the file `OPENCODE_OPENAI_AUTH_FILE` names. It holds no credential. Separate installs and processes that haven't moved their preferences still use the roster's legacy settings.
- **The runtime folder:** the state file `openai-auth-state.json` (tokens), the vault folder `openai-auth-vault/` (enrollment, roster) and the Codex sessions files (`openai-auth-sessions.json` for OpenCode 1, `openai-auth-sessions-opencode2.json` for OpenCode 2). They live in `$XDG_STATE_HOME/cortexkit/openai-auth/opencode/` (default `~/.local/state`) for the config folder `~/.config/opencode`, and in `.../opencode-<16 hex>/` for any other config folder. Older installs kept them in the config folder; a one-time move takes them out (see Runtime folder move). `OPENCODE_OPENAI_AUTH_STATE_FILE` overrides the state file.
- **Machine-wide, beside the runtime folders** in `$XDG_STATE_HOME/cortexkit/openai-auth/`: `sidebar-state.json` (the sidebar snapshot and seven-day session pins; `OPENCODE_OPENAI_AUTH_SIDEBAR_STATE_FILE` overrides it), `processes/<pid>.json` (process heartbeats) and `rpc/` (loopback RPC port files).
- **OpenCode's own login slot:** OpenCode 1's `auth.json`, key `openai`. Before the pool migration it holds the main account's login; after it, a placeholder that is never sent. OpenCode 2's credential table only ever receives a placeholder.

On Pi, `openai-auth.json` lives in Pi's agent folder (`PI_CODING_AGENT_DIR`, else `~/.pi/agent`; `PI_OPENAI_AUTH_FILE` overrides it). The state file and vault folder sit beside it (`PI_OPENAI_AUTH_STATE_FILE` overrides the state file). Pi's own login stays in Pi's `auth.json`. None of Pi's files move.

OpenCode 1, OpenCode 2 and Pi use the separate [shared settings file](docs/configuration.md#settings), `openai-auth.jsonc`, once their preferences have moved there. `packages/core/src/settings-definition.ts` declares those preferences, and `settings-port.ts` handles writes. The shared file never holds account records.

`packages/opencode/src/core/account-paths.ts` and `packages/pi/src/store-paths.ts` resolve account-store paths; `packages/core/src/settings-install.ts` decides which installs use shared settings and where. Store code takes paths as arguments and resolves nothing, so a lock and the write it guards can never disagree about which file they mean.

## Terms

- **Account pool, row:** the shared account store from `@cortexkit/common-auth/store`. Each account is a row with its credential, its ChatGPT identity and its quota. Row `main` is the account that used to be OpenCode's own login; the others are fallbacks.
- **Migrated install, legacy path:** an OpenCode install whose accounts have moved into the pool. Before that, OpenCode 1 serves the main account from its login slot and fallbacks from the old roster (the legacy path in `packages/opencode/src/index.ts`); OpenCode 2 serves nothing from the plugin.
- **Placeholder:** a fixed non-secret value written into a host's login slot so the host routes requests through the plugin. It's never sent to a provider.
- **Vault mode:** the host is enrolled with the Claustrum vault. Only the OpenAI accounts the vault grants this host are used; local accounts are left untouched on disk.
- **Hosted mode:** Thalamus started the host with `CORTEXKIT_VAULT_HOST=thalamus` and provides a vault connection. It's vault mode without an enrollment of the host's own.
- **Route:** a vault account as a routing row. It holds no token.
- **Receipt:** what the vault returns for one send: a token and the record version it came from.
- **Roster:** the vault accounts this host saw on its last list, with their quota, order and declined state (`<host>-roster.json` in the vault folder). It holds no token.
- **Routing mode:** `ordered`, `main-first`, `fallback-first` or `sticky-balanced`, set in `/openai` → Routing. The shared key is `routing_mode`; the legacy field is `routing.mode`.
- **Pin:** in sticky-balanced, the account a session was placed on.
- **Admission:** whether an account may serve a request now, judged from its quota, killswitch floors, limit marks and credential.
- **Killswitch floor:** a minimum percentage of a quota window an account must keep; below it, the account is not admitted.
- **Limit mark:** a record that an account hit a usage or rate limit, with when it resets.
- **Confirmed reset:** a reset time the provider stated. Only a confirmed reset can keep a session waiting on the same account.
- **Owned request:** a request the plugin acts on: its placeholder is the active credential. Every other request passes through untouched.
- **Output started:** the provider has sent part of the answer (text, reasoning or a tool call) that the host may already have shown or acted on.

## Code map

| Layer | Where | Role |
|---|---|---|
| OpenCode 1 plugin | `packages/opencode/src/index.ts` | Auth loader and fetch override, legacy path, applies shared model rules, quota recording, sidebar writes, the `/openai` command hook. |
| OpenCode 1 request path | `packages/opencode/src/core/pool-request.ts` | Routes one request over pool rows or vault routes. |
| Codex wire | `packages/opencode/src/codex-request.ts`, `codex-sessions.ts` | Rewrites requests into Codex's shape; keeps each session's thread id across restarts, and on OpenCode 1 its pinned reasoning effort and updates too. |
| OpenCode 1 transports | `packages/opencode/src/ws.ts`, `ws-pool.ts`, `raw-ws*.ts` | Optional WebSocket transport with continuation, prewarm and HTTP fallback. |
| OpenCode 2 plugin | `packages/opencode/src/v2/` | `setup.ts` wires the pool, vault and hooks; `adapter.ts` answers common-auth's OpenCode 2 installer; `codex-wire.ts` rewrites HTTP bodies and WebSocket frames. |
| Pi extension | `packages/pi/src/` | `index.ts` registers the provider; `runtime.ts` and `pool-request.ts` route each request; `pool-source.ts` reads Pi's pool. |
| Shared core | `packages/core/src/` | Account store wrappers, settings, OAuth, routing rules, limits, quota, the vault, reset credits, the `/openai` menu, redaction. Codex model rules, body shaping, HTTP helpers and dump-size scanning also live here. |
| Pool and migration | `packages/opencode/src/core/pool-*.ts`, `host-slot.ts`, `version-fence.ts`, `process-heartbeat.ts` | Reading the pool for requests, migrating into it, adopting later logins. |
| Runtime layout | `packages/opencode/src/core/runtime-layout.ts`, `account-paths.ts` | The one-time move of runtime files out of OpenCode's config folder. |
| Hosted model list | `packages/core/src/model-facts.ts` | The ChatGPT models, limits and efforts from the file `CORTEXKIT_MODEL_FACTS` names, instead of the built-in tables. Read again when the file changes: on OpenCode 2 each time the host runs the plugin's model rules, on Pi every five seconds. |
| Model list trust | `packages/core/src/catalog-trust.ts` | Refuses every model send, retries, resends and keep-warm replays included, once the model list Thalamus started the host with is withdrawn, replaced or can't be checked. Off unless `CORTEXKIT_MODEL_FACTS_TRUST` names a trust file. Quota polls are not checked. |
| Certificate failures | `packages/core/src/certificates.ts` | Replaces a certificate error of the plugin's own requests with one finished text for the person. The failure is final and never marks, delays or replaces an account; a request that no account can take because of one ends with that text. |
| Keep-warm | `packages/core/src/cachekeep.ts`, `packages/opencode/src/v2/cache-keep.ts`, `packages/pi/src/cache-keep.ts` | Replays a session's last request to keep its prompt cache alive. |
| Sidebar and RPC | `packages/opencode/src/sidebar-state.ts`, `tui.tsx`, `tui/`, `rpc/`, `v2/sidebar-publisher.ts` | The quota sidebar, its state file, and the loopback RPC between server and TUI. |
| Setup | `packages/opencode/src/bin.ts`, `setup.ts` | `opencode-openai-auth setup`, over `@cortexkit/common-auth/setup`. |

`STRUCTURE.md` has the directory map and where to add new code.

## A request, per host

**OpenCode 1.** The auth loader returns a `fetch` that receives every OpenAI request. It reads the vault's authority first. In vault or hosted mode the request goes to `servePooled`, which routes over vault routes alone. Otherwise, if OpenCode's slot holds the pool placeholder and the install is migrated, `servePooled` routes over pool rows. Otherwise the legacy path serves the slot's own login and the old fallback roster. Each path rewrites the request into Codex's shape, sends it over HTTP or the optional WebSocket transport, records quota from the response, and writes the sidebar.

**OpenCode 2.** `v2/setup.ts` runs once per location (project). It builds the pool source over the same files OpenCode 1 uses, starts the migration lifecycle, connects the vault, and installs common-auth's OpenCode 2 hooks with openai-auth's adapter. The host sends the request; the hooks choose the account (`chooseAccount`), set its bearer and `chatgpt-account-id`, rewrite the body or WebSocket frame, read quota from headers and `codex.rate_limits` frames, and decide retries. Title, compaction and generate requests follow the session's current account (`v2/session-accounts.ts`). An install that hasn't migrated yet migrates on the first OpenCode 2 start, behind the same version fence as on OpenCode 1. Until then the pool serves nothing, pool requests are refused locally, and a credential that isn't the plugin's placeholder passes through untouched.

**Pi.** Pi hands each `openai-codex` request to the extension with the token of Pi's own login. That login is routed as row `main` and the pool rows are fallbacks (`packages/pi/src/main-account.ts`). The runtime picks the account and streams through pi-ai's Codex stream with that account's token; pi-ai derives `chatgpt-account-id` from the token. In vault mode Pi's slot holds a placeholder and only vault routes serve.

**Idle quota.** Each host uses the same renewable lease per account store for background quota refresh. The lease holder saves new pool readings before releasing it, so the next process can skip recently read accounts. OpenCode 2 and Pi recheck local authority during each pass and stop their timers at shutdown. Pi's idle pass never resolves, refreshes or polls its native login.

**Pi reset credits.** In local mode, `/openai` previews and redeems reset credits for enabled OAuth pool accounts and for native `main` when Pi has supplied its token. The reset ledger lives in the plugin's account store, not Pi's `auth.json`. Sticky routing uses the balance returned by the subsequent quota check only among accounts that passed admission.

## Codex wire shape

`prepareCodexRequest` (`packages/opencode/src/codex-request.ts`) makes a request look like it came from the official Codex CLI: Codex headers and client version (`CODEX_VERSION`), a UUIDv7 thread id per host session and turn id per user turn, turn metadata, and Codex's body key order. The thread id doubles as the prompt-cache key, so `codex-sessions.ts` stores it per session (never a token, account or message text) and a restart keeps the cache. OpenCode 1's file also keeps each session's pinned reasoning effort and its later changes, so a chat that changed effort midway sends the same prefix after a restart; it's saved in the background when that state changes. OpenCode 2 and Pi keep effort changes in the host's own history.

- **Reasoning effort:** on OpenCode 1, OpenCode 2 and Pi, GPT-6 and later requests keep the effort the session opened with, and a later change travels as a `configuration_update` input item before the new user turn. A changed request-level effort would invalidate the cached prefix. Title, compaction and summary requests do not participate.
- **Responses Lite:** a compact request shape for the models the backend marks Lite (`RESPONSES_LITE_MODELS`). It is off by default; set `responses_lite` in shared settings (`responsesLite` in OpenCode's legacy store). OpenCode 2 uses the Lite shape only over HTTP.
- **Models:** `codexOAuthModelListed` and `codexOAuthModelLimit` in `packages/core/src/codex-models.ts` decide which models a ChatGPT login is offered and their context windows. OpenCode 2 applies the same rules through `v2/models.ts`. Pi registers its own fixed model list.

## Transports and no replay

OpenCode 1 sends over HTTP by default. With `web_sockets` on, a session reuses a socket (`ws-pool.ts`), prewarms a new user turn, and chains turns with `previous_response_id`; `raw_web_socket` switches to the hand-rolled client in `raw-ws-bun.ts` or `raw-ws-node.ts`. The legacy store uses `webSockets` and `rawWebSocket`. A socket that can't serve falls back to HTTP for the session, and a request too big for a WebSocket frame (close 1009) is sent again over HTTP if nothing has streamed yet. OpenCode 2 uses the host's own HTTP and WebSocket transports. The plugin wraps `globalThis.WebSocket` there to watch its own Codex sockets: a ping tells a lost network path from a quiet model, and a socket on a lost path is closed so the host continues the turn (`v2/socket-watch.ts`). Pi uses pi-ai's Codex stream with a WebSocket shim (`packages/pi/src/raw-ws-node.ts`).

**No replay after output.** The host keeps what it has shown. Replaying a request can duplicate that output or re-run tools; each host handles an interrupted turn differently:

- On OpenCode 1's WebSocket path, a failed attempt surfaces as a retryable error only while no output frame has arrived (`emittedOutput` in `ws.ts`). OpenCode then sends the request again, and routing can move it to another account. After output, the stream ends with the fixed `TERMINAL_AFTER_OUTPUT_MESSAGE`, which OpenCode does not retry.
- On OpenCode 2, an attempt refused before output can retry on another account. After output, the turn continues only when the reply was cut mid-read (an HTTP body read failure, or a WebSocket that dropped with no terminal frame), on the same account, after routing and quota are checked again. The host then keeps the shown output and continues in a new assistant message. If that continuation meets a proved 5-hour or weekly limit before it shows output of its own, the plugin marks the limit `exhausted`, the reply is no longer held to its account, and routing picks the account that goes on, as after any proved limit. Any other limit, a payment refusal, an error status or a mixed session still ends the turn, and so does any limit in an attempt that has already shown output.
- Pi holds lifecycle events until an attempt produces text, reasoning or a tool-call event, or ends. Before output, account routing and the host's retry policy still apply. After output, the plugin does not resend the attempt. A cut connection ends a primary or helper stream with fixed, retryable text; other failures use fixed terminal text. Pi's agent can retry a cut because it drops the failed reply from model context and does not run its tool calls, although the partial reply stays visible. A new primary send goes through routing again. This does not change pi-ai's own WebSocket recovery: when the server no longer has the previous response a follow-up frame chains from (`previous_response_not_found`), pi-ai resends the full conversation itself before any output.

## Accounts and the pool migration

The pool is one store for both OpenCode hosts and a separate store for Pi. OpenCode requests read through `PoolAccountSource` (`packages/opencode/src/core/pool-account-source.ts`). Rows are read without a lock and re-read only when the files change. When a token is due for refresh, the normal request path starts the refresh in the background unless the access token or expiry is missing, or at most one minute of validity remains. In those cases the request waits for a due refresh, unless refresh backoff prevents it. Quota from responses is merged in memory at once and written to the store in the background.

The migration (`packages/opencode/src/core/pool-migration.ts`) moves the slot's login and the old roster into the pool and writes the placeholder into the slot. It never runs on the request path; `pool-lifecycle.ts` runs it in the background and retries on a backoff, then keeps adopting logins that later land in the slot.

- **Crash safety:** the slot keeps the only unmoved copy of its credential until the pool holds it and a reload proved it. The placeholder is written only if the slot still holds the exact pair that was read, and a durable pending-transfer record says whether an interrupted transfer happened.
- **The version fence** (`version-fence.ts`): the migration runs only while every live openai-auth process is this version or newer, because older versions refresh the slot's token by their own rules and OpenAI refresh tokens are single-use. Processes are found by heartbeats and RPC port files. A record older than this boot (by more than five minutes) doesn't count, since a reused pid isn't the old process.
- **Paused in vault mode:** no migration or adoption runs while the host is enrolled, so the slot and account files stay byte-identical.

## Vault mode and hosted mode

`OpenAiVault` (`packages/core/src/vault.ts`) is one host's view of its OpenAI accounts in the Claustrum vault, built on common-auth's `ClaustrumConsumer`. OpenCode and Pi enroll separately (`openai-auth-opencode`, `openai-auth-pi`), only from setup surfaces: Connect in `/openai` → Vault, the `opencode auth login` menu, or `opencode-openai-auth setup`. The operator approves the request with `ck`.

- **Exclusive:** while enrolled, the vault's routes are the only accounts routed. No pool row, slot login or Pi login is used, refreshed, polled or warmed. A request no vault account can serve is refused locally with a fixed vault-mode message; there is no fallback to local accounts.
- **One token per send:** a route holds no token. Each send asks the vault (`send`), so a revoked enrollment or a changed record takes effect on the next request. A 401 on a served credential is reported to the vault with the record version that send used, and nothing else is reported.
- **Last good token:** when the vault can't be reached, common-auth's consumer can reuse the token last served for an account from memory, but only while more than one minute remains before expiry. An explicit vault refusal drops it at once.
- **First roster:** a request in vault mode waits at most 2 seconds (`VAULT_FIRST_ROSTER_WAIT_MS`) for the vault's first account list.
- **Quota:** read from insula when insula has a reading for the account, else polled from the provider. Quota from responses is recorded into the roster, and the `x-codex-*` headers of each vault-served reply are also reported to the vault, so insula sees them without polling.

Hosted mode follows `vaultAuthority` from common-auth. When the environment has exactly `CORTEXKIT_VAULT_HOST=thalamus`, the authority is `host`. The consumer then connects only through the client Thalamus installs at `globalThis[Symbol.for('cortexkit.vault')]` (plugin id `openai-auth`). It reads no enrollment token file and refuses Connect, Disconnect and setup with common-auth's `VAULT_HOST_CONNECT_REFUSAL`. Menus show "Served by Thalamus". With the marker set and no relay, requests are refused as in vault mode. Synchronous checks use `isVaultHosted()` in `vault.ts`.

## Routing and admission

`packages/core/src/pool-routing.ts` holds the routing both hosts use, over common-auth's routing library. The library judges admission and order, places and moves sticky sessions, and decides when a pinned session must leave its account. openai-auth adds what the library has no input for:

- **The last path:** when admission leaves no account, the request can still go to a prepaid account refused for a full window or spent credit budget. An account refused for unknown quota never takes this path; unknown quota blocks. Shared admission and sticky routing treat a full quota window with a future reset as exhaustion only with prepaid billing (a recorded spending cap, available or unlimited credits). Without prepaid billing the reading does not block admission on its own, and its percent remains unchanged for floors and weights.
- **No-replay gate:** a request that can't be sent twice goes to one account and is never retried on another.
- **Prepaid credits:** an account whose free quota is used up but whose workspace credits are usable serves only when no account has free quota left.

The ordered modes try the next admitted account on a configured fallback status (default 401, 403 and 429). Sticky-balanced keeps a session on its pin until the account is confirmed unable to serve. It places a new session on the account with the least quota pressure, including pending placements (`packages/core/src/pool-session-pins.ts`). OpenCode 2 selects before it sees the request body, so it counts placements in equal units rather than measuring input bytes. Pins live in `sidebar-state.json` for seven days on OpenCode 1. OpenCode 2 keeps them in memory (`v2/pins.ts`) and only projects them to the sidebar file. Pi keeps them in memory for the process.

On OpenCode 2 in vault mode, when Thalamus's routing accessor (`globalThis[Symbol.for('cortexkit.routing')]`) is present, routing decides which vault account serves (`packages/core/src/vault-routing.ts`, `v2/adapter.ts`). OpenCode 1 doesn't ask, because Thalamus never starts an OpenCode 1 host.

- **Placement:** a session's first request of any kind asks, and so does the first primary request of every user turn, offering every vault account the vault serves and the user's killswitch floors allow, including accounts with no quota reading. A title asks but never records its account. The routing handle's optional `account_choice()` returns an opaque string that changes when a choice takes effect or is taken back. With that string, primary steps ask with `step: 'main'`; they ask again if the string or model changed, or if the current account was picked for paid credits. Other steps keep using the turn's account.
- **Final pick:** routing's answer is the account used, whatever the plugin's own quota plan says. The first placement of an unpinned request has one exception, before anything is sent or shown. When the vault says that the chosen login needs attention, or that the computer that holds it is away and no valid token is left, the plugin asks routing again without that login. If no login is left, it asks for sign-in only when the vault said one of the excluded logins needs a new sign-in. Other vault refusals and routing refusals stop the request; it never falls back to local order after routing names an account. With no initial answer, the session keeps its account, or the plugin chooses when it has none.
- **Missing vault login:** a `not_found` refusal ends the request and refreshes the account list for later requests without waiting, because the vault gives the same answer when the whole enrollment is revoked.
- **Short limits:** a 429 that doesn't prove a usage limit, or a 403, is reported as `transient_backoff`. The request then waits and retries on the same account, through a host-retry hold.
- **Proved 5h/7d limits:** reported as `exhausted`, then asked again with `mode: 'continue'`. Routing answers with another account, this one, a hold on this one within openai-auth's own wait cap, or a refusal. A hold longer than the cap stops the request. The question offers every vault account the killswitch floors allow, with no regard to the plugin's own limit marks or to what the request already tried, plus the account that just hit the limit.
- **Waiting for an account after a limit:** routing can answer `concurrency_full` with a time to ask again, for example with `reason: "saved_reset"` while Thalamus spends a saved reset. The request then waits and asks the same question again, reading accounts, settings and floors fresh each time, until routing names an account or refuses, for at most ten minutes. It uses the same code as the wait at the start of a turn, and depends on neither the same-account wait setting nor the prompt cache. On OpenCode 2 it runs inside the retry hook, which gets no signal for the run, so the session's interruption, next prompt or deletion ends it (`interruptSession`, `beginTurn` and `forgetSession` in `v2/adapter.ts`).
- **The pick after a limit:** the named account is used even if it's the one that hit the limit; an old limit mark doesn't block it. Routing can name an account a moment before the reading that reopened it reaches the plugin. If the old reading puts the account below its floor, or on prepaid credits, the plugin asks for a new one for up to five seconds (`settleRoutedReading`) before it applies the floor.
- **Refused bodies:** a vault-served 403/429 body is read at most 64 KiB within 2 s. Past either bound the host gets a fixed diagnostic text instead of a cut body.
- **No accessor:** nothing changes and nothing is parsed.
- **Pi:** when Thalamus owns the vault connection, Pi asks before every primary stream because Pi does not mark user-turn boundaries. Explicitly uncached helper streams do not ask for placement. Pi offers the vault's usable subscription logins except those below the minimum remaining quota enforced by an enabled killswitch. It uses routing's pick without falling back to a local pin or order. An initial missing answer keeps Pi's own placement; a routing refusal ends the request. Continuation after a proved usage limit still uses `mode: 'continue'`, with the same wait and pick as on OpenCode 2. That wait needs no screen; with one, Pi shows it as working text. Escape or a newer request of the session ends it, and one request follows at most ten picks after limits.

## Limits and same-account waits

The shared limit policy (`@cortexkit/common-auth/limits`, adopted in `packages/core/src/limit-*.ts` and `packages/opencode/src/core/limit-source.ts`) records limit marks per account and per login, and decides after a limit whether to wait on the same account or switch.

- **Provider proof of exhaustion:** a `response.failed` frame naming the primary or secondary window, or a `usage_limit_reached` error, confirms a provider limit. A bare 429 is a short cooldown, not exhaustion. A full reading with a future reset can only supply confirmed reading-based limit evidence for a prepaid account.
- **Wait or switch:** an ordinary same-account hold needs a confirmed reset before the session's prompt cache would expire. Switching accounts loses the cache. **Longest wait on the same account** caps the hold: `max_same_account_wait` in shared settings takes `"off"`, `"15m"` (default), or `"cache"`. The legacy field `routing.maxSameAccountWait` takes `0`, `15`, or `"max"`. The cache lifetime is 30 minutes for GPT-5.6 and later and 5 minutes for older models (`ttlForModel` in `packages/core/src/session-cache-activity.ts`). A session waits at most once per user turn. The separate [`wait_for_reset` setting](docs/configuration.md#routing-wait-and-log-level) can allow a wait when all accounts are blocked even if ordinary same-account waits are off.
- **Per host:**
  - OpenCode 1 doesn't wait inside the plugin; it returns a 429 with `Retry-After`, and OpenCode's retry goes to the same account.
  - OpenCode 2 holds the retry through the host's retry hook.
  - Pi waits in the plugin with a countdown that Escape cancels, and doesn't wait without a screen.
  - Before a send that follows a wait, every host checks admission, the credential and the ChatGPT identity again.
- **Persistence:** marks are stored with the pool or the vault roster through common-auth's registry. Loading them is time-boxed, and if tracking can't load, the request is still served with tracking off.

Refusal texts are fixed and carry no account label or number, because OpenCode 1's retry policy matches error text and could retry a local refusal forever.

## Quota

Quota arrives three ways and is normalized into one snapshot shape (`packages/core/src/quota-normalize.ts`):

- **Response headers:** `x-codex-*` on HTTP responses.
- **WebSocket frames:** `codex.rate_limits`, attributed to the account that opened the socket, never to a shared global.
- **Polling:** `wham/usage` (`whamUsageFn` in `packages/core/src/provider.ts`), or insula in vault mode.

Readings carry their own time and merge per window by the newer reading. A background poll (`packages/opencode/src/core/background-quota-refresh.ts`) refreshes idle accounts under a cross-process lease, so only one process polls at a time. Unknown quota blocks admission, so every account gets a poll as soon as a process sees it. Workspace credits and the spend-control budget are read with the windows. The request path never waits on quota bookkeeping.

## Cache keep-warm

The Codex backend evicts an unused prompt cache after a while. Keep-warm (off by default; `/openai` → Cache) replays a session's last real request with `store: false` and its output-token caps removed, shortly before the cache would expire. Common-auth's `CacheKeepManager` owns scheduling, caps and backoff; `packages/core/src/cachekeep.ts` builds the HTTP replay and sets the per-model profiles. OpenCode 2 runs one manager per account store in the process (`v2/cache-keep.ts`). Pi captures only clean primary completions. It replays the full logical prefix over HTTP at the foreground endpoint, even after a WebSocket delta, without changing the socket's continuation. A warm goes only to the account that serves the session now, with a fresh credential that still signs in as the captured ChatGPT account. A successful warm extends the cache lifetime the router considers when deciding whether to wait for the serving account's quota to reset.

OpenCode 2's WebSocket mirror (`v2/frame-mirror.ts`) keeps a conversation as packed JSON items and a packed set of request fields. A completed step appends only the new items; the keep-warm target shares that snapshot instead of holding a second serialized conversation. The adapter uses the capture's model for scheduling and reconstructs the body when the warm is due. String captures, including HTTP captures, are packed by the manager. Both bounds still count the uncompressed bytes.

## Commands, sidebar and RPC

`/openai` is the one command on all three hosts (`createOpenAiMenu` in `packages/core/src/commands.ts`): accounts, quota, routing, minimum remaining quota for admission, cache, diagnostics, vault, reset credits and session pins. It's built on common-auth's shared command menu. OpenCode adds its dumps and logging; Pi adds its own login. An install that needs migration shows a migration notice instead.

On OpenCode 1, the server process writes `sidebar-state.json` and the TUI (`packages/opencode/src/tui.tsx`) reads it. The `/openai` dialog travels over a loopback HTTP RPC (`packages/opencode/src/rpc/`) on `127.0.0.1` with a per-process bearer token; port files live under the RPC folder per project. On OpenCode 2, `v2/control-plane.ts` registers the command and `tui/v2.tsx` drains the dialog for the displayed session. The sidebar component is common-auth's shared quota sidebar.

## Runtime folder move

OpenCode 2 watches its config folder, so files the plugin rewrites every few seconds must not live there. `packages/opencode/src/core/runtime-layout.ts` moves the state file, the vault folder and the sessions files to the runtime folder once, at plugin startup or during the initial layout check in a real setup run. `setup --dry-run` skips layout preparation and leaves the installation unchanged.

- **One layout per process:** a process fixes its layout for a config folder before it builds the vault, the store or a sessions store, and never switches while it runs, because a live switch would race writes already in flight.
- **When it may move:** only while no live process could still write the old files (an older version, or one on the legacy layout, read from the heartbeats). A process that can't record its choice in its heartbeat refuses to start.
- **How:** under the layout lock and every data lock it copies, byte-verifies, writes `layout.json` last, and removes only byte-identical old files. A process with a path override never moves files.
- **After the move:** an old state or vault file that reappears refuses the start with a fixed message naming both paths. A reappeared sessions file only warns.

## Logging, dumps and redaction

The logger (`packages/core/src/logger.ts`, file set by `packages/opencode/src/logger.ts`) writes to `opencode-openai-auth.log` by default (`OPENCODE_OPENAI_AUTH_LOG_FILE`, `OPENCODE_OPENAI_AUTH_LOG_LEVEL`). It redacts bearer tokens, JWTs, API keys and ChatGPT account ids, and rotates the file at 5 MiB. Request dumps (`packages/opencode/src/dump.ts`, off by default) go to `opencode-openai-auth-dumps`, capped at 512 MiB with the oldest removed first, and are redacted the same way. Both defaults come from `packages/opencode/src/diagnostics-dir.ts`: the temp folder on macOS and Windows, where each account has its own, and the account's private `$XDG_STATE_HOME/cortexkit/openai-auth/` on Linux, because all accounts there share `/tmp`. Error bodies are scrubbed by `packages/core/src/util/credential-redaction.ts` before they reach the host. Transport lifecycle and stream failures log at normal levels whether or not dumps are on.

## Load-bearing invariants

1. **No replay after output.** A request whose output started is never sent again by the plugin, except OpenCode 2's same-account continuation of a cut read. Pi can start a new attempt after a transport cut because its agent excludes the failed reply from model context and never runs that reply's tool calls.
2. **Vault mode is exclusive.** Enrolled or hosted, no local account is used, refreshed, polled, warmed or written, and a request no vault account serves is refused, never sent locally.
3. **The request path never waits on bookkeeping.** Quota writes, sidebar writes, usage reports and `lastUsed` stamps run after the reply is handed back and never block or fail a request.
4. **Unknown quota blocks.** Admission never treats a missing reading as headroom.
5. **One refresh per token family.** OpenAI refresh tokens are single-use, so two refreshes of one token log the account out. Token refreshes take the store's locks, and the pool migration waits behind the version fence so an older version never refreshes a token the pool also refreshes.
6. **Fixed refusal texts.** Refusals carry no account label, id, number or provider text, because OpenCode 1 retries errors whose text matches its patterns.
7. **Store code takes paths as arguments.** Account-store path selection lives in `account-paths.ts` and `store-paths.ts`; shared settings resolve separately in `settings-install.ts`.
8. **Credentials never cross into logs, dumps, the sidebar, RPC payloads or menus.** Menu payloads project account fields explicitly, and every output path is redacted.

## Failure handling

- **Vault unreachable:** an account can serve with a retained token only while more than one minute remains before expiry. Without a usable token, the request is refused with a fixed message.
- **No account can serve:** the last path can try an exhausted prepaid account. With none, the request is refused locally; on OpenCode 1 the refusal is a 429 whose `Retry-After` comes from the blocking reset.
- **Store lock contention:** request-path reads stay lock-free and fall back to the last snapshot; background writes log at warn. When a due refresh needs a lock, an OpenCode request waits if the access token or expiry is missing, or at most one minute of validity remains. Refresh backoff still applies.
- **Limits state unreadable:** requests are served with tracking off and a warning logged once.
- **WebSocket failure:** before output, retried or moved to HTTP; after output, ended with the fixed message (OpenCode 1).
- **Sidebar, RPC or dump failure:** logged at warn and ignored; a turn never fails for them.

## Further reading

`docs/` has the user documentation: `accounts-and-routing.md`, `vault.md`, `transports.md`, `cache-keep-warm.md`, `commands.md`, `configuration.md`, `opencode-2.md`, `troubleshooting.md`, and `limit-policy-conformance.md` (the per-host limit behaviour ledger). `docs/development.md` and `docs/release.md` cover working on and releasing the plugin. `packages/opencode/src/WEBSOCKET.md` describes the OpenCode 1 WebSocket transport.
