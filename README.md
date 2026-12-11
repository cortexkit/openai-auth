# CortexKit OpenAI Auth

CortexKit OpenAI Auth lets [OpenCode](https://opencode.ai) (versions 1 and 2) and Pi use a ChatGPT Plus or Pro subscription through the OpenAI Codex backend, instead of a pay-as-you-go API key. It ships as two packages: `@cortexkit/opencode-openai-auth` for OpenCode and `@cortexkit/pi-openai-auth` for Pi.

## Why use it

OpenCode and Pi can already sign in to ChatGPT. This plugin adds:

- Several ChatGPT accounts, with sticky routing that keeps each session on one account instead of rebalancing every turn.
- Prompt-cache keep-warm, so an idle session's next turn still hits the cache.
- Optional [Claustrum](https://github.com/cortexkit/claustrum) vault integration: Claustrum is CortexKit's local credential vault, which keeps the logins and refreshes them in one place so no plugin holds a refresh token.
- Usage limits per account, with a killswitch that blocks requests below a chosen minimum remaining quota.
- Cache-aware rate-limit handling: wait briefly for the same account when its confirmed reset fits the session's remaining cache lifetime, or route to another eligible account.
- The plugin's `/openai` slash-command menu and a sidebar showing the usage left on each account.
- Rate-limit reset credits, previewed and spent from the menu.
- On OpenCode 1, optional WebSockets, with plain HTTP as the default and fallback. On OpenCode 2, the plugin works with the host's own HTTP and WebSocket transports.

## Disclaimer

> This plugin is not affiliated with or endorsed by OpenAI. Using a subscription this way may be against OpenAI's terms, and OpenAI may limit or suspend accounts. You use it at your own risk; the authors accept no responsibility for any action the provider takes.

## Install

```sh
npx @cortexkit/opencode-openai-auth setup
```

The setup command detects OpenCode and Pi, registers the plugin, and offers a connection to the optional Claustrum vault or local sign-in.

Then start OpenCode and run `/openai`.

On OpenCode 2, run `opencode auth login openai` and choose **ChatGPT (openai-auth pool, browser)** or **(headless)**. If you only use the vault, follow the [vault login steps](docs/opencode-2.md#vault-only-hosts) instead. Sign in again after upgrading from OpenCode 1: OpenCode 2.3 and later import OpenCode 1's sign-in, which the plugin can't use. See [Signing in](docs/opencode-2.md#signing-in).

## Codex models

Use **GPT-6.3 Astra** (`gpt-6.3-astra`) for new Astra sessions. **GPT-6.2 Astra** is deprecated but still works with existing sessions and configs: OpenCode 2 marks it deprecated, while OpenCode 1 and Pi keep it active. **GPT-6.2 Sol** is unchanged.

## Shared limit policy

In `/openai`, **Routing → Longest wait on the same account** offers **Don't wait**, **15 minutes** (the default), and **Until the cache expires**. A wait needs a confirmed reset and usable cache evidence; an unknown reset does not justify holding the account. The killswitch and credential checks still apply, and the killswitch can prevent a same-account wait.

OpenCode shares persisted account-wide rate-limit marks across processes using the same local pool or vault roster. Pi keeps its stream-local routing and offers a cancellable countdown before publishing output. Plugin-driven recovery does not replay an answer or a completed tool call to recover from a limit. OpenCode 2 leaves retry decisions to the host when a session mixes plugin-owned and foreign credentials. An OpenCode 2 user turn can use only one policy hold, even if it later changes accounts; a new user prompt restores that allowance. See [configuration](docs/configuration.md) and [OpenCode 2](docs/opencode-2.md) for host-specific retry boundaries.

## Documentation

- [Configuration](docs/configuration.md): settings, environment variables and manual install.
- [Accounts and routing](docs/accounts-and-routing.md): multiple accounts, routing modes, quota and the killswitch.
- [Claustrum vault](docs/vault.md): what the vault is, connecting OpenCode or Pi, and vault mode.
- [Commands](docs/commands.md): the `/openai` menu, the `opencode auth login` menu and the Pi command.
- [Cache keep-warm](docs/cache-keep-warm.md): keeping idle sessions' prompt cache warm.
- [OpenCode 2](docs/opencode-2.md): install and differences from OpenCode 1.
- [Transports](docs/transports.md): HTTP and the WebSocket transports.
- [Troubleshooting](docs/troubleshooting.md): logging, request dumps and clearing the plugin cache.
- [Development](docs/development.md): working on this repository and running its tests.
- [Release](docs/release.md): publishing a new version.

## License

MIT
