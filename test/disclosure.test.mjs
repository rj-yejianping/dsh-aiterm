/**
 * Task 1 — per-Agent progressive disclosure state and grouping.
 *
 * These tests derive every expectation by hand from the task brief:
 * the 21 registered `aiterm_*` tools, their four groups, and the rule that a
 * group expansion is owned by one live Agent object. A controller may drive the
 * included Agent-scoped registry directly (identity checks need it) or be built
 * from a bare effective `tools.get(name, agent)` view (direct callers); either
 * way the catalogue only ever advertises names that view resolves to one of
 * this plugin's own definitions.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { DEFAULT_CONFIG, resolveConfig } from '../lib/host/config.js'
import { createAgentToolRegistry, createDisclosure } from '../lib/host/disclosure.js'
import { registerTools } from '../lib/host/tools.js'

/** The 21 tools that exist in `lib/host/tools.js`, grouped by the brief. */
const GROUPS = {
  session: [
    'aiterm_list',
    'aiterm_status',
    'aiterm_read',
    'aiterm_screen',
    'aiterm_screenshot',
    'aiterm_wait',
    'aiterm_send',
    'aiterm_release_control',
  ],
  history: ['aiterm_history', 'aiterm_audit', 'aiterm_export'],
  automation: ['aiterm_batch', 'aiterm_script_list', 'aiterm_script_save', 'aiterm_script_run'],
  management: ['aiterm_connect', 'aiterm_disconnect', 'aiterm_reconnect', 'aiterm_resize', 'aiterm_close', 'aiterm_autolog'],
}

const GROUP_ORDER = ['session', 'history', 'automation', 'management']
const ALL_TOOLS = GROUP_ORDER.flatMap((group) => GROUPS[group])

/** Distinct Agent doubles: object identity is the disclosure identity. */
const agentA = { id: 'agent-a' }
const agentB = { id: 'agent-b' }
const agentAChild = { id: 'agent-a-child', session: { header: { origin: 'subagent', parentSession: 'agent-a' } } }
const agentAReplacement = { id: 'agent-a' }

/**
 * A boundary double for the DSH `tools` service.
 *
 * It mirrors the real contract used by disclosure:
 * - `get(name)` is the global view;
 * - `get(name, agent)` is that Agent's effective view, which returns the same
 *   global definition unless a restriction hides it (`undefined`) or a
 *   scope-local registration shadows it (a different object).
 * - `definitions` exposes the exact definition objects, so a test can register
 *   them in an Agent-scoped registry and let identity decide ownership.
 * @param {{ hidden?: Map<object, Set<string>>, impostors?: Map<object, Set<string>>, throwForAgent?: boolean }} [options] scenario.
 * @returns {{ get(name: string, agent?: object): object | undefined, definitions: Map<string, object> }} fake service.
 */
function makeTools({ hidden = new Map(), impostors = new Map(), throwForAgent = false } = {}) {
  const definitions = new Map(ALL_TOOLS.map((name) => [name, Object.freeze({ name })]))
  return {
    definitions,
    get(name, agent) {
      if (agent === undefined) return definitions.get(name)
      if (throwForAgent) throw new Error('tool view unavailable')
      if (hidden.get(agent)?.has(name) === true) return undefined
      if (impostors.get(agent)?.has(name) === true) return { name, execute: 'scope-local impostor' }
      return definitions.get(name)
    },
  }
}

/**
 * Build the Agent-scoped registry a controller needs for identity checks.
 *
 * Registration stores the very objects the boundary double hands back, which is
 * what lets the controller tell one of its own tools from a scope-local
 * definition that shadows the same name.
 * @param {{ definitions: Map<string, object> }} tools boundary double.
 * @returns {ReturnType<typeof createAgentToolRegistry>} registry holding those definitions.
 */
function makeAgentRegistry(tools) {
  const registry = createAgentToolRegistry()
  for (const definition of tools.definitions.values()) registry.register(definition)
  return registry
}

/**
 * @param {string} mode disclosure mode.
 * @param {...any} tools explicit tools service double (omitted = complete fake).
 * @returns {ReturnType<typeof createDisclosure>} controller.
 */
function disclose(mode, ...tools) {
  return createDisclosure({ mode, tools: tools.length === 0 ? makeTools() : tools[0] })
}

/** @param {object} result discover/expand result. @returns {Record<string, string[]>} group -> tools. */
function groupMap(result) {
  return Object.fromEntries(result.groups.map(({ group, tools }) => [group, tools]))
}

