/**
 * Task 2 — original registrations plus the discovery entry.
 *
 * Most tests drive `registerTools` / `registerPrompt` with a small isolated
 * boundary double for the Cordis context and the DSH `tools` service. The
 * double mirrors the runtime semantics this task depends on:
 *
 * - `ctx.tools.register()` takes one argument; there is no step-time `when`;
 * - `ctx.tools.include(registry)` makes an Agent-scoped registry answer
 *   `get(name, agent)` / `getAll(agent)` for the viewing Agent only;
 * - another Agent's restriction is applied to that effective view *before* the
 *   per-Agent set is read, so a disclosure expansion can never widen one;
 * - a model step is one immutable snapshot of the effective view, so a tool
 *   expanded after preparation is only callable next step.
 *
 * A final section uses the real `@deepseek-ai/dsh-tools` runtime when the
 * installation is resolvable (read-only import, no install mutation), mounting
 * its own `NativeToolRegistry` root exactly like `dsh-tool-registry-native`,
 * because the double is deliberately not the shipped implementation.
 */

import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import { DISCLOSURE_GROUPS } from '../lib/host/disclosure.js'
import { PROMPT_TEXT, registerPrompt } from '../lib/host/prompt.js'
import { DISCOVER_TOOL_DESCRIPTION, registerTools } from '../lib/host/tools.js'

const DISCOVER = 'aiterm_discover'
const GROUP_ORDER = Object.keys(DISCLOSURE_GROUPS)
const ORIGINAL_TOOLS = GROUP_ORDER.flatMap((group) => DISCLOSURE_GROUPS[group])

const agentA = { id: 'agent-a' }
const agentB = { id: 'agent-b' }
const modelSelection = Object.freeze({ provider: 'test-provider', model: 'test-model' })

/**
 * Isolated Cordis/tools boundary double.
 *
 * `restrictions` maps an Agent to tool names that another (independent)
 * restriction hides from it, exactly like the real scope-local restriction: the
 * name disappears from the effective view before any Agent-scoped registry is
 * asked. `include(registry)` mirrors the shipped inclusion contract, so the
 * registry this plugin includes is what answers per Agent.
 *
 * @param {{ mode?: string, restrictions?: Map<object, Set<string>>, agents?: object[] }} [options]
 *   `agents` are the Agents that already exist when the plugin loads (a resumed
 *   session mints its Agent first), which the `agents` service lists.
 * @returns {any} harness with the fake context, plugin state and captured data.
 */
