export type CatalogModel = {
  id: string
  ownedBy?: string
  live?: LiveMetadata
}

/**
 * Optional deployment metadata a CLIProxyAPI server may add to `/v1/models`
 * entries. Stock CLIProxyAPI only returns `id`, `object`, `created`, and
 * `owned_by`; these fields require server-side enrichment (for example a
 * CLIProxyAPI plugin). Only the recognized fields below are read:
 *
 * | Wire field              | Meaning                          |
 * | ----------------------- | -------------------------------- |
 * | `display_name`          | Human-readable model name        |
 * | `context_length`        | Deployment context window        |
 * | `max_completion_tokens` | Deployment output-token limit    |
 */
export type LiveMetadata = {
  name?: string
  limit?: {
    context?: number
    output?: number
  }
}

export type ModelMetadata = {
  npm?: string
  name?: string
  family?: string
  toolCall?: boolean
  modalities?: {
    input: string[]
    output: string[]
  }
  limit?: {
    context: number
    input?: number
    output: number
  }
  cost?: {
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
  }
  released?: number
  reasoningEfforts?: string[]
}

export type ModelMetadataCatalog = Record<
  string,
  {
    npm?: string
    models: Record<string, ModelMetadata>
  }
>

type CatalogResponse = {
  data?: unknown
}

export function normalizeBaseURL(value: string) {
  const url = new URL(value)
  const pathname = url.pathname.replace(/\/+$/, "")
  url.pathname = pathname.endsWith("/v1") ? pathname : `${pathname}/v1`
  return url.toString().replace(/\/$/, "")
}

export function parseCatalog(input: unknown): CatalogModel[] {
  if (!isRecord(input)) throw new Error("CLIProxyAPI returned a non-object model catalog")

  const response: CatalogResponse = input
  if (!Array.isArray(response.data)) throw new Error("CLIProxyAPI model catalog is missing the data array")

  const models = response.data
    .map((item) => {
      if (!isRecord(item) || typeof item.id !== "string" || item.id.trim() === "") return
      const live = parseLiveMetadata(item)
      return {
        id: item.id,
        ...(typeof item.owned_by === "string" ? { ownedBy: item.owned_by } : {}),
        ...(live ? { live } : {}),
      }
    })
    .filter((item): item is CatalogModel => item !== undefined)

  if (models.length === 0) throw new Error("CLIProxyAPI returned no usable models")

  const unique = new Map<string, CatalogModel>()
  for (const model of models) {
    if (!unique.has(model.id)) unique.set(model.id, model)
  }
  return [...unique.values()]
}

export async function discoverModels(input: {
  baseURL: string
  apiKey?: string
  timeoutMs: number
  fetcher?: typeof fetch
}) {
  const response = await (input.fetcher ?? fetch)(`${input.baseURL}/models`, {
    headers: input.apiKey ? { Authorization: `Bearer ${input.apiKey}` } : undefined,
    signal: AbortSignal.timeout(input.timeoutMs),
  })

  if (!response.ok) {
    const detail = (await response.text()).trim().slice(0, 300)
    throw new Error(
      `CLIProxyAPI model discovery failed with HTTP ${response.status}${detail ? `: ${detail}` : ""}`,
    )
  }

  return parseCatalog(await response.json())
}

/** One entry of CLIProxyAPI's Codex-client catalog, as served. */
export type CodexCatalogEntry = {
  context?: number
  efforts?: string[]
}

/** CLIProxyAPI's Codex-client catalog, keyed by model ID. */
export type CodexCatalog = Record<string, CodexCatalogEntry>

export type Modalities = {
  input?: string[]
  output?: string[]
}

/** Modalities CLIProxyAPI's Gemini-format model list reports, keyed by model ID. */
export type ServerModalities = Record<string, Modalities>

/**
 * Model details CLIProxyAPI knows but leaves out of `/v1/models`. Each part is
 * absent until it has been downloaded once.
 */
export type ServerMetadata = {
  codex?: CodexCatalog
  modalities?: ServerModalities
}

