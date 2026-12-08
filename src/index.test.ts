import { mkdtempSync } from "node:fs"
import { mkdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

let metadataURLCounter = 0

function uniqueMetadataURL() {
  metadataURLCounter += 1
  return `https://models.test/${metadataURLCounter}/api.json`
}

function uniqueBaseURL() {
  metadataURLCounter += 1
  return `http://cliproxy.test:${8300 + metadataURLCounter}`
}

async function useCacheDir() {
  const directory = mkdtempSync(join(tmpdir(), "cliproxyapi-test-"))
  process.env.CLIPROXYAPI_CACHE_DIR = directory
  return directory
}

async function restoreFetch(original: typeof globalThis.fetch) {
  await pluginTesting.settled
  globalThis.fetch = original
}

import { describe, expect, test } from "bun:test"
import type { Model, Plugin as PluginTypes, Provider } from "@opencode/plugin"
import {
  acquireMetadataLock,
  cacheInternals,
  readCatalogCache,
  writeCatalogCache,
  writeMetadataCache,
} from "./cache.js"
import plugin, { buildModel, pluginTesting, resolveLimit } from "./index.js"

type Registered = {
  info: Provider.Info
  models: readonly Model.Info[]
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("timed out waiting for condition")
    await Bun.sleep(5)
  }
}

type ModelRequestHook = (event: {
  sessionID: string
  headers: Record<string, string>
}) => void

function context(
  options: Record<string, unknown>,
  existing?: { settings?: Record<string, unknown> },
) {
  const registered: Registered[] = []
  const transforms: Array<(editor: { add: (input: Registered) => void }) => void> = []
  const modelRequestHooks: ModelRequestHook[] = []

  return {
    registered,
    modelRequestHooks,
    ctx: {
      options: { refreshIntervalMs: 0, ...options },
      provider: {
        get: async () => {
          if (!existing) throw new Error("provider not found")
          return { data: existing }
        },
        transform: async (callback: (editor: { add: (input: Registered) => void }) => void) => {
          transforms.push(callback)
          callback({ add: (input) => registered.push(input) })
          return { dispose: async () => {} }
        },
        reload: async () => {
          for (const callback of transforms) callback({ add: (input) => registered.push(input) })
        },
      },
      aisdk: {
        hook: async () => ({ dispose: async () => {} }),
      },
      session: {
        hook: async (name: string, callback: ModelRequestHook) => {
          if (name === "model.request") modelRequestHooks.push(callback)
          return { dispose: async () => {} }
        },
      },
    } as unknown as PluginTypes.Context,
  }
}