function makeHarness({ mode = 'progressive', restrictions = new Map(), agents = [] } = {}) {
  /** @type {Array<{ definition: any, dispose: () => void }>} */
  const registrations = []
  const byName = new Map()
  /** Included registries, in inclusion order; a registry is what answers per Agent. */
  const inclusions = []
  const listeners = new Map()
  const effects = []
  const seeded = [...agents]

  /**
   * @param {string} name tool name.
   * @param {object} [agent] viewing Agent (omitted = the unscoped view).
   * @returns {boolean} whether an independent restriction hides this name.
   */
  const restricted = (name, agent) => agent !== undefined && restrictions.get(agent)?.has(name) === true

  const tools = {
    register(definition) {
      const entry = { definition, dispose: () => {} }
      entry.dispose = () => {
        const index = registrations.indexOf(entry)
        if (index >= 0) registrations.splice(index, 1)
        if (byName.get(definition.name) === definition) byName.delete(definition.name)
      }
      registrations.push(entry)
      byName.set(definition.name, definition)
      return entry.dispose
    },
    include(registry) {
      inclusions.push(registry)
      return () => {
        const index = inclusions.indexOf(registry)
        if (index >= 0) inclusions.splice(index, 1)
      }
    },
    get(name, agent) {
      if (restricted(name, agent)) return undefined
      // Registrations first, then included registries, like the real layer order.
      const own = byName.get(name)
      if (own !== undefined) return own
      for (const source of inclusions) {
        const definition = source.get(name, agent)
        if (definition !== undefined) return definition
      }
      return undefined
    },
    getAll(agent) {
      /** @type {Map<string, any>} */
      const visible = new Map()
      const add = (definition) => {
        if (!restricted(definition.name, agent)) visible.set(definition.name, definition)
      }
      for (const definition of byName.values()) add(definition)
      for (const source of inclusions) for (const definition of source.getAll(agent)) add(definition)
      return [...visible.values()]
    },
  }

  const agentsService = { list: () => [...seeded] }
  const ctx = {
    tools,
    logger: { info() {}, warn() {}, error() {} },
    get(service) {
      return service === 'agents' ? agentsService : undefined
    },
    effect(run, label) {
      const cleanup = run()
      effects.push({ label, cleanup })
      return () => {
        if (typeof cleanup === 'function') cleanup()
      }
    },
    on(event, listener) {
      const entries = listeners.get(event) ?? []
      entries.push(listener)
      listeners.set(event, entries)
      return () => {
        const index = entries.indexOf(listener)
        if (index >= 0) entries.splice(index, 1)
      }
    },
  }

  return {
    ctx,
    tools,
    registrations,
    inclusions,
    effects,
    listeners,
    restrictions,
    plugin: { config: { toolDisclosure: mode }, logger: ctx.logger },
    emit(event, payload) {
      for (const listener of listeners.get(event) ?? []) listener(payload)
    },
    /** Announce one Agent created after the plugin loaded, like the host does. */
    attach(agent) {
      this.emit('agent/created', { agent })
    },
    disposeEffect(label) {
      const record = effects.find((entry) => entry.label === label)
      assert.ok(record, `no effect labelled ${label}`)
      return record.cleanup
    },
  }
}

/**
 * The Agent-scoped registry this plugin included.
 * @param {any} harness harness from {@link makeHarness}.
 * @returns {any} included registry (`get`/`getAll`/`set`).
 */
function agentRegistry(harness) {
  assert.equal(harness.inclusions.length, 1, 'progressive mode includes exactly one Agent-scoped registry')
  return harness.inclusions[0]
}

/**
 * Capture one immutable model step from the effective view, exactly like
 * `ToolStep.capture()`: restrictions already applied, per-Agent set copied now.
 * @param {any} harness harness from {@link makeHarness}.
 * @param {object} agent preparing Agent.
 * @returns {Promise<{ names: string[], has(name: string): boolean, call(name: string, args?: object): Promise<any> }>} step snapshot.
 */
async function prepare(harness, agent) {
  const admitted = new Map(harness.tools.getAll(agent).map((definition) => [definition.name, definition]))
  return {
    names: [...admitted.keys()],
    has(name) {
      return admitted.has(name)
    },
    async call(name, args = {}) {
      const definition = admitted.get(name)
      if (definition === undefined) {
        const error = new Error(`UNKNOWN_TOOL: "${name}" was not admitted into this model step`)
        error.code = 'UNKNOWN_TOOL'
        throw error
      }
      return definition.execute(args, { agent, modelSelection, signal: new AbortController().signal })
    },
  }
}

test('full mode keeps 21 unconditional registrations and registers no discovery entry', async () => {
  const harness = makeHarness({ mode: 'full' })
  registerTools(harness.ctx, harness.plugin)

  assert.equal(harness.registrations.length, 21)
  assert.equal(harness.inclusions.length, 0, 'full mode includes no Agent-scoped registry')
  assert.deepEqual(
    harness.registrations.map(({ definition }) => definition.name).sort(),
    [...ORIGINAL_TOOLS].sort(),
  )
  assert.equal(harness.tools.get(DISCOVER), undefined)

  const step = await prepare(harness, agentA)
  assert.deepEqual(step.names.sort(), [...ORIGINAL_TOOLS].sort())
  // Every registration is unconditional: a direct (non-step) dispatch still
  // resolves it, which is the historical behaviour that must not regress.
  for (const { definition } of harness.registrations) {
    assert.equal(harness.tools.get(definition.name, agentA), definition, definition.name)
  }
})

