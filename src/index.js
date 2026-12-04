import z from '@deepseek-ai/schemastery'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { assertUsableApiKey, resolveImageAttachmentAccess, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import { catalogURL, readCodexCatalog } from './catalog.js'
import { createCliProxyApiProvider, toPiModel, webRoutingOf } from './provider.js'
import {
  BASE_URL_FIELD,
  DEFAULT_SPEED_MODE,
  MODELS_FIELD,
  SETTINGS_NAMESPACE,
  SPEED_MODE_FAST,
  SPEED_MODE_FIELD,
  SPEED_MODE_STANDARD,
  normalizeBaseURL,
  normalizeModelFilter,
  normalizeSpeedMode,
} from './settings-contract.js'

// The connection preferences are volatile Config fields (see below), which a
// schemastery older than 3.19 cannot express. A profile can still carry such a
// copy beside this plugin, so fail with an actionable message instead of a
// TypeError from inside the schema expression.
if (typeof z.string().volatile !== 'function') {
  throw new Error('llm-cliproxyapi: @deepseek-ai/schemastery >= 3.19 is required for volatile Config fields;'
    + ' the installed copy is too old — update the plugin so its dependency is installed')
}

const MAX_CATALOG_BYTES = 4 * 1024 * 1024
const API_KEY_REF = credentialRef('DSH_CLIPROXY_API_KEY')
const PROVIDER = 'CLIProxyAPI'
const NO_MODELS = new Set()

export const PLACEHOLDER_AUTHORIZATION = 'Bearer dsh-cliproxyapi-no-key'

export const name = 'llm-cliproxyapi'
export const inject = ['settings', 'credentials', 'llm', 'timer']

/**
 * The connection preferences are volatile Config fields: the settings page
 * writes this plugin entry's config, and Loader commits a changed value into
 * the running reference without remounting the plugin. They live in Config
 * rather than a separate settings section because DSH 0.2 addresses every
 * editable section by profile entry id.
 */
export const Config = z.object({
  [BASE_URL_FIELD]: z.string().default('').volatile(),
  [SPEED_MODE_FIELD]: z.union([SPEED_MODE_STANDARD, SPEED_MODE_FAST])
    .default(DEFAULT_SPEED_MODE)
    .volatile(),
  [MODELS_FIELD]: z.array(z.string()).default([]).volatile(),
  defaultContextWindow: z.number().step(1).min(1).default(262144),
  defaultMaxTokens: z.number().step(1).min(1).default(32768),
  defaultInput: z.array(z.union(['text', 'image'])).default(['text']),
  headers: z.dict(z.string()).default({}),
  fetchTimeoutMs: z.number().step(1).min(1).default(15000),
  retryInitialMs: z.number().step(1).min(1).default(3000),
  retryMaxMs: z.number().step(1).min(1).default(60000),
  refreshIntervalMs: z.number().step(1).min(0).default(300000),
  includeHiddenModels: z.boolean().default(false),
})

// Route defaults mirrored from llm-pi-ai's resolved profile; custom PiAiAdapter
// profiles bypass its settings-backed resolver, so every value it would
// default for a declared route must be complete here.
const STREAM_IDLE_TIMEOUT_MS = 300000
const MAX_REQUEST_IMAGE_BYTES = 20 * 1024 * 1024
const MAX_REQUEST_IMAGES = 50
const IMAGE_OFFLOAD_COUNT_QUANTUM = 10
const REQUEST_IMAGE_PIXEL_BUDGET = 2048 * 2048
const REQUEST_IMAGE_MAX_BYTES = 1024 * 1024
// Agent recovery owns visible attempts; the registered route carries the
// adapter's default policy so the retry layer never sees an unresolved route.
const ROUTE_RETRY_POLICY = resolveRetryPolicy(undefined, 'llm-cliproxyapi: route retryPolicy')

function headerKey(headers, expected) {
  const normalized = expected.toLowerCase()
  return Object.keys(headers ?? {}).find((key) => key.toLowerCase() === normalized)
}

function profileHeadersOf(configuredHeaders, hasApiKey) {
  const headers = { ...configuredHeaders }
  const authorization = headerKey(headers, 'authorization')
  if (hasApiKey) {
    if (authorization !== undefined && headers[authorization] === PLACEHOLDER_AUTHORIZATION) {
      delete headers[authorization]
    }
  } else if (authorization === undefined) {
    headers.authorization = PLACEHOLDER_AUTHORIZATION
  }
  return headers
}

/** Headers for catalog fetches: a stored key authenticates, the placeholder never leaves. */
function catalogHeadersOf(configuredHeaders, apiKey) {
  const headers = { ...configuredHeaders }
  const authorization = headerKey(headers, 'authorization')
  if (apiKey !== undefined) {
    if (authorization !== undefined && headers[authorization] === PLACEHOLDER_AUTHORIZATION) {
      delete headers[authorization]
    }
    headers.authorization = `Bearer ${apiKey}`
  } else if (authorization !== undefined && headers[authorization] === PLACEHOLDER_AUTHORIZATION) {
    delete headers[authorization]
  }
  return headers
}

async function optionalApiKey(ctx, supplied) {
  const raw = supplied === undefined
    ? (await ctx.credentials.resolve(API_KEY_REF))?.value
    : supplied
  const key = typeof raw === 'string' ? raw.trim() : ''
  if (!key) return undefined
  return assertUsableApiKey(key, name, API_KEY_REF)
}

async function fetchCatalog(request, config, signal) {
  const baseURL = normalizeBaseURL(request.baseURL)
  if (!baseURL) throw new TypeError('CLIProxyAPI baseURL must not be empty')
  const apiKey = await request.resolveApiKey()
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(new Error('CLIProxyAPI catalog request timed out')), config.fetchTimeoutMs)
  const fetchSignal = signal === undefined ? controller.signal : AbortSignal.any([controller.signal, signal])
  let response
  try {
    response = await fetch(catalogURL(baseURL), {
      headers: { accept: 'application/json', ...catalogHeadersOf(config.headers, apiKey) },
      signal: fetchSignal,
    })
  } finally {
    clearTimeout(timeout)
  }
  if (!response.ok) throw new Error(`CLIProxyAPI catalog request failed (HTTP ${response.status})`)
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > MAX_CATALOG_BYTES) {
    throw new Error('CLIProxyAPI model catalog exceeds the 4 MiB limit')
  }
  const text = await response.text()
  if (text.length > MAX_CATALOG_BYTES) throw new Error('CLIProxyAPI model catalog exceeds the 4 MiB limit')
  let body
  try {
    body = JSON.parse(text)
  } catch (error) {
    throw new Error('CLIProxyAPI model catalog is not valid JSON', { cause: error })
  }
  return readCodexCatalog(body, {
    defaultContextWindow: config.defaultContextWindow,
    defaultMaxTokens: config.defaultMaxTokens,
    defaultInput: config.defaultInput,
    includeHiddenModels: config.includeHiddenModels,
  })
}