test('configuration defaults to full disclosure and rejects unknown values', () => {
  assert.equal(DEFAULT_CONFIG.toolDisclosure, 'full')
  assert.equal(resolveConfig({}).toolDisclosure, 'full')
  assert.equal(resolveConfig({ toolDisclosure: 'progressive' }).toolDisclosure, 'progressive')
  for (const invalid of ['FULL', 'Progressive', 'progressive ', 'on', '', null, 0, 1, {}, ['progressive']]) {
    assert.equal(resolveConfig({ toolDisclosure: invalid }).toolDisclosure, 'full', `invalid value ${String(invalid)}`)
  }
})

test('missing or invalid mode falls back to full disclosure for every Agent', () => {
  for (const mode of [undefined, 'FULL', 'progressive ', null, 1, {}]) {
    const disclosure = disclose(mode)
    const found = disclosure.discover(agentA)
    assert.equal(found.mode, 'full', `mode ${String(mode)}`)
    assert.deepEqual(found.expanded, GROUP_ORDER)
    assert.deepEqual(found.visible, ALL_TOOLS)
    for (const name of ALL_TOOLS) {
      assert.equal(disclosure.isVisible(agentA, name), true, name)
      for (const invalidAgent of [undefined, null, {}, { tools: {}, logger: {} }, function agent() {}]) {
        assert.equal(disclosure.isVisible(invalidAgent, name), false, `${String(invalidAgent)}:${name}`)
      }
    }
    assert.equal(disclosure.isVisible(agentA, 'aiterm_discover'), false)
    disclosure.dispose()
  }
})

test('the 21 tools each belong to exactly one group and no other names are advertised', () => {
  const disclosure = disclose('progressive')
  const found = disclosure.discover(agentA)
  assert.equal(found.ok, true)
  assert.equal(found.mode, 'progressive')
  assert.deepEqual(
    found.groups.map(({ group }) => group),
    GROUP_ORDER,
  )
  assert.deepEqual(groupMap(found), GROUPS)

  const seen = new Map()
  for (const { group, tools } of found.groups) {
    assert.equal(new Set(tools).size, tools.length, `no duplicate in ${group}`)
    for (const name of tools) {
      assert.equal(seen.has(name), false, `${name} appears in ${seen.get(name)} and ${group}`)
      seen.set(name, group)
    }
  }
  assert.equal(seen.size, 21)
  assert.deepEqual([...seen.keys()].sort(), [...ALL_TOOLS].sort())
  assert.equal(seen.has('aiterm_discover'), false)

  for (const [group, expected] of Object.entries(GROUPS)) {
    const fresh = disclose('progressive')
    const expanded = fresh.expand(agentA, group)
    assert.equal(expanded.ok, true, group)
    assert.deepEqual(expanded.expanded, [group])
    assert.deepEqual(expanded.visible, expected, `${group} exposes exactly its members`)
    for (const name of ALL_TOOLS) {
      assert.equal(fresh.isVisible(agentA, name), expected.includes(name), `${group}: ${name}`)
    }
  }
})

test('expansion is owned by the Agent object: B, children, and same-id replacements stay collapsed', () => {
  const disclosure = disclose('progressive')
  const opened = disclosure.expand(agentA, 'session')
  assert.equal(opened.ok, true)
  assert.deepEqual(opened.expanded, ['session'])
  assert.deepEqual(opened.visible, GROUPS.session)

  for (const other of [agentB, agentAChild, agentAReplacement]) {
    assert.deepEqual(disclosure.discover(other).expanded, [])
    for (const name of GROUPS.session) {
      assert.equal(disclosure.isVisible(other, name), false, `${other.id}:${name}`)
    }
  }
  for (const group of ['history', 'automation', 'management']) {
    for (const name of GROUPS[group]) assert.equal(disclosure.isVisible(agentA, name), false, name)
  }

  const openedB = disclosure.expand(agentB, 'history')
  assert.deepEqual(openedB.expanded, ['history'])
  const openedReplacement = disclosure.expand(agentAReplacement, 'management')
  assert.equal(openedReplacement.ok, true)
  assert.deepEqual(disclosure.discover(agentAReplacement).expanded, ['management'])
  assert.deepEqual(disclosure.discover(agentA).expanded, ['session'])
  assert.deepEqual(disclosure.discover(agentB).expanded, ['history'])
  assert.deepEqual(disclosure.discover(agentAChild).expanded, [])
})