test('progressive mode includes one Agent-scoped registry and keeps the discovery entry resident', async () => {
  const harness = makeHarness({ mode: 'progressive' })
  registerTools(harness.ctx, harness.plugin)

  // Nothing is registered straight into ctx.tools: one included registry owns
  // the whole surface, so an Agent sees only the names its own set holds.
  assert.deepEqual(harness.registrations, [])
  const registry = agentRegistry(harness)
  assert.deepEqual(
    registry.getAll().map(({ name }) => name).sort(),
    [...ORIGINAL_TOOLS, DISCOVER].sort(),
  )

  // The entry is never part of a business group and is the resident member of
  // every Agent set, so it stays visible from the first step.
  assert.equal(ORIGINAL_TOOLS.includes(DISCOVER), false)
  const discovery = registry.get(DISCOVER)
  assert.equal(typeof discovery.parameters, 'object')
  assert.equal(typeof discovery.output.render, 'function')

  harness.attach(agentA)
  assert.deepEqual(registry.getAll(agentA).map(({ name }) => name), [DISCOVER])
  for (const name of ORIGINAL_TOOLS) assert.equal(registry.get(name, agentA), undefined, name)

  const first = await prepare(harness, agentA)
  assert.deepEqual(first.names, [DISCOVER])

  // An Agent minted before this plugin loaded (a resumed session) is seeded from
  // the `agents` service; a registry that never saw it would answer with nothing.
  const preexisting = { id: 'agent-preexisting' }
  const resumed = makeHarness({ mode: 'progressive', agents: [preexisting] })
  registerTools(resumed.ctx, resumed.plugin)
  assert.deepEqual(agentRegistry(resumed).getAll(preexisting).map(({ name }) => name), [DISCOVER])
  assert.deepEqual((await prepare(resumed, preexisting)).names, [DISCOVER])
})

test('an expansion is per-Agent and only the next step snapshot sees the tools', async () => {
  const harness = makeHarness({ mode: 'progressive' })
  registerTools(harness.ctx, harness.plugin)
  const registry = agentRegistry(harness)
  harness.attach(agentA)

  const first = await prepare(harness, agentA)
  const summary = await first.call(DISCOVER)
  assert.equal(summary.ok, true)
  assert.equal(summary.mode, 'progressive')
  assert.deepEqual(summary.expanded, [])
  assert.deepEqual(summary.groups.map(({ group }) => group), GROUP_ORDER)
  assert.equal(typeof summary.nextStep, 'string')

  const opened = await first.call(DISCOVER, { group: 'session' })
  assert.equal(opened.ok, true)
  assert.deepEqual(opened.expanded, ['session'])
  assert.deepEqual(opened.visible, DISCLOSURE_GROUPS.session)

  // Same step: the admission set was captured before the expansion, so a tool
  // expanded a moment ago is still not callable there.
  assert.equal(first.has('aiterm_list'), false)
  await assert.rejects(first.call('aiterm_list'), /UNKNOWN_TOOL/)

  // The registry now holds exactly the resident entry plus the expanded group,
  // which is the input of the next step.
  assert.deepEqual(
    registry.getAll(agentA).map(({ name }) => name).sort(),
    [DISCOVER, ...DISCLOSURE_GROUPS.session].sort(),
  )

  // Next step: exactly the selected group (plus the resident discovery entry).
  const second = await prepare(harness, agentA)
  assert.deepEqual(second.names.sort(), [DISCOVER, ...DISCLOSURE_GROUPS.session].sort())
  for (const name of [...DISCLOSURE_GROUPS.history, ...DISCLOSURE_GROUPS.automation, ...DISCLOSURE_GROUPS.management]) {
    assert.equal(second.has(name), false, name)
  }
  assert.equal(second.has('aiterm_list'), true)

  // The per-Agent set answers for the expanding Agent only: B, and an object
  // reusing A's id, stay collapsed.
  harness.attach(agentB)
  assert.deepEqual(registry.getAll(agentB).map(({ name }) => name), [DISCOVER])
  const replacement = { id: agentA.id }
  assert.deepEqual(registry.getAll(replacement), [])
  assert.deepEqual((await prepare(harness, replacement)).names, [])

  // B expands history independently; A's session expansion is unaffected.
  const bFirst = await prepare(harness, agentB)
  assert.deepEqual(bFirst.names, [DISCOVER])
  const bOpened = await bFirst.call(DISCOVER, { group: 'history' })
  assert.equal(bOpened.ok, true)
  const bSecond = await prepare(harness, agentB)
  assert.deepEqual(bSecond.names.sort(), [DISCOVER, ...DISCLOSURE_GROUPS.history].sort())
  assert.equal(bSecond.has('aiterm_history'), true)
  assert.equal(bSecond.has('aiterm_list'), false)

  const aAgain = await prepare(harness, agentA)
  assert.deepEqual(aAgain.names.sort(), [DISCOVER, ...DISCLOSURE_GROUPS.session].sort())

  // Repeated expansion is idempotent.
  const again = await aAgain.call(DISCOVER, { group: 'session' })
  assert.deepEqual(again.expanded, ['session'])
})

