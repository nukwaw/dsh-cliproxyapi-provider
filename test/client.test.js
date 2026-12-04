import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

async function loadClientPlugin() {
  let definition
  globalThis.window = {
    __ModuleLoader__: {
      load(value) {
        definition = value
      },
    },
  }
  try {
    await import(`../client.js?test-${Math.random().toString(36).slice(2)}`)
    return definition.factory((id) => {
      assert.equal(id, 'react')
      return {}
    })
  } finally {
    delete globalThis.window
  }
}

test('client bundle registers a lifecycle-owned settings section', async () => {
  const plugin = await loadClientPlugin()
  assert.deepEqual(plugin.inject, [
    'slots',
    'locale',
    'remote',
    'remote.credentials',
    'remote.llm',
    'remote.session',
    'configForms',
    'modelDirectories',
  ])

  const registrations = []
  const injections = []
  const slots = {
    inject(name, callback) {
      injections.push(name)
      return callback()
    },
    register(options, component) {
      registrations.push({ options, component })
      return () => {}
    },
  }
  const locale = {
    register(namespace, dictionaries) {
      assert.equal(namespace, 'settings.cliProxyApi')
      assert.deepEqual(Object.keys(dictionaries).sort(), ['en', 'zh'])
      return () => {}
    },
    bind(namespace) {
      assert.equal(namespace, 'settings.cliProxyApi')
      return (key) => key
    },
  }
  const scope = {
    getSnapshot() {
      return { status: 'loading', value: undefined, revision: undefined, writable: false }
    },
    subscribe() {
      return () => {}
    },
    mutate() {
      return Promise.resolve(true)
    },
  }
  const configForms = {
    get(namespace) {
      assert.equal(namespace, 'llm-cliproxyapi')
      return scope
    },
  }
  const effects = []
  const ctx = {
    remote: { $on() { return () => {} } },
    slots,
    locale,
    configForms,
    // ctx.inject is not exposed to dynamic client plugins; calling it must
    // fail loudly so the install flow never regresses to it.
    inject() { throw new Error('ctx.inject is not available to dynamic client plugins') },
    // No directory services: the picker install must abstain.
    get() { return undefined },
    effect(factory) {
      effects.push(factory)
      return () => {}
    },
  }
  plugin.apply(ctx)
  // Dictionaries + picker style are lifecycle-owned; the factories are not
  // invoked by this mock (no DOM in Node).
  assert.equal(effects.length, 2)
  assert.deepEqual(injections, ['settings.section', 'plugins.bundle.config'])
  assert.equal(registrations.length, 2)
  assert.equal(registrations[0].options.name, 'settings.section')
  assert.equal(registrations[0].options.id, 'cliproxyapi')
  assert.equal(registrations[0].options.order, 20)
  assert.equal(registrations[0].options.locale, 'settings.cliProxyApi')
  assert.equal(typeof registrations[0].options.label, 'function')
  assert.equal(typeof registrations[0].options.inject, 'function')
  assert.equal(typeof registrations[0].component, 'function')
  // The same page renders on the plugin's own Plugins page, keyed by package.
  assert.equal(registrations[1].options.name, 'plugins.bundle.config')
  assert.equal(registrations[1].options.key, 'dsh-cliproxyapi-provider')
  assert.equal(registrations[1].component, registrations[0].component)
  // The injected seat is named apart from the Plugins page's own `form` prop.
  const pageSeat = registrations[1].options.inject()
  assert.equal(typeof pageSeat.settingsForm.mutate, 'function')
  assert.equal('form' in pageSeat, false)
})

test('client adds only the speed chip when directory services are present', async () => {
  const plugin = await loadClientPlugin()
  const registrations = []
  const slots = {
    inject(name, callback) {
      return callback()
    },
    register(options, component) {
      registrations.push({ options, component })
      return () => {}
    },
  }
  const scope = {
    getSnapshot() {
      return { status: 'ready', value: { speedMode: 'fast' }, revision: 3, writable: true }
    },
    subscribe() {
      return () => {}
    },
  }
  const directory = {
    store: { subscribe() { return () => {} }, getSnapshot() { return { groups: [], current: null, status: 'ready', error: null, failures: [] } } },
    load() { return Promise.resolve() },
    select() { return Promise.resolve() },
  }
  const ctx = {
    remote: { $on() { return () => {} } },
    slots,
    locale: {
      register() { return () => {} },
      bind() { return (key) => key },
    },
    configForms: { get() { return scope } },
    inject() { throw new Error('ctx.inject is not available to dynamic client plugins') },
    // In production the runner gates activation on the exported inject list,
    // so both services exist before apply runs.
    get(name) {
      if (name === 'sessions') return { subagentAddress: () => undefined }
      if (name === 'modelDirectories') return { directoryFor: () => directory }
      return undefined
    },
    effect() {
      return () => {}
    },
  }
  plugin.apply(ctx)
  assert.ok(plugin.inject.includes('modelDirectories'))
  // The built-in picker keeps its seat; only the speed chip is added.
  assert.equal(registrations.some((entry) => entry.options.name === 'conversation.input.model'), false)
  const chip = registrations.find((entry) => entry.options.name === 'conversation.input.right')
  assert.ok(chip)
  assert.equal(chip.options.id, 'cliproxyapi-speed')
  const chipProps = chip.options.inject('session-1')
  assert.equal(chipProps.directory, directory.store)
  assert.equal(typeof chipProps.preference.set, 'function')
})