test('repeated and interleaved expansion is idempotent and order-stable', () => {
  const disclosure = disclose('progressive')
  disclosure.expand(agentA, 'session')
  const twice = disclosure.expand(agentA, 'session')
  assert.deepEqual(twice.expanded, ['session'])
  assert.deepEqual(twice.visible, GROUPS.session)

  disclosure.expand(agentA, 'history')
  disclosure.expand(agentA, 'session')
  disclosure.expand(agentA, 'history')
  for (let index = 0; index < 50; index += 1) disclosure.expand(agentA, 'automation')
  assert.deepEqual(disclosure.discover(agentA).expanded, ['session', 'history', 'automation'])

  disclosure.expand(agentB, 'management')
  disclosure.expand(agentB, 'management')
  assert.deepEqual(disclosure.discover(agentB).expanded, ['management'])
  assert.deepEqual(disclosure.discover(agentA).expanded, ['session', 'history', 'automation'])
  assert.equal(disclosure.isVisible(agentB, 'aiterm_history'), false)
  assert.equal(disclosure.isVisible(agentB, 'aiterm_close'), true)
})

test('invalid Agent identity and unknown groups are refused without changing state', () => {
  const disclosure = disclose('progressive')
  for (const invalidAgent of [
    undefined,
    null,
    'agent-a',
    42,
    true,
    {},
    { tools: {}, logger: {} },
    { session: { header: {} } },
    function agent() {},
    { id: '' },
    { id: '   ' },
    { id: 42 },
  ]) {
    const expanded = disclosure.expand(invalidAgent, 'session')
    assert.equal(expanded.ok, false, String(invalidAgent))
    assert.equal(expanded.error, 'missing-agent')
    assert.deepEqual(expanded.expanded, [])
    assert.deepEqual(expanded.visible, [])
    assert.equal(disclosure.isVisible(invalidAgent, 'aiterm_list'), false)

    const found = disclosure.discover(invalidAgent)
    assert.equal(found.ok, false)
    assert.equal(found.error, 'missing-agent')
    assert.deepEqual(found.groups, [])
    assert.deepEqual(found.visible, [])
  }
  for (const invalidGroup of ['SESSION', 'list', 'aiterm_list', '', null, 42, { group: 'session' }]) {
    const expanded = disclosure.expand(agentA, invalidGroup)
    assert.equal(expanded.ok, false, String(invalidGroup))
    assert.equal(expanded.error, 'unknown-group')
    assert.deepEqual(expanded.expanded, [])
  }
  assert.deepEqual(disclosure.discover(agentA).expanded, [])
})

test('forget collapses that Agent only, and a later expansion starts clean', () => {
  const disclosure = disclose('progressive')
  disclosure.expand(agentA, 'session')
  disclosure.expand(agentB, 'history')
  assert.equal(disclosure.isVisible(agentA, 'aiterm_list'), true)

  disclosure.forget(agentA)
  assert.equal(disclosure.isVisible(agentA, 'aiterm_list'), false)
  assert.deepEqual(disclosure.discover(agentA).expanded, [])
  assert.deepEqual(disclosure.discover(agentB).expanded, ['history'])

  const again = disclosure.expand(agentA, 'session')
  assert.equal(again.ok, true)
  assert.equal(disclosure.isVisible(agentA, 'aiterm_list'), true)

  disclosure.forget(agentB)
  assert.deepEqual(disclosure.discover(agentB).expanded, [])
  disclosure.forget(undefined)
  disclosure.forget(null)
  disclosure.forget('agent-a')
})

test('forget also collapses the registry set the next model step reads', () => {
  const tools = makeTools()
  const registry = makeAgentRegistry(tools)
  const disclosure = createDisclosure({ mode: 'progressive', registry, tools })

  disclosure.attach(agentA)
  disclosure.expand(agentA, 'session')
  assert.deepEqual(
    registry.getAll(agentA).map(({ name }) => name),
    GROUPS.session,
  )

  // Clearing the expansion alone would leave a disposed Agent holding every
  // schema it expanded, so the visible set has to collapse with it.
  disclosure.forget(agentA)
  assert.deepEqual(registry.getAll(agentA), [])
  assert.equal(disclosure.isVisible(agentA, 'aiterm_list'), false)
})