test('per-Agent visibility fails closed for hostile Agent identities instead of throwing', async () => {
  const harness = makeHarness({ mode: 'progressive' })
  registerTools(harness.ctx, harness.plugin)
  const registry = agentRegistry(harness)
  harness.attach(agentA)

  const throwingId = Object.defineProperties({}, {
    id: {
      get() {
        throw new Error('agent.id exploded')
      },
    },
  })
  const throwingProxy = new Proxy({}, {
    get() {
      throw new Error('agent proxy exploded')
    },
  })

  for (const [label, agent] of [
    ['null', null],
    ['empty object', {}],
    ['empty id', { id: '' }],
    ['blank id', { id: '   ' }],
    ['non-string id', { id: 42 }],
    ['throwing id getter', throwingId],
    ['throwing proxy', throwingProxy],
    ['function', function agent() {}],
  ]) {
    let all
    assert.doesNotThrow(() => {
      all = registry.getAll(agent)
    }, label)
    assert.deepEqual(all, [], label)
    assert.equal(registry.get('aiterm_list', agent), undefined, label)
    // An object that was never attached has no set at all, so its step is empty.
    assert.deepEqual((await prepare(harness, agent)).names, [], label)
  }

  // The omitted-Agent view is the documented unscoped catalogue (restrictions
  // and tool order must be able to name a tool before an Agent sees it), never a
  // per-Agent admission.
  assert.deepEqual(
    registry.getAll().map(({ name }) => name).sort(),
    [...ORIGINAL_TOOLS, DISCOVER].sort(),
  )
  // The Agent that did exist keeps its own, unchanged set.
  assert.deepEqual(registry.getAll(agentA).map(({ name }) => name), [DISCOVER])
})

test('expanding a group never widens another independent restriction', async () => {
  const restrictions = new Map([[agentA, new Set(['aiterm_send', 'aiterm_close'])]])
  const harness = makeHarness({ mode: 'progressive', restrictions })
  registerTools(harness.ctx, harness.plugin)
  const registry = agentRegistry(harness)
  harness.attach(agentA)
  harness.attach(agentB)

  const first = await prepare(harness, agentA)
  const summary = await first.call(DISCOVER)
  assert.equal(summary.ok, true)
  const sessionGroup = summary.groups.find(({ group }) => group === 'session')
  assert.equal(sessionGroup.tools.includes('aiterm_send'), false)
  const managementGroup = summary.groups.find(({ group }) => group === 'management')
  assert.equal(managementGroup.tools.includes('aiterm_close'), false)

  const opened = await first.call(DISCOVER, { group: 'session' })
  assert.equal(opened.ok, true)
  assert.equal(opened.visible.includes('aiterm_send'), false)

  // The disclosure set is about expansion only, so it does name the hidden tool;
  // the independent restriction must still remove it from the effective view
  // (which is what the next prepared step reads).
  assert.equal(registry.get('aiterm_send', agentA)?.name, 'aiterm_send')
  assert.equal(harness.tools.get('aiterm_send', agentA), undefined)

  const next = await prepare(harness, agentA)
  assert.equal(next.has('aiterm_list'), true)
  assert.equal(next.has('aiterm_send'), false)
  await assert.rejects(next.call('aiterm_send', { sessionId: 's', data: 'x' }), /UNKNOWN_TOOL/)

  // The same expansion for an unrestricted Agent does make the tool available.
  const bFirst = await prepare(harness, agentB)
  await bFirst.call(DISCOVER, { group: 'session' })
  const bNext = await prepare(harness, agentB)
  assert.equal(bNext.has('aiterm_send'), true)
})