test('client owns only its Settings section and keeps the configuration accessible', async () => {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /setInterval\s*\(/)
  assert.doesNotMatch(source, /MutationObserver/)
  assert.doesNotMatch(source, /querySelector(All)?\s*\(/)
  assert.match(source, /settings\.section/)
  assert.match(source, /conversation\.input\.right/)
  assert.doesNotMatch(source, /conversation\.input\.model/)
  assert.doesNotMatch(source, /settings\.plugins\.tab/)
  assert.match(source, /ctx\.configForms\.get/)
  assert.match(source, /plugins\.bundle\.config/)
  assert.match(source, /slots\.inject\(SETTINGS_SLOT/)
  assert.match(source, /form\.mutate\(/)
  assert.match(source, /form\.subscribe\(/)
  assert.match(source, /remote\.\$on\('credentials\/reference-updated'/)
  assert.match(source, /role: 'status'/)
})

test('configuration validates the draft, stores the key, and writes the entry config', async () => {
  const plugin = await loadClientPlugin()
  let discoveryNs
  let discoveryRequest
  let stored
  let mutation
  const form = {
    mutate: async (ops) => {
      mutation = ops
      return true
    },
  }
  const operations = {
    describeCredential: async (ref) => {
      assert.equal(ref, 'DSH_CLIPROXY_API_KEY')
      return { configured: false }
    },
    storeCredential: async (ref, value) => {
      stored = { ref, value }
    },
    discoverModels: async (ns, request) => {
      discoveryNs = ns
      discoveryRequest = request
      return [{ id: 'gpt-5.6-sol', name: 'GPT 5.6 Sol' }]
    },
  }
  const messages = { noModels: 'no models', notSaved: 'not saved' }
  const result = await plugin.installConfiguration(
    form,
    operations,
    'http://127.0.0.1:8317/v1',
    'sk-new',
    { speedMode: 'fast', models: ['gpt-5.6-sol'] },
    messages,
  )
  assert.equal(discoveryNs, 'llm-cliproxyapi')
  assert.equal(discoveryRequest.provider, 'CLIProxyAPI')
  assert.equal(discoveryRequest.baseURL, 'http://127.0.0.1:8317/v1')
  assert.equal(discoveryRequest.apiKey, 'sk-new')
  assert.deepEqual(stored, { ref: 'DSH_CLIPROXY_API_KEY', value: 'sk-new' })
  assert.deepEqual(mutation, [
    { op: 'set', path: ['baseURL'], value: 'http://127.0.0.1:8317/v1' },
    { op: 'set', path: ['speedMode'], value: 'fast' },
    { op: 'set', path: ['models'], value: ['gpt-5.6-sol'] },
  ])
  assert.equal(result.discovered.length, 1)
  assert.equal(result.hasCredential, true)
})

test('configuration refuses a server without usable models', async () => {
  const plugin = await loadClientPlugin()
  let mutated = false
  const form = {
    mutate: async () => {
      mutated = true
      return true
    },
  }
  await assert.rejects(
    plugin.installConfiguration(form, {
      describeCredential: async () => ({ configured: false }),
      storeCredential: async () => {},
      discoverModels: async () => [],
    }, 'http://127.0.0.1:8317/v1', '', { speedMode: 'standard' }, { noModels: 'no models', notSaved: 'not saved' }),
    /no models/,
  )
  assert.equal(mutated, false)
})

test('a rejected write reports that nothing was saved', async () => {
  const plugin = await loadClientPlugin()
  const form = { mutate: async () => false }
  const operations = {
    describeCredential: async () => ({ configured: false }),
    storeCredential: async () => {},
    discoverModels: async () => [{ id: 'gpt-5.6-sol' }],
  }
  await assert.rejects(
    plugin.installConfiguration(form, operations, 'http://127.0.0.1:8317/v1', '', { speedMode: 'standard' }, { noModels: 'no models', notSaved: 'not saved' }),
    /not saved/,
  )
})

test('removing the configuration unsets the base URL', async () => {
  const plugin = await loadClientPlugin()
  const mutations = []
  const form = {
    mutate: async (ops) => {
      mutations.push(ops)
      return true
    },
  }
  await plugin.removeConfiguration(form, { notSaved: 'not saved' })
  assert.deepEqual(mutations, [[
    { op: 'unset', path: ['baseURL'] },
    { op: 'unset', path: ['models'] },
  ]])
})

test('fast mode support follows the predefined gpt family rule', async () => {
  const plugin = await loadClientPlugin()
  assert.equal(plugin.supportsFastMode('gpt-5.6-sol'), true)
  assert.equal(plugin.supportsFastMode('gpt-6-astra'), true)
  assert.equal(plugin.supportsFastMode('kimi-for-coding'), false)
  assert.equal(plugin.supportsFastMode(undefined), false)
})

test('preference snapshots memoize until the entry config changes', async () => {
  const plugin = await loadClientPlugin()
  let snapshot = { status: 'ready', revision: 1, writable: true, value: { baseURL: 'http://x/v1', speedMode: 'fast' } }
  const sets = []
  const form = {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    mutate: async (ops) => {
      sets.push(ops)
      return true
    },
  }
  const preference = plugin.createPreference(form)
  const first = preference.getSnapshot()
  assert.equal(preference.getSnapshot(), first)
  assert.equal(first.speedMode, 'fast')
  assert.equal('webSearch' in first, false, 'the search preference is gone')
  snapshot = { ...snapshot, revision: 2, value: { ...snapshot.value, speedMode: 'standard' } }
  const second = preference.getSnapshot()
  assert.notEqual(second, first)
  assert.equal(second.speedMode, 'standard')
  await preference.set({ speedMode: 'fast' })
  assert.deepEqual(sets, [[{ op: 'set', path: ['speedMode'], value: 'fast' }]])
})
