# dsh-llm-codex-subscription

DeepSeek Harness LLM adapter that uses the local `codex app-server` process and its existing ChatGPT subscription login. It never reads, copies, or stores Codex authentication tokens.

## Requirements

- DeepSeek Harness `0.1.0-rc.7`
- Codex CLI `0.147.0` available on `PATH`
- An authenticated Codex CLI session (`codex login`)
- Node.js `^22.19` or `>=24`

## Install

From this repository root, install the local package into an existing DSH profile:

```bash
dsh plugin --profile web add "$PWD/plugins/llm-codex-subscription"
```

Add this entry to `~/.dsh/profiles/web/cordis.patch.yml`:

```yaml
- insert:
    - id: llm-codex-subscription
      name: dsh-llm-codex-subscription
      config:
        provider: codex-subscription
        displayName: Codex (ChatGPT Subscription)
```

Restart `dsh web`. The Models selector will query Codex for the models available to the logged-in account. Selecting a model also exposes that model's supported reasoning efforts.

Alternatively, use the repository's ready-made `profiles/codex-web` profile as documented in the root README.

## Configuration

| Key | Default | Purpose |
| --- | --- | --- |
| `provider` | `codex-subscription` | Harness provider route |
| `displayName` | `Codex (ChatGPT Subscription)` | Provider label shown in selectors |
| `codexPath` | `codex` | Codex executable path |
| `cwd` | Harness process cwd | Read-only Codex thread workspace |
| `env` | `{}` | Extra environment variables passed to Codex |
| `modelCacheMs` | `300000` | Model catalog cache duration |
| `streamIdleTimeoutMs` | `300000` | Maximum wait for the next app-server event |
| `disposeGraceMs` | `3000` | Process shutdown grace period |

## Safety and limitations

- Codex runs with `approvalPolicy: never` and `sandbox: read-only`. Harness tools are supplied as Codex dynamic tools and execute through the normal Harness tool loop.
- The bridge rejects Codex built-in shell, file-change, MCP, web-search, and subagent activity. Keep the Harness permission configuration as the authority for tool execution.
- Dynamic tool calls are deliberately serialized one at a time.
- Existing Harness text history is replayed as a tagged transcript when a Codex thread is first created. Images in replayed history are represented by a placeholder; new direct image input is not yet forwarded.
- `temperature`, `maxTokens`, and `stop` overrides are rejected because app-server does not expose equivalent per-turn fields.
- The protocol implementation is pinned to Codex CLI `0.147.0`; verify compatibility before upgrading Codex.