describe("plugin", () => {
  test("registers a provider from the discovered CLIProxyAPI catalog", async () => {
    await useCacheDir()
    const requests: Request[] = []
    const originalFetch = globalThis.fetch
    globalThis.fetch = async (input, init) => {
      const request = new Request(input as RequestInfo, init)
      requests.push(request)
      if (request.url.endsWith("/api.json") && request.url !== "http://cliproxy.test:8317/v1/models") {
        return Response.json({
          acme: {
            models: {
              "gpt-5.6-terra": {
                name: "GPT 5.6 Terra",
                limit: { context: 400_000, output: 128_000 },
              },
            },
          },
        })
      }
      return Response.json({
        data: [{ id: "gpt-5.6-terra" }, { id: "gemini-3.1-flash-image" }],
      })
    }

    try {
      const metadataURL = uniqueMetadataURL()
      const { ctx, registered } = context({
        baseURL: "http://cliproxy.test:8317",
        apiKey: "secret",
        modelMetadataURL: metadataURL,
      })

      await plugin.setup(ctx)

      await waitUntil(() => registered.at(-1)?.models[0]?.limit?.context === 400_000)
      expect(requests).toHaveLength(4)
      const modelRequest = requests.find(
        (request) => request.url === "http://cliproxy.test:8317/v1/models",
      )
      expect(modelRequest?.headers.get("authorization")).toBe("Bearer secret")
      for (const url of [
        "http://cliproxy.test:8317/v1/models?client_version=cpa",
        "http://cliproxy.test:8317/v1beta/models",
      ]) {
        const serverRequest = requests.find((request) => request.url === url)
        expect(serverRequest?.headers.get("authorization")).toBe("Bearer secret")
      }
      expect(requests.some((request) => request.url === metadataURL)).toBe(true)

      expect(registered.at(-1)?.info).toMatchObject({
        id: "cliproxyapi",
        name: "CLIProxyAPI",
        activation: "enabled",
        package: "@opencode/ai/providers/openai-compatible",
        settings: {
          baseURL: "http://cliproxy.test:8317/v1",
          apiKey: "secret",
        },
      })
      expect(registered.at(-1)?.models.map((model) => model.id)).toEqual([
        "gpt-5.6-terra",
        "gemini-3.1-flash-image",
      ])
      expect(registered.at(-1)?.models[0]?.limit).toEqual({
        context: 400_000,
        output: 128_000,
      })
    } finally {
      await restoreFetch(originalFetch)
    }
  })

  test("reads connection settings from an existing provider config", async () => {
    await useCacheDir()
    const requests: Request[] = []
    const originalFetch = globalThis.fetch
    globalThis.fetch = async (input, init) => {
      requests.push(new Request(input as RequestInfo, init))
      return Response.json({ data: [{ id: "chat-model" }] })
    }

    try {
      const { ctx, registered } = context(
        { modelMetadataURL: false },
        {
          settings: {
            baseURL: "http://cliproxy.test:8317/v1",
            apiKey: "from-config",
          },
        },
      )

      await plugin.setup(ctx)

      const modelRequest = requests.find(
        (request) => request.url === "http://cliproxy.test:8317/v1/models",
      )
      expect(modelRequest?.headers.get("authorization")).toBe("Bearer from-config")
      expect(registered[0]?.info.settings).toMatchObject({
        baseURL: "http://cliproxy.test:8317/v1",
        apiKey: "from-config",
      })
    } finally {
      await restoreFetch(originalFetch)
    }
  })

  test("applies modelProtocols without changing the provider package", async () => {
    await useCacheDir()
    const originalFetch = globalThis.fetch
    globalThis.fetch = async () =>
      Response.json({
        data: [
          { id: "grok-4.7", owned_by: "xai" },
          { id: "NewLlama/qwen3-coder:30b", owned_by: "ollama" },
        ],
      })

    try {
      const { ctx, registered } = context({
        baseURL: "http://cliproxy.test:8317",
        modelMetadataURL: false,
        modelProtocols: { " grok-4.7 ": "chat", ignored: "messages", "": "chat", "   ": "responses" },
      })

      await plugin.setup(ctx)
      await waitUntil(() => (registered.at(-1)?.models.length ?? 0) === 2)

      expect(registered.at(-1)?.info.package).toBe(
        "@opencode/ai/providers/openai-compatible",
      )
      const byID = Object.fromEntries(
        (registered.at(-1)?.models ?? []).map((model) => [model.id, model.package]),
      )
      expect(byID["grok-4.7"]).toBe("@opencode/ai/providers/openai-compatible")
      expect(byID["NewLlama/qwen3-coder:30b"]).toBeUndefined()
    } finally {
      await restoreFetch(originalFetch)
    }
  })

  test("selects the responses package when configured", async () => {
    await useCacheDir()
    const originalFetch = globalThis.fetch
    globalThis.fetch = async () => Response.json({ data: [{ id: "chat-model" }] })

    try {
      const { ctx, registered } = context({
        baseURL: "http://cliproxy.test:8317",
        protocol: "responses",
        modelMetadataURL: false,
      })

      await plugin.setup(ctx)

      expect(registered[0]?.info.package).toBe(
        "@opencode/ai/providers/openai/responses",
      )
    } finally {
      await restoreFetch(originalFetch)
    }
  })

  test("keeps discovered models available when model metadata is unavailable", async () => {
    await useCacheDir()
    const originalFetch = globalThis.fetch
    globalThis.fetch = async (input) => {
      if (String(input).startsWith("https://models.test/")) {
        return Response.json({ error: "unavailable" }, { status: 503 })
      }
      return Response.json({ data: [{ id: "chat-model", owned_by: "acme" }] })
    }

    try {
      const { ctx, registered } = context({
        baseURL: "http://cliproxy.test:8317",
        modelMetadataURL: uniqueMetadataURL(),
      })

      await plugin.setup(ctx)
      await waitUntil(() => registered.at(-1)?.models[0]?.id === "chat-model")

      expect(registered.at(-1)?.models.map((model) => model.id)).toEqual(["chat-model"])
      expect(registered.at(-1)?.models[0]?.package).toBeUndefined()
    } finally {
      await restoreFetch(originalFetch)
    }
  })

  test("registers models before optional metadata resolves", async () => {
    await useCacheDir()
    const originalFetch = globalThis.fetch
    let resolveMetadata: (response: Response) => void = () => {}
    const metadataResponse = new Promise<Response>((resolve) => {
      resolveMetadata = resolve
    })
    let metadataRequests = 0

    const metadataURL = uniqueMetadataURL()
    const baseURL = uniqueBaseURL()
    globalThis.fetch = async (input) => {
      if (String(input) === metadataURL) {
        metadataRequests++
        return metadataResponse
      }
      return Response.json({ data: [{ id: "chat-model" }] })
    }

    try {
      const { ctx, registered } = context({
        baseURL,
        modelMetadataURL: metadataURL,
      })

      await plugin.setup(ctx)

      expect(registered[0]?.models).toEqual([])
      await waitUntil(() => registered.at(-1)?.models[0]?.name === "Chat Model")
      await waitUntil(() => metadataRequests === 1)

      resolveMetadata(
        Response.json({ chat: { models: { "chat-model": { name: "Enriched Model" } } } }),
      )
      await waitUntil(() => registered.at(-1)?.models[0]?.name === "Enriched Model")
      expect(registered.at(-1)?.models[0]?.name).toBe("Enriched Model")
    } finally {
      await restoreFetch(originalFetch)
    }
  })

  test("registers models from the disk cache before the catalog request resolves", async () => {
    await useCacheDir()
    const originalFetch = globalThis.fetch
    let resolveCatalog: (response: Response) => void = () => {}
    const catalogResponse = new Promise<Response>((resolve) => {
      resolveCatalog = resolve
    })
    globalThis.fetch = async () => catalogResponse

    try {
      const { ctx, registered } = context({
        baseURL: "http://cached.test:8317",
        modelMetadataURL: false,
      })
      await writeCatalogCache("http://cached.test:8317/v1", [
        { id: "cached-model", live: { name: "Cached Model" } },
      ])

      await plugin.setup(ctx)

      expect(registered[0]?.models.map((model) => model.id)).toEqual(["cached-model"])
      expect(registered[0]?.models[0]?.name).toBe("Cached Model")
      resolveCatalog(Response.json({ data: [{ id: "live-model", display_name: "Live Model" }] }))
      await waitUntil(() => registered.at(-1)?.models[0]?.name === "Live Model")
    } finally {
      resolveCatalog(Response.json({ data: [] }))
      await restoreFetch(originalFetch)
    }
  })

  test("registers the provider before the catalog request resolves", async () => {
    await useCacheDir()
    const originalFetch = globalThis.fetch
    let resolveCatalog: (response: Response) => void = () => {}
    const catalogResponse = new Promise<Response>((resolve) => {
      resolveCatalog = resolve
    })

    const baseURL = uniqueBaseURL()
    globalThis.fetch = async () => catalogResponse

    try {
      const { ctx, registered } = context({
        baseURL,
        modelMetadataURL: false,
      })

      await plugin.setup(ctx)

      expect(registered[0]?.models).toEqual([])

      resolveCatalog(Response.json({ data: [{ id: "chat-model" }] }))
      await waitUntil(() => registered.at(-1)?.models[0]?.name === "Chat Model")
      expect(registered.at(-1)?.models[0]?.name).toBe("Chat Model")
    } finally {
      resolveCatalog(Response.json({ data: [{ id: "chat-model" }] }))
      await restoreFetch(originalFetch)
    }
  })

  test("shares one metadata request across concurrent plugin instances", async () => {
    await useCacheDir()
    const originalFetch = globalThis.fetch
    let releaseMetadata: () => void = () => {}
    const metadataGate = new Promise<void>((resolve) => {
      releaseMetadata = resolve
    })
    let metadataRequests = 0

    const metadataURL = uniqueMetadataURL()
    const baseURL = uniqueBaseURL()
    globalThis.fetch = async (input) => {
      if (String(input) === metadataURL) {
        metadataRequests++
        await metadataGate
        return Response.json({
          chat: { models: { "chat-model": { name: "Shared Metadata" } } },
        })
      }
      return Response.json({ data: [{ id: "chat-model" }] })
    }

    try {
      const first = context({ baseURL, modelMetadataURL: metadataURL })
      const second = context({ baseURL, modelMetadataURL: metadataURL })

      await Promise.all([plugin.setup(first.ctx), plugin.setup(second.ctx)])

      expect(first.registered[0]?.models).toEqual([])
      expect(second.registered[0]?.models).toEqual([])
      await waitUntil(() => first.registered.at(-1)?.models[0]?.name === "Chat Model")
      await waitUntil(() => second.registered.at(-1)?.models[0]?.name === "Chat Model")
      await waitUntil(() => metadataRequests === 1)
      expect(metadataRequests).toBe(1)

      releaseMetadata()
      await waitUntil(() => first.registered.at(-1)?.models[0]?.name === "Shared Metadata")
      await waitUntil(() => second.registered.at(-1)?.models[0]?.name === "Shared Metadata")
      expect(first.registered.at(-1)?.models[0]?.name).toBe("Shared Metadata")
      expect(second.registered.at(-1)?.models[0]?.name).toBe("Shared Metadata")
    } finally {
      releaseMetadata()
      await restoreFetch(originalFetch)
    }
  })

  test("shares one catalog cache across API keys and does not refresh it after a failure", async () => {
    const directory = await useCacheDir()
    const baseURL = uniqueBaseURL()
    const normalized = `${baseURL}/v1`
    const originalFetch = globalThis.fetch
    let catalogRequests = 0
    globalThis.fetch = async () => {
      catalogRequests++
      if (catalogRequests === 1) return Response.json({ data: [{ id: "shared-model" }] })
      return Response.json({ error: "down" }, { status: 503 })
    }

    try {
      const first = context({ baseURL, apiKey: "one", modelMetadataURL: false })
      await plugin.setup(first.ctx)
      await waitUntil(() => first.registered.at(-1)?.models[0]?.id === "shared-model")
      await pluginTesting.settled

      const cached = await readCatalogCache(normalized, directory)
      expect(cached?.models).toEqual([{ id: "shared-model" }])
      const fetchedAt = cached?.fetchedAt

      const second = context({ baseURL, apiKey: "two", modelMetadataURL: false })
      await plugin.setup(second.ctx)
      expect(second.registered[0]?.models.map((model) => model.id)).toEqual(["shared-model"])

      await pluginTesting.refresh?.()
      const afterFailure = await readCatalogCache(normalized, directory)
      expect(afterFailure?.fetchedAt).toBe(fetchedAt)
      expect(afterFailure?.models).toEqual([{ id: "shared-model" }])
    } finally {
      await restoreFetch(originalFetch)
    }
  })

  test("waits for another process to finish the metadata download", async () => {
    await useCacheDir()
    const metadataURL = uniqueMetadataURL()
    const baseURL = uniqueBaseURL()
    const originalFetch = globalThis.fetch
    let metadataRequests = 0

    globalThis.fetch = async (input) => {
      if (String(input) === metadataURL) {
        metadataRequests++
        return Response.json({ chat: { models: { "chat-model": { name: "Should Not Fetch" } } } })
      }
      return Response.json({ data: [{ id: "chat-model" }] })
    }

    const release = await acquireMetadataLock(metadataURL)
    expect(release).toBeFunction()

    try {
      const { ctx, registered } = context({
        baseURL,
        modelMetadataURL: metadataURL,
        discoveryTimeoutMs: 2_000,
      })
      const setup = plugin.setup(ctx)
      await waitUntil(() => registered.at(-1)?.models[0]?.name === "Chat Model")
      await writeMetadataCache(metadataURL, {
        chat: { models: { "chat-model": { name: "Locked Metadata" } } },
      })
      await waitUntil(() => registered.at(-1)?.models[0]?.name === "Locked Metadata")
      expect(metadataRequests).toBe(0)
      await setup
    } finally {
      await release?.()
      await restoreFetch(originalFetch)
    }
  })

  test("does not reload the provider after the plugin is disposed", async () => {
    await useCacheDir()
    const originalFetch = globalThis.fetch
    let resolveCatalog: (response: Response) => void = () => {}
    const catalogResponse = new Promise<Response>((resolve) => {
      resolveCatalog = resolve
    })
    globalThis.fetch = async () => catalogResponse

    try {
      const { ctx, registered } = context({
        baseURL: uniqueBaseURL(),
        modelMetadataURL: false,
      })
      const cleanup = await plugin.setup(ctx)
      expect(registered).toHaveLength(1)
      const pending = pluginTesting.refresh?.()

      await cleanup?.()
      resolveCatalog(Response.json({ data: [{ id: "late-model" }] }))
      await pending

      expect(registered).toHaveLength(1)
      expect(registered[0]?.models).toEqual([])
    } finally {
      resolveCatalog(Response.json({ data: [] }))
      await restoreFetch(originalFetch)
    }
  })

  test("sends the OpenCode session ID as X-Thread-Id without replacing a caller header", async () => {
    await useCacheDir()
    const originalFetch = globalThis.fetch
    globalThis.fetch = async () => Response.json({ data: [{ id: "chat-model" }] })

    try {
      const { ctx, modelRequestHooks } = context({
        baseURL: uniqueBaseURL(),
        apiKey: "secret",
        modelMetadataURL: false,
      })

      await plugin.setup(ctx)

      expect(modelRequestHooks).toHaveLength(1)
      const hook = modelRequestHooks[0]!

      const headers: Record<string, string> = {}
      hook({ sessionID: "ses_parent", headers })
      expect(headers).toEqual({
        authorization: "Bearer secret",
        "X-Thread-Id": "ses_parent",
      })

      const preset: Record<string, string> = { "X-Thread-Id": "caller-thread" }
      hook({ sessionID: "ses_child", headers: preset })
      expect(preset["X-Thread-Id"]).toBe("caller-thread")
      expect(preset.authorization).toBe("Bearer secret")

      const cased: Record<string, string> = {
        "x-thread-id": "caller-thread",
        Authorization: "Bearer caller",
      }
      hook({ sessionID: "ses_parent", headers: cased })
      expect(cased).toEqual({
        "x-thread-id": "caller-thread",
        Authorization: "Bearer caller",
      })
      expect(Object.keys(cased)).toEqual(["x-thread-id", "Authorization"])
    } finally {
      await restoreFetch(originalFetch)
    }
  })

  test("does not set X-Thread-Id when archive grouping is disabled", async () => {
    await useCacheDir()
    const originalFetch = globalThis.fetch
    globalThis.fetch = async () => Response.json({ data: [{ id: "chat-model" }] })

    try {
      const { ctx, modelRequestHooks } = context({
        baseURL: uniqueBaseURL(),
        modelMetadataURL: false,
        archiveThread: false,
      })

      await plugin.setup(ctx)

      const headers: Record<string, string> = {}
      modelRequestHooks[0]!({ sessionID: "ses_parent", headers })
      expect(headers).toEqual({})
    } finally {
      await restoreFetch(originalFetch)
    }
  })

  test("ignores a catalog cache entry that is not a model list", async () => {
    const directory = await useCacheDir()
    const baseURL = uniqueBaseURL()
    await mkdir(directory, { recursive: true })
    await Bun.write(
      cacheInternals.catalogPath(`${baseURL}/v1`, directory),
      JSON.stringify({ version: 1, fetchedAt: Date.now(), models: [{ ownedBy: "acme" }] }),
    )
    const originalFetch = globalThis.fetch
    globalThis.fetch = async () => Response.json({ data: [{ id: "live-model" }] })

    try {
      const { ctx, registered } = context({ baseURL, modelMetadataURL: false })
      await plugin.setup(ctx)
      expect(registered[0]?.models).toEqual([])
      await waitUntil(() => registered.at(-1)?.models[0]?.id === "live-model")
    } finally {
      await restoreFetch(originalFetch)
    }
  })
})