test('agent disposal collapses that Agent and plugin disposal clears the controller', async () => {
  const harness = makeHarness({ mode: 'progressive' })
  registerTools(harness.ctx, harness.plugin)
  const registry = agentRegistry(harness)

  assert.equal(harness.listeners.get('agent/disposed')?.length, 1)
  assert.equal(harness.listeners.get('agent/created')?.length, 1)

  harness.attach(agentA)
  const first = await prepare(harness, agentA)
  await first.call(DISCOVER, { group: 'session' })
  assert.equal((await prepare(harness, agentA)).has('aiterm_list'), true)

  // Disposal must also collapse this Agent's registry set: the next step reads
  // the registry, so leaving it alone would keep every expanded schema.
  harness.emit('agent/disposed', { agent: agentA })
  assert.deepEqual(registry.getAll(agentA).map(({ name }) => name), [DISCOVER])
  const afterDisposal = await prepare(harness, agentA)
  assert.deepEqual(afterDisposal.names, [DISCOVER])
  const forgotten = await afterDisposal.call(DISCOVER)
  assert.deepEqual(forgotten.expanded, [])

  // B was never involved and keeps its own state.
  harness.attach(agentB)
  const bFirst = await prepare(harness, agentB)
  await bFirst.call(DISCOVER, { group: 'history' })
  assert.equal((await prepare(harness, agentB)).has('aiterm_history'), true)

  // Plugin unload: the controller refuses every call, and the inclusion that
  // carried the schemas into ctx.tools is removed by the same effect chain.
  const dispose = harness.disposeEffect('aiterm: tool disclosure')
  dispose()
  dispose()

  const discoverEntry = registry.get(DISCOVER)
  const refused = await discoverEntry.execute({ group: 'session' }, { agent: agentB })
  assert.equal(refused.ok, false)
  assert.equal(refused.error, 'disposed')
  assert.deepEqual(refused.expanded, [])

  harness.disposeEffect('aiterm: agent-scoped tools')()
  assert.deepEqual(harness.tools.getAll(agentB), [])
})

test('full mode gets the prompt section; progressive keeps the rules in the discovery entry only', () => {
  const sections = []
  const ctx = {
    inject(services, callback) {
      assert.deepEqual(services, ['systemPrompt'])
      callback({
        effect(run) {
          run()
        },
        systemPrompt: {
          section(options) {
            sections.push(options)
            return () => {}
          },
          getSectionOrder() {
            return 42
          },
        },
      })
    },
  }

  registerPrompt(ctx)
  assert.equal(sections.length, 1)
  assert.equal(sections[0].text, PROMPT_TEXT)
  assert.equal(sections[0].text.includes(DISCOVER), false)

  // `progressive` mode registers no section at all: the same rules ride on the
  // always-resident discovery entry, so the request carries them exactly once.
  assert.match(DISCOVER_TOOL_DESCRIPTION, /Discover the SSH\/Telnet toolset/)
  assert.match(DISCOVER_TOOL_DESCRIPTION, /next model step/i)
  assert.match(DISCOVER_TOOL_DESCRIPTION, /permission/i)
  assert.match(DISCOVER_TOOL_DESCRIPTION, /release/i)
  for (const name of ORIGINAL_TOOLS) {
    assert.equal(DISCOVER_TOOL_DESCRIPTION.includes(name), false, `description leaks ${name}`)
  }
})

