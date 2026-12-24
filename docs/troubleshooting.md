# Troubleshooting

## Logging

The OpenCode plugin writes a leveled, secret-redacting, size-rotating log:

| Setting | Where | Default | Purpose |
| --- | --- | --- | --- |
| Log level | Diagnostics section of the plugin's [`/openai` slash-command menu](commands.md#the-openai-command) or `OPENCODE_OPENAI_AUTH_LOG_LEVEL` | `info` | One of `error`, `warn`, `info`, `debug`, `trace`. The menu changes it immediately, without a restart, and saves it. |
| Log file | `OPENCODE_OPENAI_AUTH_LOG_FILE` | `opencode-openai-auth.log`, on Linux in `~/.local/state/cortexkit/openai-auth/` (or `$XDG_STATE_HOME/cortexkit/openai-auth/`), on macOS in the OS temp dir. On Windows `opencode-openai-auth/opencode-openai-auth.log` in the OS temp dir | Destination file. It rotates at 5 MB, keeping three older generations. On Windows, a custom path must be in a folder only that user can access. A refused write drops log lines, not requests or commands; shutdown warns at most once. |

Token values and authorization and cookie headers are redacted from the log. Conversation and request bodies are never written to it; request dumps are a separate, explicit opt-in.

## Request dumps

Request dumps write the final Codex request bodies and redacted request metadata, for debugging prompt-cache behavior. Turn them on in Diagnostics in `/openai`, or set `"request_dumps": true` in shared settings (`"dump": true` in a legacy store). To turn them on for one run on Linux or macOS:

```sh
CORTEXKIT_OPENAI_AUTH_DUMP=1 opencode
```

On Windows, the one-run command is `cmd /c "set CORTEXKIT_OPENAI_AUTH_DUMP=1&& opencode"`.

Dumps produce `.body.json`, `.meta.json` and, when request metadata is available, `.request.json` files. By default they go into `opencode-openai-auth-dumps`, on Linux in `~/.local/state/cortexkit/openai-auth/` and on macOS and Windows in the OS temporary directory. To choose a directory, set `dump_dir` in shared settings (`dumpDir` in a legacy store) or use `OPENCODE_OPENAI_AUTH_DUMP_DIR`.

OpenCode 1 and 2 share a default **512 MiB** dump retention cap. To change it, set `dump_max_bytes` in shared settings (`dumpMaxBytes` in a legacy store) or use `OPENCODE_OPENAI_AUTH_DUMP_MAX_BYTES`. Use a nonnegative integer byte count; `0` disables cleanup. Invalid values use the default with one warning. The background sweep evicts the oldest whole dumps, at most once every five minutes after successful writes. Recent dumps are protected for one minute, and the newest write is kept, so usage can exceed the cap. Another eligible successful write must trigger a sweep to reclaim excess bytes; while idle, the excess can persist. Unrelated files are not removed. The Diagnostics dump line shows the directory's current size and cap when you open `/openai`; it does not scan the directory during requests. See [Configuration](configuration.md#opencode-transport-and-diagnostics-settings) for default paths on Linux, macOS and Windows.

