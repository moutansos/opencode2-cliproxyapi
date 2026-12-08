# OpenCode 2 CLIProxyAPI

[![CI](https://github.com/moutansos/opencode2-cliproxyapi/actions/workflows/ci.yml/badge.svg)](https://github.com/moutansos/opencode2-cliproxyapi/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/opencode2-cliproxyapi.svg)](https://www.npmjs.com/package/opencode2-cliproxyapi)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Use every model exposed by [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI)
directly in [OpenCode V2](https://opencode.ai/v2/docs/).

This is the OpenCode V2 port of
[`opencode-cliproxyapi`](https://www.npmjs.com/package/opencode-cliproxyapi), which
targets OpenCode V1. The V1 plugin API does not run in V2, so this package is a
separate release built on `@opencode/plugin`.

The plugin registers a provider with `ctx.provider.transform` immediately, then
discovers CLIProxyAPI's live `/v1/models` catalog in the background. Available
models appear in the normal `/models` picker under **CLIProxyAPI**. Model names,
capabilities, limits, costs, and reasoning variants are enriched from live
metadata on [models.dev](https://models.dev/), also in the background. Neither
request can delay plugin activation. Deployment limits that the CLIProxyAPI
server itself reports take precedence (see
[Live model metadata](#live-model-metadata)). No model IDs are hard-coded.

Claude models owned by Anthropic use OpenCode's Anthropic Messages runtime
against CLIProxyAPI's `/v1/messages` endpoint, including thinking/effort
variants. Everything else uses OpenAI-compatible `/v1/chat/completions` (or
`/v1/responses` when `protocol` is `responses`).

## Quick start

You need OpenCode 2.0.4 or newer, a running CLIProxyAPI server, and one of its
API keys. Earlier 2.0 releases do not expose the provider registry the plugin
registers into, and it stops with a warning instead of adding models.

### 1. Configure the plugin

Open your global OpenCode config:

```text
~/.config/opencode/opencode.json
```

`opencode.jsonc` works too. Add the plugin with your server URL and API key:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "opencode2-cliproxyapi",
      "options": {
        "baseURL": "http://your-server:8317",
        "apiKey": "your-cli-proxy-api-key"
      }
    }
  ]
}
```

`package` can be pinned to a specific release, such as
`"opencode2-cliproxyapi@0.4.2"`. Omitting the version tracks the latest
release.

The URL may include `/v1`, but it is not required. If `baseURL` is omitted, the
plugin uses `http://localhost:8317/v1`.

Keep this global config private because it contains your API key. Do not copy
the connection into a project's `opencode.json` or commit it to a repository.

### 2. Select a model

Start OpenCode and run `/models`:

```bash
opencode
```

Choose **CLIProxyAPI**, select a model, and use OpenCode normally. The plugin
refreshes the catalog every five minutes; you can also restart OpenCode to
pick up changes immediately.

## Configuration

| Plugin option | Default | Purpose |
| --- | --- | --- |
| `baseURL` | `CLIPROXY_BASE_URL` or `http://localhost:8317/v1` | CLIProxyAPI URL |
| `apiKey` | `CLIPROXY_API_KEY` | CLIProxyAPI key |
| `providerID` | `cliproxyapi` | ID used in `provider/model` names |
| `providerName` | `CLIProxyAPI` | Name displayed in the model picker |
| `protocol` | `chat` | Default protocol for models that do not select their own. `chat` uses `/chat/completions`; `responses` uses `/responses`. Claude models use `/v1/messages`. Codex, current GPT families (GPT-5 and newer, including prefixed IDs such as `Copilot/gpt-5.3-codex`), and Grok families (`grok-4.7` and other `grok-*` IDs, including prefixed IDs such as `OpenRouter/x-ai/grok-4.7`) use `/responses`. Older GPT chat families, Ollama models such as `NewLlama/...`, and other plugin-provided models stay on chat completions. This option does not change those selections. |
| `modelProtocols` | none | Per-model protocol override. Keys are catalog IDs, or the ID after the last `/`, with surrounding whitespace ignored. `"grok-4.7": "chat"` sends that model, and prefixed copies of it, to chat completions even when the provider default is `responses`; `"some-model": "responses"` forces the Responses API. Claude models stay on `/v1/messages`. Unknown values are ignored. |
| `modelMetadataURL` | `https://models.dev/api.json` | Dynamic model metadata. Set to `false` to disable enrichment and use only inferred defaults. |
| `discoveryTimeoutMs` | `10000` | CLIProxyAPI model-discovery timeout. Also bounds the optional, non-blocking metadata request. |
| `refreshIntervalMs` | `300000` | Background catalog refresh interval. Set to `0` to refresh only at startup. |
| `codexContextWindows` | `true` | Read context windows CLIProxyAPI knows from its Codex-client catalog, for models without models.dev metadata. See [Server context windows](#server-context-windows). Set to `false` to skip that request. |
| `archiveThread` | `true` | Send the OpenCode session ID as the `X-Thread-Id` header on every model request. CLIProxyAPI's session archive uses that header to group a session's requests together. It does not change which credential CLIProxyAPI selects, because session affinity uses OpenCode's `X-Session-Id` first. Set to `false` to leave the header unset. A header the caller already set is kept, including a different casing such as `x-thread-id`. |

The plugin registers the provider before contacting either service, so a slow
CLIProxyAPI server or models.dev cannot exceed OpenCode's plugin activation
budget. The model list is filled in as soon as discovery finishes and is
reloaded when optional metadata arrives. If metadata is slow or cannot be
reached, the plugin logs a warning and keeps the CLIProxyAPI-discovered models
with inferred capabilities and the configured default protocol.

OpenCode may load the plugin in a separate process for every location. The last
successful catalogs are cached under `~/.cache/opencode2-cliproxyapi` (or
`CLIPROXYAPI_CACHE_DIR`) so later processes can register models immediately.
The catalog cache is shared by server URL, not by API key. A file lock lets
only one process download the metadata catalog; the others wait for that
download and then read the cache. A failed request does not extend the cache
lifetime, and disposing the plugin stops it from reloading the provider.

### Optional environment variables

Environment variables remain available for containers, CI, or users who prefer
not to place a key in the config:

```bash
export CLIPROXY_BASE_URL="http://your-server:8317"
export CLIPROXY_API_KEY="your-cli-proxy-api-key"
```

Put these lines in your shell profile if you want them to persist. Explicit
plugin options in `opencode.json` take precedence over environment variables.

### Live model metadata

A server can describe what a deployment actually provides by adding these
optional fields to `/v1/models` entries. The plugin reads only these fields; it
ignores unknown fields, and it ignores a malformed value without dropping the
model.

| `/v1/models` field | OpenCode field | Accepted values |
| --- | --- | --- |
| `context_length` | `limit.context` | Positive integer |
| `max_completion_tokens` | `limit.output` | Positive integer |
| `display_name` | `name` | Non-empty string |

```json
{
  "object": "list",
  "data": [
    {
      "id": "deployment-coder",
      "object": "model",
      "owned_by": "local-provider",
      "display_name": "Deployment Coder",
      "context_length": 8192,
      "max_completion_tokens": 2048
    }
  ]
}
```

Stock CLIProxyAPI returns only `id`, `object`, `created`, and `owned_by`. The
extra fields require server-side enrichment, such as a CLIProxyAPI plugin that
rewrites the model list. Without them, behavior is unchanged.

Each field is merged independently, from highest to lowest priority:

1. Your configuration under `providers.<providerID>.models`, which OpenCode
   layers on top of the plugin.
2. Live metadata from CLIProxyAPI.
3. The `modelMetadataURL` catalog (models.dev by default).
4. For context only, and only for models without a catalog match, the
   [server context window](#server-context-windows).
5. OpenCode defaults (`context` 200000, `output` 32000).

A live context wins even when it is smaller than the catalog value. Live
metadata applies even if the model is not in the catalog, if enrichment is
disabled (`modelMetadataURL: false`), or if the catalog cannot be fetched. Each
background refresh rebuilds the models from the latest response, so changed
values apply and removed fields fall back to the next source.

To keep budgets coherent when a live limit is present, the plugin also:

- never lets the output limit exceed the context;
- caps an inherited output budget at a quarter of a live `context_length` when
  the server sends no `max_completion_tokens`. For example, a live context of
  8192 with a catalog output of 32768 resolves to output 2048;
- caps an inherited input limit to context minus output.

### Server context windows

Stock CLIProxyAPI keeps the context windows it knows out of `/v1/models`. That
includes `max-context-length` on an `openai-compatibility` model, which is how
a self-hosted llama.cpp or vLLM server declares its window:

```yaml
openai-compatibility:
  - name: "llama-cpp-desktop1"
    base-url: "http://desktop1:8080/v1"
    models:
      - name: "qwen4-35b-a3b"
        alias: "llama-cpp/qwen4-35b-a3b"
        max-context-length: 131072
```

CLIProxyAPI does publish these windows in its Codex-client catalog
(`/v1/models?client_version=cpa`). After model discovery, the plugin downloads
that catalog in the background and uses its `context_window` as the model's
live context, but only for a model that:

- has no models.dev metadata (catalog models keep their current limits), and
- has no `context_length` in `/v1/models`.

Every model whose context CLIProxyAPI does not know inherits the context
window of the server's default Codex template (272000 at the time of writing),
so the plugin treats the value most models share as that default and ignores
it. As a result:

- a configured window equal to that default is ignored and the model keeps
  OpenCode's default;
- if no single value is shared by more than half of the models, no window is
  applied.

Output budgets follow the live-context rules above. The catalog can be several
megabytes, so the result is cached for two minutes under the plugin's cache
directory and shared by every OpenCode process. The plugin skips the request
when every model already reports a `context_length`. If the request fails, the
previous windows stay in use. Set `codexContextWindows` to `false` to turn this
off.

### Customizing discovered models

The plugin registers a provider source. Anything you configure under
`providers.cliproxyapi` in `opencode.json` is layered on top of it, so
individual models can still be customized:

```json
{
  "providers": {
    "cliproxyapi": {
      "models": {
        "gpt-5.6-terra": {
          "name": "Terra",
          "limit": {
            "context": 200000,
            "output": 65536
          }
        }
      }
    }
  }
}
```

## Troubleshooting

### No CLIProxyAPI models appear

First check the API directly:

```bash
curl -H "Authorization: Bearer your-cli-proxy-api-key" \
  "http://your-server:8317/v1/models"
```

Then confirm the plugin itself loaded:

```bash
opencode plugin list
```

If it is missing, look for the reason in the OpenCode server log. The plugin's
own `console` output does not reach that file, so search for load failures
instead:

```bash
grep "failed to load plugin" ~/.local/share/opencode/log/opencode.log
```

### A model fails with "unknown provider for model"

That error comes from CLIProxyAPI, not from OpenCode. The server advertises the
model in `/v1/models` but cannot route it, which happens when its upstream
accounts change. Confirm with a direct request:

```bash
curl -X POST -H "Authorization: Bearer your-cli-proxy-api-key" \
  -H "Content-Type: application/json" \
  -d '{"model":"the-model-id","messages":[{"role":"user","content":"hi"}]}' \
  "http://your-server:8317/v1/chat/completions"
```

The plugin drops such models once it refreshes its catalog.

### Environment configuration works in one terminal but not another

OpenCode V2 runs a shared background service, so environment variables must be
available to that service rather than to one terminal. Move the connection into
the global OpenCode config, or export the variables from your shell profile and
restart the service with `opencode service restart`.

## Development

```bash
git clone https://github.com/moutansos/opencode2-cliproxyapi.git
cd opencode2-cliproxyapi
bun install
bun run check
```

The repository's `opencode.json` loads the local build for integration testing:

```bash
bun run build
export CLIPROXY_BASE_URL="http://your-server:8317"
export CLIPROXY_API_KEY="your-cli-proxy-api-key"
opencode
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for contribution guidelines and
[SECURITY.md](SECURITY.md) for private vulnerability reporting.

## Credits

Original OpenCode V1 plugin by [İbrahim BABAL](https://github.com/yourcasualdev)
at [yourcasualdev/opencode-cliproxyapi](https://github.com/yourcasualdev/opencode-cliproxyapi).

## License

[MIT](LICENSE)