/**
 * Resolve the real DSH tools runtime when it is installed.
 *
 * This imports the shipped Cordis/ToolsService modules read-only; it never
 * installs, reloads or mutates the running profile. The test is skipped when
 * DSH is not resolvable from this package (for example a plain CI checkout).
 * @returns {Promise<any | null>} runtime or null.
 */
async function loadRealRuntime() {
  /** Modules the characterization needs: the service, a native root, and its step. */
  const specifiers = {
    cordis: '@deepseek-ai/cordis',
    tools: '@deepseek-ai/dsh-tools',
    pipeline: '@deepseek-ai/dsh-tools/pipeline',
    scope: '@deepseek-ai/dsh-scope',
  }
  /** @type {Array<() => Promise<any>>} */
  const loaders = [
    async () => {
      const loadedCordis = await import(specifiers.cordis)
      const loadedTools = await import(specifiers.tools)
      const loadedPipeline = await import(specifiers.pipeline)
      const loadedScope = await import(specifiers.scope)
      return {
        Context: loadedCordis.Context,
        ToolsService: loadedTools.ToolsService,
        NativeToolRegistry: loadedPipeline.NativeToolRegistry,
        ToolStep: loadedPipeline.ToolStep,
        createScope: loadedScope.createScope,
        validateJsonSchemaValue: loadedTools.validateJsonSchemaValue,
        origin: 'package resolution',
      }
    },
  ]
  const install = process.env.DSH_INSTALL_DIR
  if (typeof install === 'string' && install.length > 0) {
    loaders.push(async () => {
      const require = createRequire(join(install, 'package.json'))
      const load = async (specifier) => import(pathToFileURL(require.resolve(specifier)).href)
      const loadedCordis = await load('@deepseek-ai/cordis')
      const loadedTools = await load('@deepseek-ai/dsh-tools')
      const loadedPipeline = await load('@deepseek-ai/dsh-tools/pipeline')
      const loadedScope = await load('@deepseek-ai/dsh-scope')
      return {
        Context: loadedCordis.Context,
        ToolsService: loadedTools.ToolsService,
        NativeToolRegistry: loadedPipeline.NativeToolRegistry,
        ToolStep: loadedPipeline.ToolStep,
        createScope: loadedScope.createScope,
        validateJsonSchemaValue: loadedTools.validateJsonSchemaValue,
        origin: install,
      }
    })
  }
  for (const load of loaders) {
    try {
      return await load()
    } catch {
      // Try the next candidate; the test skips when none resolve.
    }
  }
  return null
}

const realRuntime = await loadRealRuntime()