/** What the server metadata says about one model, after server defaults are removed. */
export type ServerModel = {
  context?: number
  efforts?: string[]
  modalities?: Modalities
}

// `cpa` identifies a CLIProxyAPI-aware client. The value only shapes reasoning
// metadata; it does not filter the model list.
const CODEX_CATALOG_CLIENT_VERSION = "cpa"
const OPENCODE_MODALITIES = new Set(["text", "image", "audio", "video", "pdf"])
// CLIProxyAPI gives every `openai-compatibility` model without `thinking`
// these levels.
const COMPATIBLE_DEFAULT_EFFORTS = ["low", "medium", "high"].join("\0")

/**
 * Parses CLIProxyAPI's Codex-client catalog (`/v1/models?client_version=...`).
 * Values are returned as served, including the defaults described in
 * `resolveServerModels`.
 */
export function parseCodexCatalog(input: unknown): CodexCatalog {
  if (!isRecord(input) || !Array.isArray(input.models)) {
    throw new Error("CLIProxyAPI Codex model catalog is missing the models array")
  }

  const catalog: CodexCatalog = {}
  for (const item of input.models) {
    if (!isRecord(item) || typeof item.slug !== "string" || item.slug.trim() === "") continue
    if (Object.hasOwn(catalog, item.slug)) continue
    const context = tokenLimit(item.context_window)
    const efforts = parseEfforts(item.supported_reasoning_levels)
    catalog[item.slug] = {
      ...(context !== undefined ? { context } : {}),
      ...(efforts !== undefined ? { efforts } : {}),
    }
  }
  return catalog
}

/**
 * Parses CLIProxyAPI's Gemini-format model list (`/v1beta/models`). It reports
 * `supportedInputModalities` and `supportedOutputModalities` only when the
 * server knows them, so no defaults have to be removed.
 *
 * Entries are named `models/<name>`, and plugin-provided models may use a name
 * that differs from their ID. Only names that match a model ID are useful to
 * the caller, so a name listed twice is dropped as ambiguous.
 */
export function parseServerModalities(input: unknown): ServerModalities {
  if (!isRecord(input) || !Array.isArray(input.models)) {
    throw new Error("CLIProxyAPI Gemini model list is missing the models array")
  }

  const modalities = new Map<string, Modalities>()
  const duplicates = new Set<string>()
  for (const item of input.models) {
    if (!isRecord(item) || typeof item.name !== "string" || !item.name.startsWith("models/")) continue
    const id = item.name.slice("models/".length)
    if (id.trim() === "") continue
    if (modalities.has(id) || duplicates.has(id)) {
      modalities.delete(id)
      duplicates.add(id)
      continue
    }
    const inputModalities = parseModalities(item.supportedInputModalities)
    const outputModalities = parseModalities(item.supportedOutputModalities)
    modalities.set(id, {
      ...(inputModalities ? { input: inputModalities } : {}),
      ...(outputModalities ? { output: outputModalities } : {}),
    })
  }

  return Object.fromEntries(
    [...modalities].filter(([, value]) => value.input !== undefined || value.output !== undefined),
  )
}

/**
 * Removes the values CLIProxyAPI's Codex catalog reports for models it knows
 * nothing about, and combines the rest with the Gemini-list modalities.
 *
 * - Context: models without a known context inherit the window of the
 *   server's default Codex template. The window shared by a strict majority of
 *   entries is that default and is dropped. Without a majority, no window is
 *   used.
 * - Reasoning levels: models without known levels either get CLIProxyAPI's
 *   default for compatible providers (`low`, `medium`, `high`) or inherit the
 *   template's levels. That default is dropped. The template's levels vary by
 *   server version, but they are server-wide, while configured levels belong
 *   to one provider. A level set shared by a strict majority of entries, or by
 *   models of more than one owner, is treated as a default and dropped.
 *
 * `owners` maps model IDs to `owned_by` from `/v1/models`.
 */