test('the Agent-scoped registry keeps one set per Agent and rejects unknown names', () => {
  const registry = createAgentToolRegistry()
  const list = Object.freeze({ name: 'aiterm_list' })
  const dispose = registry.register(list)

  // The omitted-Agent view is the unscoped catalogue; a specific Agent only
  // sees the set it was given, and nothing before that.
  assert.equal(registry.get('aiterm_list'), list)
  assert.deepEqual(registry.getAll(), [list])
  assert.equal(registry.get('aiterm_list', agentA), undefined)
  assert.deepEqual(registry.getAll(agentA), [])

  registry.set(agentA, ['aiterm_list'])
  assert.equal(registry.get('aiterm_list', agentA), list)
  assert.equal(registry.get('aiterm_list', agentB), undefined)
  registry.set(agentB, [])
  assert.deepEqual(registry.getAll(agentB), [])

  // Naming something this registry does not hold fails instead of silently
  // advertising a tool the plugin never registered.
  assert.throws(() => registry.set(agentA, ['aiterm_missing']), /unregistered tool "aiterm_missing"/)
  // A rejected set leaves the previous one intact.
  assert.equal(registry.get('aiterm_list', agentA), list)

  // A stale disposer must not remove a newer definition under the same name.
  const replacement = Object.freeze({ name: 'aiterm_list' })
  const disposeReplacement = registry.register(replacement)
  dispose()
  assert.equal(registry.get('aiterm_list'), replacement)
  assert.equal(registry.get('aiterm_list', agentA), replacement)
  disposeReplacement()
  assert.equal(registry.get('aiterm_list'), undefined)
  assert.deepEqual(registry.getAll(agentA), [])

  for (const invalid of [null, undefined, {}, { name: '' }, { name: 42 }]) {
    assert.throws(() => registry.register(invalid), TypeError, String(invalid))
  }
})

test('a resident entry stays visible to every Agent, expanded or not', () => {
  const disclosure = createDisclosure({
    mode: 'progressive',
    tools: makeTools(),
    resident: ['aiterm_discover'],
  })

  // The discovery entry is the one schema a collapsed Agent always carries.
  assert.equal(disclosure.isVisible(agentA, 'aiterm_discover'), true)
  assert.equal(disclosure.isVisible(agentA, 'aiterm_list'), false)
  assert.deepEqual(disclosure.discover(agentA).expanded, [])
  // It is a resident entry, not a business group member.
  assert.equal(disclosure.discover(agentA).visible.includes('aiterm_discover'), false)

  disclosure.expand(agentA, 'session')
  assert.equal(disclosure.isVisible(agentA, 'aiterm_discover'), true)
  assert.equal(disclosure.isVisible(agentA, 'aiterm_list'), true)
  assert.equal(disclosure.isVisible(agentB, 'aiterm_list'), false)
  assert.equal(disclosure.isVisible(agentB, 'aiterm_discover'), true)
})

test('names hidden by the effective Agent tool view are never advertised', () => {
  const hidden = new Map([[agentA, new Set(['aiterm_read', 'aiterm_history', 'aiterm_batch'])]])
  const disclosure = disclose('progressive', makeTools({ hidden }))

  const found = disclosure.discover(agentA)
  assert.equal(found.ok, true)
  assert.deepEqual(found.groups.find(({ group }) => group === 'session').tools, [
    'aiterm_list',
    'aiterm_status',
    'aiterm_screen',
    'aiterm_screenshot',
    'aiterm_wait',
    'aiterm_send',
    'aiterm_release_control',
  ])
  assert.deepEqual(found.groups.find(({ group }) => group === 'history').tools, ['aiterm_audit', 'aiterm_export'])
  assert.deepEqual(found.groups.find(({ group }) => group === 'automation').tools, [
    'aiterm_script_list',
    'aiterm_script_save',
    'aiterm_script_run',
  ])
  assert.equal(found.visible.includes('aiterm_read'), false)
  assert.equal(found.visible.includes('aiterm_history'), false)
  assert.equal(found.visible.includes('aiterm_batch'), false)

  const expanded = disclosure.expand(agentA, 'session')
  assert.deepEqual(expanded.visible, found.groups.find(({ group }) => group === 'session').tools)
  assert.equal(expanded.visible.includes('aiterm_read'), false)

  assert.deepEqual(groupMap(disclosure.discover(agentB)), GROUPS)
})