test(
  'characterization: the real DSH tools runtime enforces the same admission',
  { skip: realRuntime === null ? 'real @deepseek-ai/dsh-tools is not resolvable from this checkout' : false },
  async () => {
    const { Context, ToolsService, NativeToolRegistry, ToolStep, createScope, validateJsonSchemaValue } = realRuntime
    const root = new Context()
    root.provide('systemPrompt')
    root.set('systemPrompt', { tools() {} })
    new ToolsService(root)

    registerTools(root, {
      config: { toolDisclosure: 'progressive' },
      logger: root.logger ?? { info() {}, warn() {}, error() {} },
    })
    // The production host mounts a native root (`dsh-tool-registry-native`); it
    // is what makes `ctx.tools.get/getAll` answer per Agent at all.
    root.tools.setRoot(new NativeToolRegistry())

    const capture = (agent) => ToolStep.capture(root.tools, agent)
    const names = (agent) => capture(agent).declarations.map(({ name }) => name).sort()

    // The unscoped view still names every registration (restrictions and tool
    // order resolve against it), while an Agent sees nothing before it is seeded.
    assert.equal(root.tools.get('aiterm_list')?.name, 'aiterm_list')
    assert.equal(root.tools.get('aiterm_list', agentA), undefined)

    root.emit('agent/created', { agent: agentA })
    assert.equal(root.tools.get(DISCOVER, agentA)?.name, DISCOVER)
    assert.equal(root.tools.get('aiterm_list', agentA), undefined)

    const first = capture(agentA)
    assert.deepEqual(first.declarations.map(({ name }) => name), [DISCOVER])

    const discovered = root.tools.get(DISCOVER, agentA)
    const summary = await discovered.execute({}, { agent: agentA })
    assert.equal(summary.ok, true)
    assert.equal(summary.mode, 'progressive')
    assert.deepEqual(summary.expanded, [])
    assert.deepEqual(validateJsonSchemaValue(discovered.output.schema, summary), [])
    const opened = await discovered.execute({ group: 'session' }, { agent: agentA })
    assert.equal(opened.ok, true)
    assert.deepEqual(validateJsonSchemaValue(discovered.output.schema, opened), [])
    const refused = await discovered.execute({ group: 'session' }, { agent: {} })
    assert.equal(refused.ok, false)
    assert.equal(refused.error, 'missing-agent')
    assert.deepEqual(validateJsonSchemaValue(discovered.output.schema, refused), [])
    // The first snapshot stays immutable after the expansion.
    assert.deepEqual(first.declarations.map(({ name }) => name), [DISCOVER])

    assert.deepEqual(names(agentA), [DISCOVER, ...DISCLOSURE_GROUPS.session].sort())
    assert.equal(capture(agentA).declarations.some(({ name }) => name === 'aiterm_history'), false)

    // Another Agent object starts collapsed even though the registry holds the
    // whole surface.
    root.emit('agent/created', { agent: agentB })
    assert.deepEqual(names(agentB), [DISCOVER])

    // A real Agent-scoped restriction is applied to the effective view before
    // the Agent set is read, so expansion cannot widen it and the catalogue
    // cannot advertise the hidden name.
    const scope = createScope(root, agentA)
    try {
      scope.ctx.tools.restrict({ deny: ['aiterm_send'] })
      assert.equal(root.tools.get('aiterm_send', agentA), undefined)
      const restricted = capture(agentA)
      assert.equal(restricted.declarations.some(({ name }) => name === 'aiterm_send'), false)
      assert.equal(restricted.declarations.some(({ name }) => name === 'aiterm_list'), true)
      const restrictedDiscover = root.tools.get(DISCOVER, agentA)
      const catalogue = await restrictedDiscover.execute({}, { agent: agentA })
      const sessionGroup = catalogue.groups.find(({ group }) => group === 'session')
      assert.equal(sessionGroup.tools.includes('aiterm_send'), false)
      const expanded = await restrictedDiscover.execute({ group: 'session' }, { agent: agentA })
      assert.equal(expanded.ok, true)
      assert.equal(expanded.visible.includes('aiterm_send'), false)
      // The restriction, not the disclosure catalogue, is the gate: the
      // unrestricted view still offers the definition.
      assert.equal(root.tools.get('aiterm_send')?.name, 'aiterm_send')
    } finally {
      await scope.dispose()
    }

    // The production `agent/disposed` wiring collapses the per-Agent set.
    root.emit('agent/disposed', { agent: agentA })
    assert.deepEqual(names(agentA), [DISCOVER])
    const forgotten = await root.tools.get(DISCOVER, agentA).execute({}, { agent: agentA })
    assert.deepEqual(forgotten.expanded, [])
  },
)

/**
 * Mount the plugin's progressive-mode tools on a fresh real DSH ToolsService.
 *
 * Two allow-list scenarios below are characterization tests for production
 * behavior this change deliberately does not alter: an existing scope
 * restriction is authoritative, including when its allow-list predates
 * `aiterm_discover`. They never install, reload or mutate the live profile.
 * @returns {any} fresh real Context with the real tools service and a native root.
 */