export function resolveServerModels(
  server: ServerMetadata,
  owners: ReadonlyMap<string, string | undefined>,
): Record<string, ServerModel> {
  const models: Record<string, ServerModel> = {}
  const set = (id: string, value: ServerModel) => {
    models[id] = { ...models[id], ...value }
  }

  const codex = Object.entries(server.codex ?? {})
  const inheritedContext = majority(codex.flatMap(([, entry]) => (entry.context === undefined ? [] : [entry.context])))
  if (inheritedContext !== undefined) {
    for (const [id, entry] of codex) {
      if (entry.context !== undefined && entry.context !== inheritedContext) set(id, { context: entry.context })
    }
  }

  const effortSets = new Map<string, { count: number; owners: Set<string> }>()
  for (const [id, entry] of codex) {
    if (!entry.efforts?.length) continue
    const key = entry.efforts.join("\0")
    const group = effortSets.get(key) ?? { count: 0, owners: new Set<string>() }
    group.count += 1
    const owner = owners.get(id)
    if (owner !== undefined) group.owners.add(owner)
    effortSets.set(key, group)
  }
  for (const [id, entry] of codex) {
    if (!entry.efforts?.length) continue
    const key = entry.efforts.join("\0")
    const group = effortSets.get(key)!
    if (key === COMPATIBLE_DEFAULT_EFFORTS || group.count * 2 > codex.length || group.owners.size > 1) continue
    set(id, { efforts: entry.efforts })
  }

  for (const [id, modalities] of Object.entries(server.modalities ?? {})) set(id, { modalities })
  return models
}

export async function discoverCodexCatalog(input: {
  baseURL: string
  apiKey?: string
  timeoutMs: number
  fetcher?: typeof fetch
}) {
  const body = await fetchServerJSON(
    `${input.baseURL}/models?client_version=${CODEX_CATALOG_CLIENT_VERSION}`,
    "Codex model catalog",
    input,
  )
  return parseCodexCatalog(body)
}

export async function discoverServerModalities(input: {
  baseURL: string
  apiKey?: string
  timeoutMs: number
  fetcher?: typeof fetch
}) {
  // baseURL always ends in /v1; the Gemini-format list lives beside it.
  const body = await fetchServerJSON(
    `${input.baseURL.replace(/\/v1$/, "")}/v1beta/models`,
    "Gemini model list",
    input,
  )
  return parseServerModalities(body)
}

async function fetchServerJSON(
  url: string,
  label: string,
  input: { apiKey?: string; timeoutMs: number; fetcher?: typeof fetch },
) {
  const response = await (input.fetcher ?? fetch)(url, {
    headers: input.apiKey ? { Authorization: `Bearer ${input.apiKey}` } : undefined,
    signal: AbortSignal.timeout(input.timeoutMs),
  })

  if (!response.ok) {
    const detail = (await response.text()).trim().slice(0, 300)
    throw new Error(
      `CLIProxyAPI ${label} request failed with HTTP ${response.status}${detail ? `: ${detail}` : ""}`,
    )
  }

  return response.json() as Promise<unknown>
}

function parseEfforts(input: unknown) {
  if (!Array.isArray(input)) return
  const efforts: string[] = []
  for (const level of input) {
    if (!isRecord(level) || typeof level.effort !== "string") continue
    const effort = level.effort.trim()
    if (effort !== "" && !efforts.includes(effort)) efforts.push(effort)
  }
  return efforts
}

function parseModalities(input: unknown) {
  if (!Array.isArray(input)) return
  const modalities: string[] = []
  for (const value of input) {
    if (typeof value !== "string") continue
    const modality = value.trim().toLowerCase()
    if (OPENCODE_MODALITIES.has(modality) && !modalities.includes(modality)) modalities.push(modality)
  }
  return modalities.length > 0 ? modalities : undefined
}

function majority(values: number[]) {
  const counts = new Map<number, number>()
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1)
  for (const [value, count] of counts) {
    if (count * 2 > values.length) return value
  }
}