/**
 * Describe the harness-side search tier that serves models the upstream cannot
 * search for. The web seam only publishes registered provider identities, so
 * this reports presence rather than probing a provider's usability, and it
 * never touches the network.
 */
function localSearchTier(ctx) {
  let registered = 0
  try {
    registered = ctx.get('web')?.listProviders?.().search?.length ?? 0
  } catch {
    registered = 0
  }
  return registered === 0
    ? 'no local search provider is registered, so those calls fail with WEB_PROVIDER_CREDENTIAL_MISSING'
    : 'a registered local search provider serves those calls'
}

/** pi-ai keeps nothing in this store: the route authenticates per request. */
const emptyCredentialStore = Object.freeze({
  read: () => Promise.resolve(undefined),
  list: () => Promise.resolve([]),
  modify: () => Promise.resolve(undefined),
  delete: () => Promise.resolve(),
})

const emptyAuthContext = Object.freeze({
  env: () => Promise.resolve(undefined),
  fileExists: () => Promise.resolve(false),
})

export function apply(ctx, config) {
  // The plugin owns a purpose-built settings page, so the Plugins page must
  // not render a second, auto-generated form for the same entry.
  ctx.effect(() => ctx.settings.configure({ auto: false }, ctx.fiber), 'llm-cliproxyapi: settings page policy')
  // Editable sections are addressed by profile entry id; the client page and
  // the model-discovery registration below both use this namespace.
  const settingsNamespace = ctx.fiber?.entry?.options?.id ?? SETTINGS_NAMESPACE

  let catalog
  let catalogRevision = 0
  let profileKey
  let profileSnapshot = new Map()
  let hasStoredKey = false
  let registration
  let registrationPending = false

  const configuredBaseURL = () => normalizeBaseURL(config[BASE_URL_FIELD].get())

  // Read lazily per dispatch: a preference change needs no profile rebuild.
  const preferences = () => ({
    speedMode: normalizeSpeedMode(config[SPEED_MODE_FIELD].get()),
    fastModelIds: catalog?.fastModelIds ?? NO_MODELS,
    searchModelIds: catalog?.searchModelIds ?? NO_MODELS,
    browsingModelIds: catalog?.browsingModelIds ?? NO_MODELS,
  })

  // Web tool routing is reported once per model per catalog revision: how the
  // upstream reaches the web is a catalog fact, and repeating it per request
  // would drown the log.
  const routingNotices = new Map()
  const reportRouting = (model) => {
    const id = model?.id
    if (typeof id !== 'string' || id.length === 0 || routingNotices.get(id) === catalogRevision) return
    routingNotices.set(id, catalogRevision)
    const { search, browsing } = webRoutingOf(model, preferences())
    if (!search) {
      ctx.logger.info(`llm-cliproxyapi: model "${id}" has no native web search upstream; DSH's local web tools serve it (${localSearchTier(ctx)})`)
    } else if (browsing) {
      ctx.logger.info(`llm-cliproxyapi: model "${id}" routes web search and page retrieval upstream`)
    } else {
      ctx.logger.info(`llm-cliproxyapi: model "${id}" routes web search upstream; page retrieval stays local`)
    }
  }

  const adapter = new PiAiAdapter({
    profiles: () => profiles(),
    // Keyless deployments stay "configured": pi-ai falls back to the route's
    // placeholder Authorization header when no request credential resolves.
    resolveApiKey: () => optionalApiKey(ctx),
    auth: Object.freeze({ credentials: emptyCredentialStore, authContext: emptyAuthContext }),
    resolveAttachments: () => ctx.get('attachments'),
    resolveImageAccess: (attachments, ref) => resolveImageAttachmentAccess(
      attachments,
      (hostPath) => ctx.get('fs')?.processPathFromHostPath(hostPath),
      ref,
    ),
    onReplayDegrade: ({ provider, model, reason }) => {
      ctx.logger.warn(`llm-cliproxyapi: unusable replay state on assistant history for route "${provider}/${model}"; sending that message as provider-neutral content (${reason})`)
    },
  })

  function profiles() {
    const baseURL = configuredBaseURL()
    if (baseURL === undefined || catalog === undefined) {
      profileKey = undefined
      if (profileSnapshot.size !== 0) profileSnapshot = new Map()
      return profileSnapshot
    }
    const headers = profileHeadersOf(config.headers, hasStoredKey)
    // The model whitelist needs no catalog refetch: it rides the profile key
    // so the next adapter operation rebuilds on the changed selection.
    const filter = normalizeModelFilter(config[MODELS_FIELD].get())
    const key = JSON.stringify([baseURL, catalogRevision, headers, filter])
    if (key === profileKey) return profileSnapshot
    const allowed = new Set(filter)
    const listed = allowed.size === 0
      ? catalog.models
      : catalog.models.filter((model) => allowed.has(model.id))
    const piModels = listed.map((model) => toPiModel(model, baseURL, PROVIDER))
    profileKey = key
    profileSnapshot = new Map([[PROVIDER, Object.freeze({
      provider: PROVIDER,
      displayName: PROVIDER,
      headers,
      piProvider: createCliProxyApiProvider({
        id: PROVIDER,
        name: PROVIDER,
        baseURL,
        models: piModels,
        resolvePreferences: preferences,
        onDispatch: reportRouting,
      }),
      configuredMaxTokens: new Map(),
      // PiAiAdapter reads per-model catalog diagnostics on every resolution;
      // this plugin's catalog is fetched live, so there are none to report.
      modelErrors: new Map(),
      streamIdleTimeoutMs: STREAM_IDLE_TIMEOUT_MS,
      maxRequestImageBytes: MAX_REQUEST_IMAGE_BYTES,
      maxRequestImages: MAX_REQUEST_IMAGES,
      imageOffloadCountQuantum: IMAGE_OFFLOAD_COUNT_QUANTUM,
      requestImagePixelBudget: REQUEST_IMAGE_PIXEL_BUDGET,
      requestImageMaxBytes: REQUEST_IMAGE_MAX_BYTES,
      retryPolicy: ROUTE_RETRY_POLICY,
      // pi-ai owns prompt_cache_key and encrypted reasoning replay; explicit
      // values keep the proxy cache contract auditable. SSE avoids pooled
      // WebSocket reuse across credential changes.
      cacheRetention: 'short',
      transport: 'sse',
    })]])
    return profileSnapshot
  }

  function ensureRegistration() {
    const routes = configuredBaseURL() === undefined || catalog === undefined ? [] : [PROVIDER]
    try {
      if (registration === undefined) {
        if (routes.length === 0) return
        registration = ctx.llm.registerAdapter(routes, adapter)
      } else {
        registration.replace(routes)
      }
      registrationPending = false
    } catch (error) {
      // The route can still be held by a legacy llm-pi-ai profile mid-removal;
      // the next adapters-updated event retries the takeover.
      if (error?.code !== 'DUPLICATE_ADAPTER') throw error
      registrationPending = true
    }
  }
  ctx.on('llm/adapters-updated', () => {
    // The route can be held by a legacy llm-pi-ai profile written by old
    // versions; once the user removes that profile, the released route is
    // taken over here.
    if (registrationPending) ensureRegistration()
  })

  ctx.llm.registerModelDiscovery(settingsNamespace, (request, signal) => fetchCatalog({
    baseURL: request.baseURL,
    resolveApiKey: () => optionalApiKey(ctx, request.apiKey),
  }, config, signal).then((result) => result.models))

  let stopped = false
  let running = false
  let rerun = false
  let wakeDispose
  let activeController

  const cancelWake = () => {
    wakeDispose?.()
    wakeDispose = undefined
  }

  const schedule = ({ delay, authOnly = false } = {}) => {
    if (stopped) return
    cancelWake()
    if (delay !== undefined) {
      wakeDispose = ctx.timeout(() => {
        wakeDispose = undefined
        void drain()
      }, delay)
      return
    }
    if (authOnly && catalog !== undefined) {
      // A credential change only rewrites the Authorization story: rebuild the
      // profile from the cached catalog without hitting the network.
      void (async () => {
        hasStoredKey = (await optionalApiKey(ctx)) !== undefined
        profiles()
      })()
      return
    }
    void drain()
  }

  const drain = async () => {
    if (running) {
      rerun = true
      return
    }
    running = true
    let delay
    try {
      do {
        rerun = false
        if (stopped) return
        const baseURL = configuredBaseURL()
        if (baseURL === undefined) {
          catalog = undefined
          catalogRevision += 1
          profiles()
          ensureRegistration()
          delay = undefined
          continue
        }
        activeController = new AbortController()
        try {
          const result = await fetchCatalog({
            baseURL,
            resolveApiKey: () => optionalApiKey(ctx),
          }, config, activeController.signal)
          hasStoredKey = (await optionalApiKey(ctx)) !== undefined
          const capabilityEntries = [...result.capabilities]
          catalog = {
            models: result.models,
            fastModelIds: new Set(capabilityEntries.filter(([, c]) => c.fast).map(([id]) => id)),
            searchModelIds: new Set(capabilityEntries.filter(([, c]) => c.search).map(([id]) => id)),
            browsingModelIds: new Set(capabilityEntries.filter(([, c]) => c.browsing).map(([id]) => id)),
            nativeSearchCount: capabilityEntries.filter(([, c]) => c.search).length,
            unsupportedSearchCount: capabilityEntries.filter(([, c]) => c.declaredSearch === false).length,
          }
          catalogRevision += 1
          profiles()
          ensureRegistration()
          delay = config.refreshIntervalMs > 0 ? config.refreshIntervalMs : undefined
          ctx.logger.info(`llm-cliproxyapi: synchronized ${catalog.models.length} models from ${baseURL} (${catalog.nativeSearchCount} with native web search, ${catalog.unsupportedSearchCount} upstream-declared unsupported)`)
        } catch (error) {
          if (stopped) return
          ctx.logger.warn(`llm-cliproxyapi: catalog refresh failed: ${error?.message ?? error}`)
          delay = Math.min(config.retryMaxMs, Math.max(config.retryInitialMs, delay === undefined ? config.retryInitialMs : delay * 2))
        } finally {
          activeController = undefined
        }
      } while (rerun)
    } finally {
      running = false
      if (!stopped && delay !== undefined) schedule({ delay })
    }
  }

  // Loader reports volatile-only config edits (the settings page's writes) with
  // their changed paths. Preferences are read per dispatch and the model
  // whitelist rides the profile key, so only a connection change resyncs.
  ctx.on('loader/volatile-update', (paths) => {
    if (paths.some((path) => path.length === 1 && path[0] === BASE_URL_FIELD)) schedule()
  })
  ctx.on('credentials/reference-updated', (ref) => {
    if (ref === API_KEY_REF) schedule({ authOnly: true })
  })
  ctx.effect(() => () => {
    stopped = true
    cancelWake()
    activeController?.abort(new Error('CLIProxyAPI provider plugin disposed'))
  })

  schedule()
}