describe("buildModel", () => {
  const providerID = "cliproxyapi" as Provider.ID
  const metadata = {
    acme: {
      npm: "@ai-sdk/anthropic",
      models: {
        "messages-model": {
          name: "Messages Model",
          family: "messages",
          toolCall: true,
          modalities: { input: ["text", "image"], output: ["text"] },
          limit: { context: 200_000, output: 64_000 },
          cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
          released: Date.parse("2026-01-15"),
          reasoningEfforts: ["low", "high", "max"],
        },
        "model-level-chat": {
          npm: "@ai-sdk/openai-compatible",
        },
      },
    },
    chat: {
      npm: "@ai-sdk/openai-compatible",
      models: {},
    },
  }

  test("routes Anthropic-compatible models through the messages package", () => {
    const model = buildModel({
      providerID,
      model: { id: "messages-model", ownedBy: "acme" },
      metadata,
    })

    expect(model.package).toBe("@opencode/ai/providers/anthropic")
    expect(model.name).toBe("Messages Model")
    expect(model.family).toBe("messages")
    expect(model.capabilities).toEqual({
      tools: true,
      input: ["text", "image"],
      output: ["text"],
    })
    expect(model.limit).toEqual({ context: 200_000, output: 64_000 })
    expect(model.cost).toEqual([
      { input: 3, output: 15, cache: { read: 0.3, write: 3.75 } },
    ] as Model.Info["cost"])
  })

  test("builds Anthropic thinking variants from model metadata", () => {
    expect(
      buildModel({ providerID, model: { id: "messages-model", ownedBy: "acme" }, metadata })
        .variants,
    ).toEqual([
      {
        id: "low",
        settings: { thinking: { type: "adaptive", display: "summarized" }, effort: "low" },
      },
      {
        id: "high",
        settings: { thinking: { type: "adaptive", display: "summarized" }, effort: "high" },
      },
      {
        id: "max",
        settings: { thinking: { type: "adaptive", display: "summarized" }, effort: "max" },
      },
    ] as Model.Info["variants"])
  })

  test("uses OpenAI reasoningEffort variants for non-Anthropic models", () => {
    expect(
      buildModel({
        providerID,
        model: { id: "gpt-5.6-luna", ownedBy: "openai" },
        metadata: {
          openai: {
            models: { "gpt-5.6-luna": { reasoningEfforts: ["none", "low", "high"] } },
          },
        },
      }).variants,
    ).toEqual([
      { id: "none", settings: { reasoningEffort: "none" } },
      { id: "low", settings: { reasoningEffort: "low" } },
      { id: "high", settings: { reasoningEffort: "high" } },
    ] as Model.Info["variants"])
  })

  test("defaults Claude models without metadata to the messages package", () => {
    const model = buildModel({
      providerID,
      model: { id: "claude-opus-5", ownedBy: "anthropic" },
      metadata: {},
    })
    expect(model.package).toBe("@opencode/ai/providers/anthropic")
    expect(model.variants.map((variant) => variant.id)).toEqual(["low", "medium", "high"])
  })

  test("routes current OpenAI families through the responses package", () => {
    const ids = [
      "gpt-5.3-codex",
      "Copilot/gpt-5.3-codex",
      "openai/gpt-5.4-nano",
      "gpt-5.6-sol",
      "gpt-6.1-terra",
    ]
    for (const id of ids) {
      expect(buildModel({ providerID, model: { id }, metadata: {} }).package).toBe(
        "@opencode/ai/providers/openai/responses",
      )
    }
  })

  test("keeps older OpenAI chat families on the provider package", () => {
    for (const id of ["gpt-4o", "Copilot/gpt-4.1", "gpt-4o-mini", "mai-code-1.1-flash"]) {
      expect(buildModel({ providerID, model: { id }, metadata: {} }).package).toBeUndefined()
    }
  })

  test("routes grok families through the responses package", () => {
    const ids = [
      "grok-4.7",
      "grok-4.3",
      "grok-3-mini",
      "grok-build-0.1",
      "grok-imagine-image",
      "OpenRouter/x-ai/grok-4.7",
      "OpenRouter/~x-ai/grok-latest",
      "Copilot/grok-4.7",
    ]
    for (const id of ids) {
      expect(buildModel({ providerID, model: { id, ownedBy: "xai" }, metadata: {} }).package).toBe(
        "@opencode/ai/providers/openai/responses",
      )
    }
  })

  test("keeps Claude, older GPT, and Ollama models on their current packages", () => {
    expect(
      buildModel({
        providerID,
        model: { id: "claude-opus-5", ownedBy: "anthropic" },
        metadata: {},
      }).package,
    ).toBe("@opencode/ai/providers/anthropic")
    for (const id of [
      "gpt-4o",
      "NewLlama/glm-4.7-flash:q4_K_M",
      "NewLlama/qwen3-coder:30b",
      "opencode-go",
      "opencode-go/qwen3-coder",
    ]) {
      expect(buildModel({ providerID, model: { id }, metadata: {} }).package).toBeUndefined()
    }
  })

  test("lets modelProtocols send a grok model back to chat completions", () => {
    expect(
      buildModel({
        providerID,
        model: { id: "grok-4.7", ownedBy: "xai" },
        metadata: {},
        modelProtocols: { "grok-4.7": "chat" },
      }).package,
    ).toBe("@opencode/ai/providers/openai-compatible")
    expect(
      buildModel({
        providerID,
        model: { id: "OpenRouter/x-ai/grok-4.7" },
        metadata: {},
        modelProtocols: { "grok-4.7": "chat" },
      }).package,
    ).toBe("@opencode/ai/providers/openai-compatible")
  })

  test("does not treat a bare or underscored grok token as a grok model", () => {
    for (const id of ["grok", "grok_image", "OpenRouter/x-ai/grok", "mygrok-4"]) {
      expect(buildModel({ providerID, model: { id }, metadata: {} }).package).toBeUndefined()
    }
  })

  test("lets modelProtocols force responses without changing other models", () => {
    const modelProtocols = { "custom-coder": "responses" as const }
    expect(
      buildModel({
        providerID,
        model: { id: "custom-coder" },
        metadata: {},
        modelProtocols,
      }).package,
    ).toBe("@opencode/ai/providers/openai/responses")
    expect(
      buildModel({
        providerID,
        model: { id: "NewLlama/qwen3-coder:30b" },
        metadata: {},
        modelProtocols,
      }).package,
    ).toBeUndefined()
    expect(
      buildModel({
        providerID,
        model: { id: "claude-opus-5", ownedBy: "anthropic" },
        metadata: {},
        modelProtocols: { "claude-opus-5": "responses" },
      }).package,
    ).toBe("@opencode/ai/providers/anthropic")
  })

  test("lets an explicit responses family override the model id", () => {
    expect(
      buildModel({
        providerID,
        model: { id: "custom-coder" },
        metadata: { acme: { models: { "custom-coder": { family: "gpt-5" } } } },
      }).package,
    ).toBe("@opencode/ai/providers/openai/responses")
  })

  test("leaves OpenAI-compatible models on the provider package", () => {
    expect(
      buildModel({ providerID, model: { id: "chat-model", ownedBy: "chat" }, metadata }).package,
    ).toBeUndefined()
    expect(
      buildModel({ providerID, model: { id: "model-level-chat", ownedBy: "acme" }, metadata })
        .package,
    ).toBeUndefined()
  })

  test("infers capabilities for models missing from the metadata catalog", () => {
    const image = buildModel({
      providerID,
      model: { id: "gemini-3.1-flash-image" },
      metadata: {},
    })

    expect(image.name).toBe("Gemini 3.1 Flash Image")
    expect(image.capabilities).toEqual({
      tools: false,
      input: ["text", "image"],
      output: ["image"],
    })

    const text = buildModel({ providerID, model: { id: "qwen3-coder" }, metadata: {} })
    expect(text.capabilities).toEqual({ tools: true, input: ["text"], output: ["text"] })
  })
})

