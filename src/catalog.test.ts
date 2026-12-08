import { describe, expect, test } from "bun:test"
import {
  discoverCodexCatalog,
  discoverModelMetadata,
  discoverModels,
  discoverServerModalities,
  normalizeBaseURL,
  parseCatalog,
  parseCodexCatalog,
  parseLiveMetadata,
  parseModelMetadataCatalog,
  parseServerModalities,
  resolveServerModels,
  type CodexCatalog,
} from "./catalog.js"

describe("normalizeBaseURL", () => {
  test.each([
    ["http://cliproxy.test:8317", "http://cliproxy.test:8317/v1"],
    ["http://cliproxy.test:8317/", "http://cliproxy.test:8317/v1"],
    ["http://cliproxy.test:8317/v1", "http://cliproxy.test:8317/v1"],
    ["https://example.com/proxy/", "https://example.com/proxy/v1"],
  ])("%s becomes %s", (input, expected) => {
    expect(normalizeBaseURL(input)).toBe(expected)
  })
})

describe("parseCatalog", () => {
  test("returns unique valid models", () => {
    expect(
      parseCatalog({
        object: "list",
        data: [
          { id: "gpt-5.6-terra", object: "model", owned_by: "openai" },
          { id: "claude-sonnet-4-6", object: "model" },
          { id: "gpt-5.6-terra", object: "model" },
          { id: "" },
          null,
        ],
      }),
    ).toEqual([
      { id: "gpt-5.6-terra", ownedBy: "openai" },
      { id: "claude-sonnet-4-6" },
    ])
  })

  test("keeps recognized live metadata from enriched entries", () => {
    expect(
      parseCatalog({
        object: "list",
        data: [
          {
            id: "deployment-coder",
            object: "model",
            owned_by: "local-provider",
            display_name: "Deployment Coder",
            context_length: 8192,
            max_completion_tokens: 2048,
            unknown_field: { nested: true },
          },
          { id: "context-only", context_length: 4096 },
          { id: "basic", owned_by: "openai" },
        ],
      }),
    ).toEqual([
      {
        id: "deployment-coder",
        ownedBy: "local-provider",
        live: { name: "Deployment Coder", limit: { context: 8192, output: 2048 } },
      },
      { id: "context-only", live: { limit: { context: 4096 } } },
      { id: "basic", ownedBy: "openai" },
    ])
  })

  test("ignores malformed live metadata without dropping the model", () => {
    const models = parseCatalog({
      data: [
        {
          id: "bad-limits",
          display_name: "   ",
          context_length: -1,
          max_completion_tokens: 1.5,
        },
        { id: "string-limits", context_length: "8192", max_completion_tokens: null },
        { id: "huge", context_length: Number.POSITIVE_INFINITY, max_completion_tokens: 0 },
      ],
    })
    expect(models).toEqual([{ id: "bad-limits" }, { id: "string-limits" }, { id: "huge" }])
  })

  test("rejects malformed responses", () => {
    expect(() => parseCatalog({ data: {} })).toThrow("missing the data array")
    expect(() => parseCatalog({ data: [] })).toThrow("no usable models")
  })
})

describe("discoverModels", () => {
  test("uses bearer authentication", async () => {
    let authorization = ""
    const models = await discoverModels({
      baseURL: "http://cliproxy.test/v1",
      apiKey: "secret",
      timeoutMs: 1_000,
      fetcher: async (_input, init) => {
        authorization = new Headers(init?.headers).get("authorization") ?? ""
        return Response.json({ data: [{ id: "gemini-3.1-pro-low" }] })
      },
    })

    expect(authorization).toBe("Bearer secret")
    expect(models).toEqual([{ id: "gemini-3.1-pro-low" }])
  })

  test("reports an API error without hiding its useful detail", async () => {
    await expect(
      discoverModels({
        baseURL: "http://cliproxy.test/v1",
        timeoutMs: 1_000,
        fetcher: async () => Response.json({ error: "Missing API key" }, { status: 401 }),
      }),
    ).rejects.toThrow('HTTP 401: {"error":"Missing API key"}')
  })
})

