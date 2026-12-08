# Changelog

All notable changes to this project are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and this project follows [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.5.0] - 2026-12-07

### Added

- Models without models.dev metadata now get the context window, input and
  output modalities, and reasoning levels CLIProxyAPI knows but leaves out of
  `/v1/models`, such as `max-context-length`, `input-modalities`, and
  `thinking` on an `openai-compatibility` model (for example a self-hosted
  llama.cpp server). The plugin reads them in the background from CLIProxyAPI's
  Codex-client catalog (`/v1/models?client_version=cpa`) and Gemini model list
  (`/v1beta/models`), and ignores the defaults the Codex catalog fills in for
  models CLIProxyAPI knows nothing about. Reasoning levels become variants.
  Models matched by models.dev are unchanged. Set `serverMetadata: false` to
  skip both requests, or `serverReasoningLevels: false` to skip only the
  variants.
  ([#10](https://github.com/moutansos/opencode2-cliproxyapi/pull/10))

## [0.4.2] - 2026-11-10

### Fixed

- `modelProtocols` keys are trimmed, and `"chat"` sets the chat-completions
  package on that model instead of leaving it to inherit a provider-wide
  `responses` default. Grok routing matches `grok-<version>`, not a bare
  `grok` token or a name such as `grok_image`.

## [0.4.1] - 2026-11-09

### Changed

- Route Grok families (`grok-4.7` and other `grok-*` IDs, including prefixed
  catalog IDs such as `OpenRouter/x-ai/grok-4.7`) through the Responses API.
  CLIProxyAPI's xAI executor already speaks Responses upstream, so this removes
  a translation step. Tested with tool calls and reasoning over several turns,
  against xAI directly and through OpenRouter. If you run CLIProxyAPI's
  `cpa-session-archive` plugin, Grok responses are now archived completely;
  that plugin stores only the first chunk of a streamed chat-completions
  response. Claude, older GPT chat families, and other models such as Ollama
  `NewLlama/...` stay on their current protocols. The provider-wide `protocol`
  default is unchanged. Use `modelProtocols` to send a model back to chat
  completions.
  ([#9](https://github.com/moutansos/opencode2-cliproxyapi/pull/9))

### Added

- `modelProtocols` overrides the protocol for individual catalog IDs. Set
  `"grok-4.7": "chat"` to send Grok back to chat completions without a
  release. A key of the bare ID also matches prefixed copies.
  ([#9](https://github.com/moutansos/opencode2-cliproxyapi/pull/9))

## [0.4.0] - 2026-11-08

### Added

- Send the OpenCode session ID as `X-Thread-Id` on model requests so
  CLIProxyAPI session archives group every request from one session instead
  of recording each request as its own session. It does not change which
  credential CLIProxyAPI selects: session affinity uses OpenCode's
  `X-Session-Id` first. Set `archiveThread` to `false` to disable it. A
  caller-supplied thread or authorization header is left unchanged, matched
  without regard to casing.
  ([#8](https://github.com/moutansos/opencode2-cliproxyapi/pull/8))

### Fixed

- Route Codex and current OpenAI families (GPT-5 and newer, including
  prefixed catalog IDs such as `Copilot/gpt-5.3-codex`) through the Responses
  API. Those models reject chat completions. Older GPT chat families stay on
  chat completions.
  ([#7](https://github.com/moutansos/opencode2-cliproxyapi/pull/7))

## [0.3.1] - 2026-10-21

### Fixed

- Register the provider before any network request and load both the
  CLIProxyAPI catalog and optional models.dev metadata in the background.
  OpenCode can activate this plugin in a separate process for every location,
  so waiting for either request could exceed the activation budget and leave
  the plugin failed. A disk cache, shared by server URL, supplies the last
  catalogs immediately. A file lock ensures only one process downloads the
  metadata catalog; the others wait for that download. A failed request does
  not extend the cache lifetime, and disposing the plugin stops further
  provider reloads.

## [0.3.0] - 2026-10-04

### Added

- Read optional live metadata from CLIProxyAPI's `/v1/models` entries:
  `context_length`, `max_completion_tokens`, and `display_name`. These take
  precedence over models.dev per field, while user configuration still wins.
  Live limits apply without a catalog match, with enrichment disabled, or when
  enrichment fails. When only a live context is known, an inherited output
  budget is capped to a quarter of it so the output never exceeds the context.
  ([#3](https://github.com/moutansos/opencode2-cliproxyapi/issues/3))

## [0.2.2] - 2026-10-02

### Fixed

- Point the `responses` protocol at `@opencode/ai/providers/openai/responses`.
  The previous `@opencode/ai/providers/openai-compatible/responses` path is not
  part of OpenCode's bundled provider modules, so every request failed at model
  init with `Cannot initialize <provider>/<model>: Cannot find package
  '@opencode/ai' imported from /$bunfs/root/chunk-*.js`, even though the model
  was listed in `/models`.

## [0.2.1] - 2026-09-16

### Fixed

- Stop with a clear warning on OpenCode releases that do not expose the
  provider registry. On 2.0.3 the plugin failed with
  `undefined is not an object (evaluating 'ctx.provider.get')` and registered
  no models.

### Changed

- Require OpenCode 2.0.4 or newer, which is the release that exposes the
  provider registry to plugins.
- Document that the plugin's `console` output does not reach the OpenCode
  server log, and that `unknown provider for model` comes from CLIProxyAPI
  advertising a model it cannot route.

## [0.2.0] - 2026-09-16

First release published to npm as `opencode2-cliproxyapi`. The version starts
at 0.2.0 because the tags `v0.1.0`-`v0.1.2` belong to the upstream V1 package.

### Added

- Generate reasoning-effort variants from models.dev `reasoning_options`.
- Fall back to an existing `providers.cliproxyapi.settings` connection when
  plugin options and environment variables are omitted.
- Refresh the CLIProxyAPI catalog in the background.
- Route Anthropic-owned Claude models through `/v1/messages` with native
  thinking/effort variants, using OpenCode's bundled Anthropic runtime.
- Send CLIProxyAPI a bearer token on Anthropic requests (it does not accept
  `x-api-key` alone).

### Changed

- Renamed the plugin id from `opencode-cliproxyapi` to
  `opencode2-cliproxyapi`, so it cannot collide with the V1 plugin's storage
  scope and log lines when both are installed.

### Fixed

- `@opencode/ai/providers/anthropic-compatible` cannot be imported from
  OpenCode's bundled server, which broke Claude models. Use
  `@opencode/ai/providers/anthropic` instead.

## [0.1.0] - 2026-09-16

Initial release of `opencode2-cliproxyapi`, the OpenCode V2 port of
[`opencode-cliproxyapi`](https://www.npmjs.com/package/opencode-cliproxyapi)
`0.1.2`. The V1 plugin API does not run in V2, so this is a separate package.

### Changed

- Ported the plugin entrypoint from the V1 `Plugin` function and `config` hook
  to `Plugin.define` with a `setup` function built on `@opencode/plugin`.
- Registered the CLIProxyAPI provider and its discovered models through
  `ctx.provider.transform` instead of mutating OpenCode's config object.
- Replaced V1 `npm` provider packages with V2 native provider packages:
  `@opencode/ai/providers/openai-compatible`,
  `@opencode/ai/providers/openai-compatible/responses`, and
  `@opencode/ai/providers/anthropic-compatible` for Anthropic-compatible models.
- Replaced V1 model fields (`tool_call`, `modalities`, `attachment`) with the V2
  `Model.Info` shape (`capabilities`, `limit`, `cost`, `time`, `family`).
- Read plugin options from `ctx.options`, and log through the plugin process
  instead of `client.app.log`.

### Added

- Model names, families, context and output limits, token costs, and release
  dates from live models.dev metadata, rather than protocol metadata alone.

### Removed

- Manual merging of existing `provider.cliproxyapi` config. V2 layers user
  configuration over registered provider sources automatically.

[Unreleased]: https://github.com/moutansos/opencode2-cliproxyapi/compare/v0.5.0...HEAD
[0.5.0]: https://github.com/moutansos/opencode2-cliproxyapi/compare/v0.4.2...v0.5.0
[0.4.2]: https://github.com/moutansos/opencode2-cliproxyapi/compare/v0.4.1...v0.4.2
[0.4.1]: https://github.com/moutansos/opencode2-cliproxyapi/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/moutansos/opencode2-cliproxyapi/compare/v0.3.1...v0.4.0
[0.3.1]: https://github.com/moutansos/opencode2-cliproxyapi/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/moutansos/opencode2-cliproxyapi/compare/v0.2.2...v0.3.0
[0.2.2]: https://github.com/moutansos/opencode2-cliproxyapi/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/moutansos/opencode2-cliproxyapi/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/moutansos/opencode2-cliproxyapi/releases/tag/v0.2.0
[0.1.0]: https://github.com/moutansos/opencode2-cliproxyapi/releases/tag/v0.1.0