describe("live CLIProxyAPI metadata", () => {
  const providerID = "cliproxyapi" as Provider.ID
  const catalog = {
    acme: {
      models: {
        "deployment-coder": {
          name: "Catalog Coder",
          family: "coder",
          toolCall: true,
          modalities: { input: ["text", "image"], output: ["text"] },
          limit: { context: 131_072, input: 120_000, output: 32_768 },
          cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
        },
      },
    },
  }

  test("live context and output override the catalog", () => {
    const model = buildModel({
      providerID,
      model: {
        id: "deployment-coder",
        ownedBy: "acme",
        live: { name: "Deployment Coder", limit: { context: 8_192, output: 2_048 } },
      },
      metadata: catalog,
    })
    expect(model.limit).toEqual({ context: 8_192, input: 6_144, output: 2_048 })
    expect(model.name).toBe("Deployment Coder")
    expect(model.family).toBe("coder")
    expect(model.capabilities).toEqual({ tools: true, input: ["text", "image"], output: ["text"] })
    expect(model.cost).toEqual([{ input: 1, output: 2, cache: { read: 0, write: 0 } }] as Model.Info["cost"])
  })

  test("context-only live metadata caps the inherited output budget", () => {
    const model = buildModel({
      providerID,
      model: { id: "deployment-coder", ownedBy: "acme", live: { limit: { context: 8_192 } } },
      metadata: catalog,
    })
    expect(model.limit).toEqual({ context: 8_192, input: 6_144, output: 2_048 })
    expect(model.name).toBe("Catalog Coder")
  })

  test("output-only live metadata keeps the catalog context", () => {
    const model = buildModel({
      providerID,
      model: { id: "deployment-coder", ownedBy: "acme", live: { limit: { output: 4_096 } } },
      metadata: catalog,
    })
    expect(model.limit).toEqual({ context: 131_072, input: 120_000, output: 4_096 })
  })

  test("live limits work without a catalog match", () => {
    const model = buildModel({
      providerID,
      model: { id: "local/qwen3:8b", ownedBy: "ollama", live: { limit: { context: 32_768 } } },
      metadata: {},
    })
    expect(model.limit).toEqual({ context: 32_768, output: 8_192 })

    const large = buildModel({
      providerID,
      model: { id: "local/large", live: { limit: { context: 196_608 } } },
      metadata: {},
    })
    expect(large.limit).toEqual({ context: 196_608, output: 32_000 })
  })

  test("basic records keep the existing catalog and default behavior", () => {
    expect(
      buildModel({ providerID, model: { id: "deployment-coder", ownedBy: "acme" }, metadata: catalog }).limit,
    ).toEqual({ context: 131_072, input: 120_000, output: 32_768 })
    const plain = buildModel({ providerID, model: { id: "unknown-model" }, metadata: {} })
    expect(plain.limit).toEqual(
      buildModel({ providerID, model: { id: "other-unknown" }, metadata: {} }).limit,
    )
  })

  test("live limits keep explicit falsy catalog metadata", () => {
    const model = buildModel({
      providerID,
      model: { id: "no-tools", ownedBy: "acme", live: { limit: { context: 8_192 } } },
      metadata: {
        acme: {
          models: {
            "no-tools": {
              toolCall: false,
              limit: { context: 65_536, output: 1_024 },
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            },
          },
        },
      },
    })
    expect(model.capabilities.tools).toBe(false)
    expect(model.limit).toEqual({ context: 8_192, output: 1_024 })
    expect(model.cost).toEqual([{ input: 0, output: 0, cache: { read: 0, write: 0 } }] as Model.Info["cost"])
  })

  test("a server context window applies only without catalog metadata or a live context", () => {
    const local = buildModel({
      providerID,
      model: { id: "llama-cpp/qwen4-35b-a3b", ownedBy: "llama-cpp-desktop1" },
      metadata: catalog,
      server: { context: 121_072 },
    })
    expect(local.limit).toEqual({ context: 121_072, output: 30_268 })

    const withOutput = buildModel({
      providerID,
      model: { id: "local/coder", live: { limit: { output: 4_096 } } },
      metadata: {},
      server: { context: 16_384 },
    })
    expect(withOutput.limit).toEqual({ context: 16_384, output: 4_096 })

    const matched = buildModel({
      providerID,
      model: { id: "deployment-coder", ownedBy: "acme" },
      metadata: catalog,
      server: { context: 8_192 },
    })
    expect(matched.limit).toEqual({ context: 131_072, input: 120_000, output: 32_768 })

    const live = buildModel({
      providerID,
      model: { id: "local/qwen3:8b", live: { limit: { context: 32_768 } } },
      metadata: {},
      server: { context: 8_192 },
    })
    expect(live.limit).toEqual({ context: 32_768, output: 8_192 })
  })

  test("server modalities and reasoning levels apply only without catalog metadata", () => {
    const server = {
      efforts: ["low", "high", "xhigh", "none"],
      modalities: { input: ["text", "image"], output: ["text"] },
    }
    const local = buildModel({
      providerID,
      model: { id: "llama-cpp/qwen4-35b-a3b", ownedBy: "llama-cpp-desktop1" },
      metadata: catalog,
      server,
    })
    expect(local.capabilities).toEqual({ tools: true, input: ["text", "image"], output: ["text"] })
    expect(local.variants).toEqual([
      { id: "low", settings: { reasoningEffort: "low" } },
      { id: "high", settings: { reasoningEffort: "high" } },
      { id: "xhigh", settings: { reasoningEffort: "xhigh" } },
      { id: "none", settings: { reasoningEffort: "none" } },
    ] as Model.Info["variants"])

    const matched = buildModel({
      providerID,
      model: { id: "deployment-coder", ownedBy: "acme" },
      metadata: catalog,
      server: { ...server, modalities: { input: ["text"], output: ["text"] } },
    })
    expect(matched.capabilities.input).toEqual(["text", "image"])
    expect(matched.variants).toEqual(
      buildModel({ providerID, model: { id: "deployment-coder", ownedBy: "acme" }, metadata: catalog }).variants,
    )

    const image = buildModel({
      providerID,
      model: { id: "Copilot/gpt-image-2.5-flare" },
      metadata: {},
      server: { modalities: { input: ["text"], output: ["text"] } },
    })
    expect(image.capabilities).toEqual({ tools: false, input: ["text", "image"], output: ["image"] })

    const unknown = buildModel({ providerID, model: { id: "local/plain" }, metadata: {}, server: {} })
    expect(unknown.capabilities).toEqual({ tools: true, input: ["text"], output: ["text"] })
    expect(unknown.variants).toEqual(
      buildModel({ providerID, model: { id: "local/plain" }, metadata: {} }).variants,
    )
  })

  test("resolveLimit never lets output exceed the effective context", () => {
    const fallback = { context: 200_000, output: 32_000 }
    expect(resolveLimit({ live: { context: 4_096, output: 8_192 }, fallback })).toEqual({
      context: 4_096,
      output: 4_096,
    })
    expect(resolveLimit({ live: { context: 2 }, fallback })).toEqual({ context: 2, output: 1 })
    expect(resolveLimit({ live: {}, catalog: { context: 10, output: 5 }, fallback })).toEqual({
      context: 10,
      output: 5,
    })
    expect(resolveLimit({ fallback })).toBeUndefined()
  })
})