describe("parseModelMetadataCatalog", () => {
  test("indexes provider defaults and model capabilities", () => {
    expect(
      parseModelMetadataCatalog({
        acme: {
          npm: "@ai-sdk/openai-compatible",
          models: {
            "chat-model": {},
            "messages-model": {
              name: "Messages Model",
              family: "messages",
              tool_call: true,
              release_date: "2026-01-15",
              reasoning_options: [
                { type: "effort", values: ["low", "high"] },
                { type: "toggle" },
              ],
              modalities: {
                input: ["text", "image"],
                output: ["text"],
              },
              limit: {
                context: 200000,
                output: 64000,
              },
              cost: {
                input: 3,
                output: 15,
                cache_read: 0.3,
              },
              provider: {
                npm: "@ai-sdk/anthropic",
              },
            },
          },
        },
        malformed: {
          models: [],
        },
      }),
    ).toEqual({
      acme: {
        npm: "@ai-sdk/openai-compatible",
        models: {
          "chat-model": {},
          "messages-model": {
            npm: "@ai-sdk/anthropic",
            name: "Messages Model",
            family: "messages",
            toolCall: true,
            modalities: {
              input: ["text", "image"],
              output: ["text"],
            },
            limit: {
              context: 200000,
              output: 64000,
            },
            cost: {
              input: 3,
              output: 15,
              cacheRead: 0.3,
              cacheWrite: 0,
            },
            released: Date.parse("2026-01-15"),
            reasoningEfforts: ["low", "high"],
          },
        },
      },
    })
  })

  test("ignores reasoning options that do not describe effort levels", () => {
    const catalog = parseModelMetadataCatalog({
      acme: {
        models: {
          "budget-model": {
            reasoning_options: [{ type: "budget_tokens", min: 1024 }, { type: "toggle" }],
          },
        },
      },
    })

    expect(catalog.acme?.models["budget-model"]?.reasoningEfforts).toBeUndefined()
  })

  test("rejects a malformed catalog", () => {
    expect(() => parseModelMetadataCatalog([])).toThrow("non-object catalog")
  })
})

describe("discoverModelMetadata", () => {
  test("fetches model metadata from the configured URL", async () => {
    let requestedURL = ""
    const catalog = await discoverModelMetadata({
      url: "https://metadata.test/models.json",
      timeoutMs: 1_000,
      fetcher: async (input) => {
        requestedURL = String(input)
        return Response.json({
          acme: {
            models: {
              "messages-model": {
                provider: {
                  npm: "@ai-sdk/anthropic",
                },
              },
            },
          },
        })
      },
    })

    expect(requestedURL).toBe("https://metadata.test/models.json")
    expect(catalog).toEqual({
      acme: {
        models: {
          "messages-model": {
            npm: "@ai-sdk/anthropic",
          },
        },
      },
    })
  })
})

describe("parseLiveMetadata", () => {
  test("returns nothing for basic OpenAI records", () => {
    expect(parseLiveMetadata({ id: "gpt-5", object: "model", owned_by: "openai" })).toBeUndefined()
  })

  test("keeps output-only and name-only metadata", () => {
    expect(parseLiveMetadata({ max_completion_tokens: 1024 })).toEqual({ limit: { output: 1024 } })
    expect(parseLiveMetadata({ display_name: " Local Model " })).toEqual({ name: "Local Model" })
  })
})

const levels = (...efforts: string[]) =>
  efforts.map((effort) => ({ effort, description: `${effort} reasoning` }))

describe("parseCodexCatalog", () => {
  test("keeps the first entry for each slug with its context and levels", () => {
    expect(
      parseCodexCatalog({
        models: [
          { slug: "local", context_window: 121_072, supported_reasoning_levels: levels("low", "high", "none") },
          { slug: "local", context_window: 4_096 },
          { slug: "plain", context_window: 272_000, supported_reasoning_levels: [] },
          { slug: "odd", context_window: -1, supported_reasoning_levels: [{ effort: 3 }, { effort: " low " }, null] },
          { slug: "" },
          { slug: 7 },
          null,
        ],
      }),
    ).toEqual({
      local: { context: 121_072, efforts: ["low", "high", "none"] },
      plain: { context: 272_000, efforts: [] },
      odd: { efforts: ["low"] },
    })
  })

  test("rejects a response without a models array", () => {
    expect(() => parseCodexCatalog({ data: [] })).toThrow("missing the models array")
  })
})

describe("parseServerModalities", () => {
  test("reads lowercase OpenCode modalities by model ID", () => {
    expect(
      parseServerModalities({
        models: [
          {
            name: "models/llama-cpp/local",
            supportedInputModalities: ["text", "image"],
            supportedOutputModalities: ["text"],
          },
          { name: "models/Copilot/gpt-4o", supportedInputModalities: ["TEXT", "IMAGE", "IMAGE", "hologram"] },
          { name: "models/plain", supportedGenerationMethods: ["generateContent"] },
          { name: "models/unknown-only", supportedInputModalities: ["hologram"] },
          { name: "not-prefixed", supportedInputModalities: ["text"] },
          null,
        ],
      }),
    ).toEqual({
      "llama-cpp/local": { input: ["text", "image"], output: ["text"] },
      "Copilot/gpt-4o": { input: ["text", "image"] },
    })
  })

  test("drops a name listed more than once", () => {
    expect(
      parseServerModalities({
        models: [
          { name: "models/shared", supportedInputModalities: ["text"] },
          { name: "models/shared", supportedInputModalities: ["text", "image"] },
          { name: "models/shared", supportedInputModalities: ["text", "image"] },
        ],
      }),
    ).toEqual({})
  })

  test("rejects a response without a models array", () => {
    expect(() => parseServerModalities({ data: [] })).toThrow("missing the models array")
  })
})