test('scope-local impostors shadowing an aiterm name are not advertised', () => {
  // Identity is only decidable against the Agent-scoped registry that holds this
  // plugin's own definitions: a same-named definition from another scope must
  // not be mistaken for one of ours.
  const tools = makeTools({ impostors: new Map([[agentA, new Set(['aiterm_list', 'aiterm_send'])]]) })
  const registry = makeAgentRegistry(tools)
  const disclosure = createDisclosure({ mode: 'progressive', registry, tools })

  const found = disclosure.discover(agentA)
  assert.deepEqual(found.groups.find(({ group }) => group === 'session').tools, [
    'aiterm_status',
    'aiterm_read',
    'aiterm_screen',
    'aiterm_screenshot',
    'aiterm_wait',
    'aiterm_release_control',
  ])
  assert.equal(found.visible.includes('aiterm_list'), false)
  assert.equal(found.visible.includes('aiterm_send'), false)
  // Reading the catalogue probes the full set and then restores this Agent's
  // real one, so an unexpanded Agent is left with nothing.
  assert.deepEqual(registry.getAll(agentA), [])

  const expanded = disclosure.expand(agentA, 'session')
  assert.equal(expanded.ok, true)
  assert.equal(expanded.visible.includes('aiterm_list'), false)
  assert.equal(expanded.visible.includes('aiterm_send'), false)
  // The expansion set names the group members (the gate is not a permission
  // check); only the catalogue is identity-filtered, so the conflicting
  // definitions stay out of what discovery advertises.
  assert.deepEqual(
    registry.getAll(agentA).map(({ name }) => name),
    GROUPS.session,
  )

  assert.deepEqual(groupMap(disclosure.discover(agentB)), GROUPS)
})

test('a missing or throwing tools.get reports unavailability and does not expand', () => {
  const alwaysThrows = {
    get() {
      throw new Error('tool view unavailable')
    },
  }
  const throwsForAgent = {
    get(name, agent) {
      if (agent !== undefined) throw new Error('tool view unavailable')
      return { name }
    },
  }
  for (const tools of [undefined, {}, { get: undefined }, { get: null }, alwaysThrows, throwsForAgent]) {
    const disclosure = disclose('progressive', tools)
    const found = disclosure.discover(agentA)
    assert.equal(found.ok, false, String(tools))
    assert.equal(found.error, 'catalog-unavailable', String(tools))
    assert.deepEqual(found.groups, [])
    assert.deepEqual(found.visible, [])

    const expanded = disclosure.expand(agentA, 'session')
    assert.equal(expanded.ok, false)
    assert.equal(expanded.error, 'catalog-unavailable')
    assert.deepEqual(expanded.expanded, [])
    assert.deepEqual(expanded.visible, [])
    assert.equal(disclosure.isVisible(agentA, 'aiterm_list'), false)
  }
})

test('a failed expansion leaves state untouched and can be retried after recovery', () => {
  const definitions = new Map(ALL_TOOLS.map((name) => [name, Object.freeze({ name })]))
  let broken = true
  const tools = {
    get(name, agent) {
      if (broken) throw new Error('tool view unavailable')
      if (agent === undefined) return definitions.get(name)
      return definitions.get(name)
    },
  }
  const disclosure = disclose('progressive', tools)

  assert.equal(disclosure.expand(agentA, 'session').error, 'catalog-unavailable')
  assert.equal(disclosure.isVisible(agentA, 'aiterm_list'), false)
  assert.deepEqual(disclosure.discover(agentA).expanded, [])

  broken = false
  assert.deepEqual(disclosure.discover(agentA).expanded, [])
  const retried = disclosure.expand(agentA, 'session')
  assert.equal(retried.ok, true)
  assert.equal(disclosure.isVisible(agentA, 'aiterm_list'), true)
})

test('expanding a group whose tools are all hidden is refused without changing state', () => {
  const definitions = new Map(ALL_TOOLS.map((name) => [name, Object.freeze({ name })]))
  const hidden = new Set(GROUPS.session)
  const tools = {
    get(name, agent) {
      if (agent === undefined) return definitions.get(name)
      return hidden.has(name) ? undefined : definitions.get(name)
    },
  }
  const disclosure = disclose('progressive', tools)
  assert.equal(disclosure.expand(agentA, 'history').ok, true)

  const refused = disclosure.expand(agentA, 'session')
  assert.equal(refused.ok, false)
  assert.equal(refused.error, 'no-visible-tools')
  assert.deepEqual(refused.expanded, ['history'])
  assert.deepEqual(disclosure.discover(agentA).expanded, ['history'])
  assert.equal(disclosure.isVisible(agentA, 'aiterm_read'), false)

  hidden.delete('aiterm_list')
  const partial = disclosure.expand(agentA, 'session')
  assert.equal(partial.ok, true)
  assert.deepEqual(partial.expanded, ['session', 'history'])
  assert.deepEqual(partial.visible, ['aiterm_list', ...GROUPS.history])
  assert.equal(disclosure.isVisible(agentA, 'aiterm_list'), true)
  // isVisible reports the expansion gate only; DSH's restriction still removes
  // the hidden sibling, so the catalogue must keep it out of `visible`.
  assert.equal(disclosure.isVisible(agentA, 'aiterm_read'), true)
  assert.equal(partial.visible.includes('aiterm_read'), false)
  assert.equal(partial.groups.find(({ group }) => group === 'session').tools.includes('aiterm_read'), false)
})