export function parseModelMetadataCatalog(input: unknown): ModelMetadataCatalog {
  if (!isRecord(input)) throw new Error("Model metadata service returned a non-object catalog")

  return Object.fromEntries(
    Object.entries(input).flatMap(([providerID, provider]) => {
      if (!isRecord(provider)) return []

      const models = Object.fromEntries(
        Object.entries(isRecord(provider.models) ? provider.models : {}).flatMap(([modelID, model]) => {
          if (!isRecord(model)) return []
          return [[modelID, parseModelMetadata(model)]]
        }),
      )

      const npm = typeof provider.npm === "string" ? provider.npm : undefined
      return npm || Object.keys(models).length > 0
        ? [[providerID, { ...(npm ? { npm } : {}), models }]]
        : []
    }),
  )
}

export async function discoverModelMetadata(input: {
  url: string
  timeoutMs: number
  fetcher?: typeof fetch
}) {
  const response = await (input.fetcher ?? fetch)(input.url, {
    signal: AbortSignal.timeout(input.timeoutMs),
  })

  if (!response.ok) {
    const detail = (await response.text()).trim().slice(0, 300)
    throw new Error(
      `Model metadata discovery failed with HTTP ${response.status}${detail ? `: ${detail}` : ""}`,
    )
  }

  return parseModelMetadataCatalog(await response.json())
}

function parseModelMetadata(model: Record<string, unknown>): ModelMetadata {
  const provider = isRecord(model.provider) ? model.provider : undefined
  const modalities = isRecord(model.modalities) ? model.modalities : undefined
  const limit = isRecord(model.limit) ? model.limit : undefined
  const cost = isRecord(model.cost) ? model.cost : undefined
  const released = typeof model.release_date === "string" ? Date.parse(model.release_date) : Number.NaN
  const reasoningEfforts = parseReasoningEfforts(model.reasoning_options)

  return {
    ...(provider && typeof provider.npm === "string" ? { npm: provider.npm } : {}),
    ...(typeof model.name === "string" ? { name: model.name } : {}),
    ...(typeof model.family === "string" ? { family: model.family } : {}),
    ...(typeof model.tool_call === "boolean" ? { toolCall: model.tool_call } : {}),
    ...(modalities && isStringArray(modalities.input) && isStringArray(modalities.output)
      ? { modalities: { input: modalities.input, output: modalities.output } }
      : {}),
    ...(limit && typeof limit.context === "number" && typeof limit.output === "number"
      ? {
          limit: {
            context: limit.context,
            ...(typeof limit.input === "number" ? { input: limit.input } : {}),
            output: limit.output,
          },
        }
      : {}),
    ...(cost && typeof cost.input === "number" && typeof cost.output === "number"
      ? {
          cost: {
            input: cost.input,
            output: cost.output,
            cacheRead: typeof cost.cache_read === "number" ? cost.cache_read : 0,
            cacheWrite: typeof cost.cache_write === "number" ? cost.cache_write : 0,
          },
        }
      : {}),
    ...(Number.isFinite(released) ? { released } : {}),
    ...(reasoningEfforts ? { reasoningEfforts } : {}),
  }
}

function parseReasoningEfforts(input: unknown) {
  if (!Array.isArray(input)) return
  for (const option of input) {
    if (!isRecord(option) || option.type !== "effort") continue
    if (isStringArray(option.values) && option.values.length > 0) return option.values
  }
}

export function parseLiveMetadata(item: Record<string, unknown>): LiveMetadata | undefined {
  const name =
    typeof item.display_name === "string" && item.display_name.trim() !== ""
      ? item.display_name.trim()
      : undefined
  const context = tokenLimit(item.context_length)
  const output = tokenLimit(item.max_completion_tokens)
  const limit = {
    ...(context !== undefined ? { context } : {}),
    ...(output !== undefined ? { output } : {}),
  }
  if (name === undefined && Object.keys(limit).length === 0) return
  return {
    ...(name !== undefined ? { name } : {}),
    ...(Object.keys(limit).length > 0 ? { limit } : {}),
  }
}

/** Token limits must be finite positive integers; anything else is ignored. */
function tokenLimit(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string")
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