describe("plugin live metadata", () => {
  const enriched = (context: number | undefined) => ({
    object: "list",
    data: [
      {
        id: "local/qwen3:8b",
        object: "model",
        owned_by: "ollama",
        display_name: "qwen3:8b (Ollama)",
        ...(context !== undefined ? { context_length: context } : {}),
      },
    ],
  })

  test("uses live limits when enrichment is disabled or fails", async () => {
    await useCacheDir()
    const originalFetch = globalThis.fetch
    try {
      for (const modelMetadataURL of [false, "https://catalog.test/api.json"] as const) {
        globalThis.fetch = async (input) => {
          if (String(input) === "https://catalog.test/api.json") {
            return Response.json({ error: "unavailable" }, { status: 503 })
          }
          return Response.json(enriched(16_384))
        }
        const { ctx, registered } = context({ baseURL: "http://cliproxy.test:8317", modelMetadataURL })
        await plugin.setup(ctx)
        await waitUntil(() => registered.at(-1)?.models[0]?.id === "local/qwen3:8b")
        const model = registered.at(-1)?.models[0]
        expect(model?.limit).toEqual({ context: 16_384, output: 4_096 })
        expect(model?.name).toBe("qwen3:8b (Ollama)")
      }
    } finally {
      await restoreFetch(originalFetch)
    }
  })

  test("refresh applies changed and removed live metadata for an unchanged model ID", async () => {
    await useCacheDir()
    const originalFetch = globalThis.fetch
    const responses = [enriched(8_192), enriched(32_768), enriched(undefined)]
    let response = responses[0]!
    globalThis.fetch = async () => Response.json(response)

    let cleanup: void | (() => void | Promise<void>)
    try {
      const { ctx, registered } = context({
        baseURL: uniqueBaseURL(),
        modelMetadataURL: false,
        refreshIntervalMs: 0,
      })
      cleanup = await plugin.setup(ctx)

      await waitUntil(() =>
        registered.some((entry) => entry.models[0]?.limit?.context === 8_192),
      )
      await pluginTesting.settled
      expect(
        registered.find((entry) => entry.models[0]?.limit?.context === 8_192)?.models[0]?.limit,
      ).toEqual({ context: 8_192, output: 2_048 })

      response = responses[1]!
      await pluginTesting.refresh?.()
      expect(
        registered.find((entry) => entry.models[0]?.limit?.context === 32_768)?.models[0]?.limit,
      ).toEqual({ context: 32_768, output: 8_192 })

      response = responses[2]!
      await pluginTesting.refresh?.()
      const defaults = buildModel({
        providerID: "cliproxyapi" as Provider.ID,
        model: { id: "local/qwen3:8b" },
        metadata: {},
      }).limit
      expect(registered.at(-1)?.models[0]?.limit).toEqual(defaults)
      expect(registered.at(-1)?.models.map((model) => model.id)).toEqual(["local/qwen3:8b"])
    } finally {
      if (typeof cleanup === "function") await cleanup()
      await restoreFetch(originalFetch)
    }
  })
})