test('tool names hidden from an Agent never appear in any serialized result or refusal', () => {
  const hidden = new Map([[agentA, new Set(['aiterm_list'])]])
  const disclosure = disclose('progressive', makeTools({ hidden }))
  const results = [
    disclosure.discover(agentA),
    disclosure.expand(agentA, 'session'),
    disclosure.discover(undefined),
    disclosure.expand(undefined, 'session'),
    disclosure.expand(agentA, 'not-a-group'),
    disclosure.discover({}),
    disclosure.discover({ tools: {}, logger: {} }),
  ]
  assert.equal(JSON.stringify(results).includes('aiterm_list'), false)

  const blackout = disclose('progressive', makeTools({ hidden: new Map([[agentA, new Set(ALL_TOOLS)]]) }))
  const blackoutResults = JSON.stringify([blackout.discover(agentA), blackout.expand(agentA, 'session')])
  assert.equal(blackout.expand(agentA, 'session').error, 'no-visible-tools')
  for (const name of ALL_TOOLS) {
    assert.equal(blackoutResults.includes(name), false, name)
  }
})

test('unknown group input is not reflected back', () => {
  const disclosure = disclose('progressive')
  const hostile = `aiterm_${'x'.repeat(4096)}`
  const refused = disclosure.expand(agentA, hostile)
  assert.equal(refused.ok, false)
  assert.equal(refused.error, 'unknown-group')
  assert.equal(Object.hasOwn(refused, 'group'), false)
  assert.equal(JSON.stringify(refused).includes(hostile), false)
  assert.deepEqual(disclosure.discover(agentA).expanded, [])
})

test('the real tools.js registrations equal the union of the disclosure groups', () => {
  const registered = []
  const ctx = {
    effect(run) {
      run()
      return () => {}
    },
    tools: {
      register(definition) {
        registered.push(definition)
        return () => {}
      },
    },
    logger: { info() {}, warn() {}, error() {} },
  }
  registerTools(ctx, { config: {}, logger: ctx.logger })

  const names = registered.map((definition) => definition.name)
  assert.equal(names.length, 21)
  assert.equal(new Set(names).size, names.length)
  assert.deepEqual([...names].sort(), [...ALL_TOOLS].sort())
})

test('discovery records cross-group prerequisites and permission hints', () => {
  const disclosure = disclose('progressive')
  const found = disclosure.discover(agentA)

  assert.deepEqual(
    Object.fromEntries(found.dependencies.map(({ group, requires }) => [group, requires])),
    { session: [], history: ['session'], automation: ['session'], management: ['session'] },
  )
  for (const { group, requires, hint } of found.dependencies) {
    assert.equal(typeof hint, 'string')
    assert.ok(hint.length > 0, group)
    if (requires.length > 0) assert.match(hint, /session/i, group)
  }
  assert.equal(typeof found.nextStep, 'string')
  assert.match(found.nextStep, /next model step/i)
  assert.ok(Array.isArray(found.hints))
  const hints = [...found.hints, ...found.dependencies.map(({ hint }) => hint)].join('\n')
  assert.match(hints, /permission/i)
  assert.match(hints, /read-only|write-only|control/i)
})

test('dispose clears every Agent and stops disclosure', () => {
  const disclosure = disclose('progressive')
  disclosure.expand(agentA, 'session')

  disclosure.dispose()
  assert.equal(disclosure.isVisible(agentA, 'aiterm_list'), false)
  assert.equal(disclosure.isVisible(agentB, 'aiterm_list'), false)

  const expanded = disclosure.expand(agentA, 'session')
  assert.equal(expanded.ok, false)
  assert.equal(expanded.error, 'disposed')
  assert.deepEqual(expanded.expanded, [])

  const found = disclosure.discover(agentA)
  assert.equal(found.ok, false)
  assert.equal(found.error, 'disposed')
  assert.deepEqual(found.groups, [])

  disclosure.dispose()
  disclosure.forget(agentA)
})