describe("resolveServerModels", () => {
  const owners = new Map<string, string | undefined>([
    ["OpenRouter/a", "OpenRouter"],
    ["OpenRouter/b", "OpenRouter"],
    ["OpenRouter/c", "OpenRouter"],
    ["xai/d", "xai"],
    ["Copilot/gpt-4o", "copilot"],
    ["NewLlama/qwen", "ollama"],
    ["llama-cpp/local", "llama-cpp-desktop1"],
    ["llama-cpp/second", "llama-cpp-desktop1"],
    ["Copilot/odd", "copilot"],
  ])
  const compat = ["low", "medium", "high"]
  const template = ["low", "medium", "high", "xhigh", "max"]
  const codex: CodexCatalog = {
    "OpenRouter/a": { context: 272_000, efforts: compat },
    "OpenRouter/b": { context: 272_000, efforts: compat },
    "OpenRouter/c": { context: 272_000, efforts: compat },
    "xai/d": { context: 131_072, efforts: compat },
    "Copilot/gpt-4o": { context: 128_000, efforts: template },
    "NewLlama/qwen": { context: 272_000, efforts: template },
    "llama-cpp/local": { context: 121_072, efforts: ["low", "high", "xhigh", "none"] },
    "llama-cpp/second": { context: 272_000, efforts: ["low", "high", "xhigh", "none"] },
    "Copilot/odd": { context: 272_000, efforts: ["low", "medium", "high", "max"] },
    unowned: { context: 272_000, efforts: [] },
  }

  test("drops server defaults and keeps configured values", () => {
    expect(
      resolveServerModels(
        { codex, modalities: { "llama-cpp/local": { input: ["text", "image"] } } },
        owners,
      ),
    ).toEqual({
      "xai/d": { context: 131_072 },
      "Copilot/gpt-4o": { context: 128_000 },
      "llama-cpp/local": {
        context: 121_072,
        efforts: ["low", "high", "xhigh", "none"],
        modalities: { input: ["text", "image"] },
      },
      "llama-cpp/second": { efforts: ["low", "high", "xhigh", "none"] },
      "Copilot/odd": { efforts: ["low", "medium", "high", "max"] },
    })
  })

  test("drops a level set that most models share even with one owner", () => {
    const single = new Map([
      ["a", "copilot"],
      ["b", "copilot"],
      ["c", "copilot"],
    ])
    expect(
      resolveServerModels(
        {
          codex: {
            a: { context: 272_000, efforts: template },
            b: { context: 272_000, efforts: template },
            c: { context: 64_000, efforts: ["low", "high"] },
          },
        },
        single,
      ),
    ).toEqual({ c: { context: 64_000, efforts: ["low", "high"] } })
  })

  test("always drops the default levels of compatible providers", () => {
    expect(
      resolveServerModels(
        {
          codex: {
            a: { efforts: compat },
            b: { efforts: template },
            c: { efforts: ["low", "high"] },
            d: { efforts: ["none", "low"] },
          },
        },
        new Map([["a", "OpenRouter"]]),
      ),
    ).toEqual({
      b: { efforts: template },
      c: { efforts: ["low", "high"] },
      d: { efforts: ["none", "low"] },
    })
  })

  test("uses no context without a majority window", () => {
    expect(
      resolveServerModels(
        { codex: { a: { context: 1_000 }, b: { context: 2_000 }, c: { context: 3_000 } } },
        new Map(),
      ),
    ).toEqual({})
    expect(resolveServerModels({}, new Map())).toEqual({})
  })
})

describe("server metadata requests", () => {
  test("request the CPA catalog and the Gemini list with the API key", async () => {
    const requests: Request[] = []
    const fetcher = async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input as RequestInfo, init)
      requests.push(request)
      return request.url.includes("/v1beta/")
        ? Response.json({ models: [{ name: "models/local", supportedInputModalities: ["text", "image"] }] })
        : Response.json({ models: [{ slug: "local", context_window: 32_768 }] })
    }
    const input = { baseURL: "http://cliproxy.test:8317/v1", apiKey: "secret", timeoutMs: 1_000, fetcher }

    expect(await discoverCodexCatalog(input)).toEqual({ local: { context: 32_768 } })
    expect(await discoverServerModalities(input)).toEqual({ local: { input: ["text", "image"] } })
    expect(requests.map((request) => request.url)).toEqual([
      "http://cliproxy.test:8317/v1/models?client_version=cpa",
      "http://cliproxy.test:8317/v1beta/models",
    ])
    expect(requests.every((request) => request.headers.get("authorization") === "Bearer secret")).toBe(true)
  })

  test("report HTTP failures", async () => {
    const input = {
      baseURL: "https://example.com/proxy/v1",
      timeoutMs: 1_000,
      fetcher: async () => new Response("nope", { status: 404 }),
    }
    await expect(discoverCodexCatalog(input)).rejects.toThrow(
      "CLIProxyAPI Codex model catalog request failed with HTTP 404: nope",
    )
    await expect(discoverServerModalities(input)).rejects.toThrow(
      "CLIProxyAPI Gemini model list request failed with HTTP 404: nope",
    )
  })
})
