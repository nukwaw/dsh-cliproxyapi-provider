// Shared preference contract between the server plugin and the browser client.
// DSH 0.2 addresses an editable settings section by profile entry id, so the
// namespace below is the Host entry id the bundle patch inserts; the fields are
// volatile Config fields of this plugin, and the provider route itself is
// served by this plugin's own adapter.

export const SETTINGS_NAMESPACE = 'llm-cliproxyapi'

export const BASE_URL_FIELD = 'baseURL'
export const SPEED_MODE_FIELD = 'speedMode'
export const MODELS_FIELD = 'models'

export const SPEED_MODE_STANDARD = 'standard'
export const SPEED_MODE_FAST = 'fast'
export const DEFAULT_SPEED_MODE = SPEED_MODE_STANDARD

export const normalizeSpeedMode = (value) =>
  [SPEED_MODE_STANDARD, SPEED_MODE_FAST].includes(value) ? value : DEFAULT_SPEED_MODE

export const normalizeBaseURL = (value) => {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim().replace(/\/+$/, '')
  return trimmed || undefined
}

/**
 * The optional model whitelist: a non-empty array serves only the listed
 * catalog ids; an empty array (or anything malformed) serves the whole
 * catalog. Stale ids survive a catalog change — they simply match nothing
 * until the proxy advertises them again.
 */
export const normalizeModelFilter = (value) => {
  if (!Array.isArray(value)) return []
  return [...new Set(value.filter((id) => typeof id === 'string' && id.length > 0))]
}