Turn dumps off after debugging: `.body.json` files contain the full rewritten prompt and request body. A menu change takes effect immediately in the editing process. Other OpenCode 1 and 2 processes using the shared file see it after their settings watcher reloads the file. A process still using a legacy store checks at its next dump decision and rereads that file only if it changed. A valid `CORTEXKIT_OPENAI_AUTH_DUMP` override wins in either case: restart a process launched with `CORTEXKIT_OPENAI_AUTH_DUMP=1` without that override to turn dumps off. Turning them off does not delete existing files. To analyze a **cache cliff**, a sudden drop in prompt-cache hits between turns, see [Development](development.md#analyzing-cache-cliffs).

## OpenCode keeps using an old build

1. Check the version in the **OPENAI** quota sidebar. Check the `@cortexkit/opencode-openai-auth` entry in the active OpenCode config (`plugin` on OpenCode 1, `plugins` on OpenCode 2). If it pins an old version, update the pin first. Clearing the cache does not change a pin.
2. On OpenCode 2, run `opencode service status` with the executable you use. Closing the window does not stop its background server or unload the plugin. Restart the service with `opencode service restart` and check the sidebar again. On OpenCode 1, quit and reopen OpenCode.
3. If the wrong build is still loaded, quit OpenCode and stop its background service if it is running. Run `opencode debug paths` with the same executable and environment to find the `cache` path. The default is `~/.cache/opencode` on Linux and macOS, and `%USERPROFILE%\.cache\opencode` on Windows. If set, `XDG_CACHE_HOME` changes the cache base.
4. In that cache, remove only the matching `@cortexkit/opencode-openai-auth@<version>` folder, under `packages/` on OpenCode 1 or `npm/` on OpenCode 2. The folder can end in `@latest` for an unpinned entry. On older OpenCode 1 installs with a shared `node_modules/`, remove only `node_modules/@cortexkit/opencode-openai-auth` if present. Leave the rest of the cache and your config alone. Start OpenCode again and confirm the version in the sidebar.

## Every request fails with a certificate error

Many company networks and some security programs inspect HTTPS traffic with a certificate authority of their own. When OpenCode or Pi doesn't trust that authority, every request fails: messages, sign-in and usage checks. The plugin then shows:

> This computer's network checks HTTPS with a certificate that OpenCode doesn't trust. Set NODE_EXTRA_CA_CERTS to your company's root certificate file and restart OpenCode. (SELF_SIGNED_CERT_IN_CHAIN)

The code in brackets can be another one, such as `UNABLE_TO_VERIFY_LEAF_SIGNATURE`. For requests that OpenCode or Pi sends itself, such as the messages of OpenCode 2, you see the program's own text: `unable to verify the first certificate`, `self signed certificate in certificate chain` or, in Pi run by Node.js, only `fetch failed`.

Your browser can work all the same, because it uses the computer's own list of certificate authorities. Pi run by Node.js doesn't unless you tell it to.

**The setting that works for every host** is `NODE_EXTRA_CA_CERTS`: the full path of a PEM file with your company's root certificate. Ask your IT department for the file. Then set the variable where OpenCode or Pi starts and restart it:

- **Linux and macOS**, in the startup file of your shell (for fish, use `set -Ux NODE_EXTRA_CA_CERTS /path/to/company-root.pem` once instead):

  ```sh
  export NODE_EXTRA_CA_CERTS=/path/to/company-root.pem
  ```

- **Windows**, in Command Prompt; then open a new terminal:

  ```bat
  setx NODE_EXTRA_CA_CERTS "C:\path\to\company-root.pem"
  ```

- **OpenCode 2** runs a background service that doesn't see a change in your terminal. Set it there, too:

  ```sh
  opencode service set env NODE_EXTRA_CA_CERTS /path/to/company-root.pem
  opencode service restart
  ```

**Pi run by Node.js**, when your computer already trusts the authority: `NODE_USE_SYSTEM_CA=1` is enough and needs no file. It needs Node.js 24.6 or newer, or 22.19 or newer in version 22.

The same text can say that the server's certificate isn't valid today, or that it belongs to another address. Then check the computer's date and time, or the proxy and the addresses in your settings.

A certificate error is never held against an account: it isn't marked, signed out or delayed, and serves again as soon as the certificate is trusted. The plugin always checks certificates and has no setting to turn that off.

## Problems with stored credentials

If OpenCode refuses startup because old and runtime credentials conflict, follow the [runtime-file recovery steps](configuration.md#the-move-from-opencodes-config-folder) before moving either copy.

The **Auth doctor** in the `opencode auth login` menu checks stored credentials and offers repairs; see [Commands](commands.md#from-a-terminal-without-a-tui-session). If it reports an [untagged pool placeholder](accounts-and-routing.md#the-account-pool) or [old vault tombstone](vault.md#leftovers-from-earlier-versions), a login has been replaced by a marker, not a usable token. Follow the linked migration or vault guidance to restore access.

## Vault connection files could not be read

> Request refused locally: the vault connection files for this host could not be read, so local accounts are not used. Check the plugin log, or move the plugin's files to a plain folder.

Look for `vault authority` with `unreadable` in the plugin log. On Windows, the plugin refuses private files if any part of their path is a link or junction; the log identifies the path that failed the check. Replace the link or junction with a plain folder, or point `PI_OPENAI_AUTH_FILE` and `PI_OPENAI_AUTH_STATE_FILE` (in OpenCode, `OPENCODE_OPENAI_AUTH_FILE` and `OPENCODE_OPENAI_AUTH_STATE_FILE`) at files in a plain folder. The vault connection files are next to the account state file, under `openai-auth-vault`. Changing those overrides does not move Pi's own `auth.json` or make a linked Pi agent folder safe to write there.

## OpenCode 2 says `Model unavailable` or `OPENAI_API_KEY is not set` after upgrading from OpenCode 1

If you used openai-auth on OpenCode 1, its `auth.json` holds the plugin's placeholder under `openai`. The first time OpenCode 2.3 or later starts with a new database, it imports that file and makes the placeholder your active OpenAI sign-in. The placeholder isn't a usable login, and openai-auth doesn't treat it as one of its own sign-ins, so OpenCode fails the request before it is sent:

- `Model unavailable: openai/gpt-5.5` (older models, which OpenCode hides for ChatGPT sign-ins)
- `OPENAI_API_KEY is not set` (newer models)

To fix it, sign in once with **ChatGPT (openai-auth pool, browser)** or **ChatGPT (openai-auth pool, headless)** (see [Signing in](opencode-2.md#signing-in)), or **ChatGPT accounts in the vault** if you use the vault. That makes the plugin's own sign-in active; your accounts are already in the pool, so nothing else is needed. openai-auth can't detect this state itself: OpenCode 2 doesn't tell plugins which sign-in method is active.

## `Failed to authorize` after the account menu

The `opencode auth login` account menu saves your change itself, then reports a failed sign-in to prevent OpenCode from recording an extra account as its main login. OpenCode prints `Failed to authorize` for that response, even though the menu change was saved. Open the plugin's `/openai` menu to see the result.

## OpenCode 1 returns a local quota response

A confirmed usage limit can return a local 429 instead of moving the conversation to another account. The message says that waiting keeps the conversation's prompt cache, and `Retry-After` gives the remaining wait in whole seconds (rounded up). The fetch call does not sleep. This happens only when every confirmed blocking window resets within the same account's remaining cache lifetime and **Longest wait on the same account** setting. An account below the killswitch's configured minimum remaining quota, or a longer live account-wide pause, prevents this hold; a generic 429 or Retry-After header alone does not prove exhaustion.

A reissued request before the target gets the remaining delay, not a new wait. At the target, the plugin checks the account, credentials, cache activity and current quota blockers again. A changed model or login, forgotten session, expired cache, disabled waiting or killswitch rejection discards the hold and uses normal routing. WebSocket failures still use the stream's existing retry path; they do not create an HTTP hold.

When admission permits no account to send, the local response is separate from a same-account hold. With waiting enabled, a fresh known release supplies a setting-capped Retry-After; the message's reset time describes the actual quota release, which can be later. Unknown or stale reset evidence gets only a five-minute retry hint. **Don't wait** returns a non-retryable 412 with no Retry-After. Unknown quota keeps its separate five-second checking response. Provider responses outside the configured ordered fallback statuses, credential refusals and refusals by the vault to serve a credential keep their existing behavior.