describe("plugin server metadata", () => {
  const plain = {
    object: "list",
    data: [
      { id: "llama-cpp/qwen4-35b-a3b", object: "model", owned_by: "llama-cpp-desktop1" },
      { id: "OpenRouter/qwen/qwen3-32b", object: "model", owned_by: "OpenRouter" },
      { id: "OpenRouter/qwen/qwen3-8b", object: "model", owned_by: "OpenRouter" },
      { id: "gpt-5.6-terra", object: "model", owned_by: "acme" },
      { id: "NewLlama/qwen3:8b", object: "model", owned_by: "ollama", context_length: 32_768 },
    ],
  }
  const compat = levels("low", "medium", "high")
  const template = levels("low", "medium", "high", "xhigh", "max")
  const codex = (local: number) => ({
    models: [
      {
        slug: "llama-cpp/qwen4-35b-a3b",
        context_window: local,
        supported_reasoning_levels: levels("low", "high", "xhigh", "none"),
      },
      { slug: "OpenRouter/qwen/qwen3-32b", context_window: 272_000, supported_reasoning_levels: compat },
      { slug: "OpenRouter/qwen/qwen3-8b", context_window: 272_000, supported_reasoning_levels: compat },
      { slug: "gpt-5.6-terra", context_window: 1_000_000, supported_reasoning_levels: template },
      { slug: "NewLlama/qwen3:8b", context_window: 272_000, supported_reasoning_levels: template },
    ],
  })
  const gemini = {
    models: [
      {
        name: "models/llama-cpp/qwen4-35b-a3b",
        inputTokenLimit: 121_072,
        supportedInputModalities: ["text", "image"],
        supportedOutputModalities: ["text"],
      },
      { name: "models/OpenRouter/qwen/qwen3-32b" },
      { name: "models/gpt-5.6-terra", supportedInputModalities: ["text"] },
    ],
  }
  const metadataCatalog = {
    acme: { models: { "gpt-5.6-terra": { limit: { context: 400_000, output: 128_000 } } } },
  }
  const defaults = buildModel({
    providerID: "cliproxyapi" as Provider.ID,
    model: { id: "unknown" },
    metadata: {},
  })

  function models(registered: Registered[]) {
    return Object.fromEntries((registered.at(-1)?.models ?? []).map((model) => [model.id, model]))
  }

  function serve(input: { codex?: () => Response; gemini?: () => Response; metadataURL?: string }) {
    const urls: string[] = []
    globalThis.fetch = async (request) => {
      const url = String(request)
      urls.push(url)
      if (url === input.metadataURL) return Response.json(metadataCatalog)
      if (url.endsWith("?client_version=cpa")) return input.codex?.() ?? Response.json(codex(121_072))
      if (url.endsWith("/v1beta/models")) return input.gemini?.() ?? Response.json(gemini)
      return Response.json(plain)
    }
    return urls
  }

  test("applies server context, modalities, and levels to models without catalog metadata", async () => {
    await useCacheDir()
    const originalFetch = globalThis.fetch
    const metadataURL = uniqueMetadataURL()
    serve({ metadataURL })

    try {
      const { ctx, registered } = context({ baseURL: uniqueBaseURL(), modelMetadataURL: metadataURL })
      await plugin.setup(ctx)
      await pluginTesting.settled

      const byID = models(registered)
      const local = byID["llama-cpp/qwen4-35b-a3b"]!
      expect(local.limit).toEqual({ context: 121_072, output: 30_268 })
      expect(local.capabilities.input).toEqual(["text", "image"])
      expect(local.variants.map((variant) => variant.id)).toEqual(["low", "high", "xhigh", "none"])

      for (const id of ["OpenRouter/qwen/qwen3-32b", "OpenRouter/qwen/qwen3-8b"]) {
        expect(byID[id]?.limit).toEqual(defaults.limit)
        expect(byID[id]?.capabilities).toEqual(defaults.capabilities)
        expect(byID[id]?.variants).toEqual(defaults.variants)
      }
      expect(byID["gpt-5.6-terra"]?.limit).toEqual({ context: 400_000, output: 128_000 })
      expect(byID["NewLlama/qwen3:8b"]?.limit).toEqual({ context: 32_768, output: 8_192 })
      expect(byID["NewLlama/qwen3:8b"]?.variants).toEqual(defaults.variants)
    } finally {
      await restoreFetch(originalFetch)
    }
  })

  test("keeps the last metadata for a list that fails and refreshes the other", async () => {
    await useCacheDir()
    const originalFetch = globalThis.fetch
    let local = 65_536
    let geminiUp = true
    serve({
      codex: () => Response.json(codex(local)),
      gemini: () => (geminiUp ? Response.json(gemini) : new Response("down", { status: 503 })),
    })

    let cleanup: void | (() => void | Promise<void>)
    try {
      const { ctx, registered } = context({ baseURL: uniqueBaseURL(), modelMetadataURL: false })
      cleanup = await plugin.setup(ctx)
      await pluginTesting.settled
      expect(models(registered)["llama-cpp/qwen4-35b-a3b"]?.limit?.context).toBe(65_536)

      await useCacheDir()
      local = 131_072
      geminiUp = false
      await pluginTesting.refresh?.()
      const model = models(registered)["llama-cpp/qwen4-35b-a3b"]
      expect(model?.limit?.context).toBe(131_072)
      expect(model?.capabilities.input).toEqual(["text", "image"])
    } finally {
      if (typeof cleanup === "function") await cleanup()
      await restoreFetch(originalFetch)
    }
  })

  test("serverReasoningLevels false keeps the other server metadata", async () => {
    await useCacheDir()
    const originalFetch = globalThis.fetch
    serve({})

    try {
      const { ctx, registered } = context({
        baseURL: uniqueBaseURL(),
        modelMetadataURL: false,
        serverReasoningLevels: false,
      })
      await plugin.setup(ctx)
      await pluginTesting.settled

      const local = models(registered)["llama-cpp/qwen4-35b-a3b"]
      expect(local?.limit?.context).toBe(121_072)
      expect(local?.capabilities.input).toEqual(["text", "image"])
      expect(local?.variants).toEqual(defaults.variants)
    } finally {
      await restoreFetch(originalFetch)
    }
  })

  test("serverMetadata false skips both requests", async () => {
    await useCacheDir()
    const originalFetch = globalThis.fetch
    const urls = serve({})

    try {
      const { ctx, registered } = context({
        baseURL: uniqueBaseURL(),
        modelMetadataURL: false,
        serverMetadata: false,
      })
      await plugin.setup(ctx)
      await pluginTesting.settled

      const local = models(registered)["llama-cpp/qwen4-35b-a3b"]
      expect(local?.limit).toEqual(defaults.limit)
      expect(local?.capabilities).toEqual(defaults.capabilities)
      expect(urls.some((url) => url.includes("client_version") || url.includes("/v1beta/"))).toBe(false)
    } finally {
      await restoreFetch(originalFetch)
    }
  })
})

function levels(...efforts: string[]) {
  return efforts.map((effort) => ({ effort, description: `${effort} reasoning` }))
}