function makeRealProgressiveRoot() {
  const { Context, ToolsService, NativeToolRegistry } = realRuntime
  const root = new Context()
  root.provide('systemPrompt')
  root.set('systemPrompt', { tools() {} })
  new ToolsService(root)
  registerTools(root, {
    config: { toolDisclosure: 'progressive' },
    logger: root.logger ?? { info() {}, warn() {}, error() {} },
  })
  root.tools.setRoot(new NativeToolRegistry())
  return root
}

test(
  'characterization: an allow-list holding the 21 existing tools but not aiterm_discover leaves progressive mode with zero tools',
  { skip: realRuntime === null ? 'real @deepseek-ai/dsh-tools is not resolvable from this checkout' : false },
  async () => {
    const { createScope } = realRuntime
    const root = makeRealProgressiveRoot()
    const agent = { id: 'agent-allowlist-legacy' }
    root.emit('agent/created', { agent })
    const scope = createScope(root, agent)
    try {
      // The deployment's pre-existing allow-list: exactly the tool names that
      // existed before progressive disclosure. `aiterm_discover` is a new name,
      // so it is absent from the list.
      scope.ctx.tools.restrict({ allow: ORIGINAL_TOOLS })
      assert.equal(ORIGINAL_TOOLS.includes(DISCOVER), false)

      // The restriction removes the only resident entry, and every remaining
      // name belongs to an unexpanded group, so this Agent's view is empty.
      // Progressive mode cannot fall back to full mode from inside the
      // restricted Agent: adding the new name to the allow-list is the only
      // migration that does not weaken the restriction.
      assert.equal(root.tools.get(DISCOVER, agent), undefined)
      assert.deepEqual(root.tools.getAll(agent), [])
    } finally {
      await scope.dispose()
    }
  },
)

test(
  'characterization: adding aiterm_discover to an allow-list restores progressive mode without widening it',
  { skip: realRuntime === null ? 'real @deepseek-ai/dsh-tools is not resolvable from this checkout' : false },
  async () => {
    const { createScope } = realRuntime
    const root = makeRealProgressiveRoot()
    const agent = { id: 'agent-allowlist-with-discover' }
    root.emit('agent/created', { agent })
    const scope = createScope(root, agent)
    try {
      // Same allow-list plus the new resident entry; one session tool and the
      // whole automation group stay outside the list so the test can prove the
      // restriction still wins.
      const blocked = new Set(['aiterm_send', ...DISCLOSURE_GROUPS.automation])
      const allowed = [DISCOVER, ...ORIGINAL_TOOLS.filter((name) => !blocked.has(name))]
      scope.ctx.tools.restrict({ allow: allowed })

      assert.deepEqual(root.tools.getAll(agent).map(({ name }) => name), [DISCOVER])
      const discover = root.tools.get(DISCOVER, agent)

      // Expansion reports only names that this Agent's restriction leaves
      // visible, so the hidden tool never leaks through the catalogue.
      const opened = await discover.execute({ group: 'session' }, { agent })
      assert.equal(opened.ok, true)
      assert.equal(opened.visible.includes('aiterm_send'), false)
      // A group with no allowed member cannot be expanded.
      const automation = await discover.execute({ group: 'automation' }, { agent })
      assert.equal(automation.ok, false)
      assert.equal(automation.error, 'no-visible-tools')

      assert.deepEqual(
        root.tools.getAll(agent).map(({ name }) => name).sort(),
        [DISCOVER, ...DISCLOSURE_GROUPS.session.filter((name) => name !== 'aiterm_send')].sort(),
      )
      // Including the discovery entry never widens the allow-list: the missing
      // tools are still absent after a group expansion.
      assert.equal(root.tools.get('aiterm_send', agent), undefined)
      assert.equal(root.tools.get('aiterm_batch', agent), undefined)
      assert.equal(root.tools.getAll(agent).some(({ name }) => name === 'aiterm_send'), false)
      assert.equal(root.tools.getAll(agent).some(({ name }) => name === 'aiterm_batch'), false)
    } finally {
      await scope.dispose()
    }
  },
)
