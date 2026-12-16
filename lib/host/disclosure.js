/**
 * Per-Agent progressive disclosure state and grouping.
 *
 * The {@link createDisclosure} controller owns the "which groups has this Agent
 * expanded" state plus the static grouping of every registered `aiterm_*` tool.
 * It deliberately knows nothing about registration: the tool layer asks
 * {@link Disclosure#isVisible} from the step-time `when` condition (progressive
 * mode only) and exposes {@link Disclosure#discover} / {@link Disclosure#expand}
 * through the always-resident discovery entry.
 *
 * Identity is the live DSH `Agent` object, never a session id: a child, a fork,
 * or a freshly restored session that happens to reuse an id is a different
 * object and therefore starts collapsed. A valid Agent must expose a non-empty
 * string `id` (the installed DSH `Agent` contract); plugin contexts, context-like
 * objects, and bare functions are refused. There is no parent-chain lookup here —
 * the terminal owner rule stays in `registry.js` and is deliberately independent
 * from what an Agent may see.
 *
 * Discovery never grants permission. It only decides which schemas are offered;
 * every existing AI read/write mode, human takeover, and guard still applies at
 * execution time.
 */

/**
 * Group name -> ordered member tool names.
 *
 * Every registered model-facing tool appears in exactly one group, in the order
 * the discovery result should present it.
 * @type {Readonly<Record<string, readonly string[]>>}
 */
export const DISCLOSURE_GROUPS = Object.freeze({
  session: Object.freeze([
    'aiterm_list',
    'aiterm_status',
    'aiterm_read',
    'aiterm_screen',
    'aiterm_screenshot',
    'aiterm_wait',
    'aiterm_send',
    'aiterm_release_control',
  ]),
  history: Object.freeze(['aiterm_history', 'aiterm_audit', 'aiterm_export']),
  automation: Object.freeze(['aiterm_batch', 'aiterm_script_list', 'aiterm_script_save', 'aiterm_script_run']),
  management: Object.freeze([
    'aiterm_connect',
    'aiterm_disconnect',
    'aiterm_reconnect',
    'aiterm_resize',
    'aiterm_close',
    'aiterm_autolog',
  ]),
})

/** Stable presentation order of the groups. */
const GROUP_ORDER = Object.freeze(Object.keys(DISCLOSURE_GROUPS))

/** Tool name -> owning group. */
const GROUP_BY_TOOL = new Map()
for (const group of GROUP_ORDER) {
  for (const name of DISCLOSURE_GROUPS[group]) GROUP_BY_TOOL.set(name, group)
}

/** Every discoverable tool name. */
const ALL_TOOLS = Object.freeze(GROUP_ORDER.flatMap((group) => DISCLOSURE_GROUPS[group]))

/**
 * Cross-group prerequisites, surfaced in the discovery result.
 *
 * They are hints, not access control: a model may still expand any group, but
 * history/automation/management calls need a session id that only the session
 * group can provide. Hints never spell out tool names, because a name hidden
 * from the Agent by another restriction must not leak through prose.
 */
const DEPENDENCIES = Object.freeze([
  Object.freeze({
    group: 'session',
    requires: Object.freeze([]),
    hint: 'Start here: the session group lists sessions and returns the ids every other group needs. AI read-only/write-only modes and human control still refuse calls.',
  }),
  Object.freeze({
    group: 'history',
    requires: Object.freeze(['session']),
    hint: 'Expand session first and list sessions: history, audit, and export need an existing session id.',
  }),
  Object.freeze({
    group: 'automation',
    requires: Object.freeze(['session']),
    hint: 'Expand session first and list sessions: batch and scripts run against existing session ids.',
  }),
  Object.freeze({
    group: 'management',
    requires: Object.freeze(['session']),
    hint: 'Expand session first: disconnect, reconnect, resize, and close need an existing session id; connect creates one and autolog is deployment-wide.',
  }),
])

/** Fixed reminders attached to every discovery result. */
const HINTS = Object.freeze([
  'Expansion reveals tool schemas only; it never grants permission. Existing read-only/write-only AI modes and human control still refuse tool calls.',
  'Expansion applies to the next model step; a tool expanded in this step is not callable until the next step.',
  'List sessions from the session group before history, automation, or management operations that use a session id.',
])

const NEXT_STEP = 'Expansion takes effect on the next model step.'
const FULL_MODE_STEP = 'Full mode: every aiterm tool is registered unconditionally for every Agent.'

/**
 * A live DSH Agent exposes `id` as a branded non-empty string (`SessionId`).
 * A plugin context, a context-like object, an array, or a bare function is not
 * an Agent, even if it is an object.
 * @param {unknown} value candidate Agent.
 * @returns {boolean} whether the value is a live Agent handle.
 */
function isAgent(value) {
  if (value === null || typeof value !== 'object') return false
  const id = value.id
  return typeof id === 'string' && id.trim().length > 0
}

/**
 * @param {unknown} mode configured mode.
 * @returns {'full' | 'progressive'} the effective mode; anything else is full.
 */
function normalizeMode(mode) {
  return mode === 'progressive' ? 'progressive' : 'full'
}

/**
 * @returns {Array<{ group: string, requires: string[], hint: string }>} fresh dependency copies.
 */
function dependencyList() {
  return DEPENDENCIES.map(({ group, requires, hint }) => ({ group, requires: [...requires], hint }))
}

/**
 * @param {'full' | 'progressive'} mode effective mode.
 * @param {string} error machine-readable refusal.
 * @param {string[]} [expanded] expansion state to report truthfully.
 * @param {Record<string, unknown>} [extra] additional fields.
 * @returns {Record<string, any>} a fail-closed result.
 */
function refusal(mode, error, expanded = [], extra = {}) {
  return {
    ok: false,
    error,
    mode,
    groups: [],
    expanded: [...expanded],
    visible: [],
    dependencies: dependencyList(),
    hints: [...HINTS],
    nextStep: mode === 'full' ? FULL_MODE_STEP : NEXT_STEP,
    ...extra,
  }
}

/**
 * @param {Set<string>} expandedGroups expanded group names.
 * @returns {string[]} those names in presentation order.
 */
function orderExpanded(expandedGroups) {
  return GROUP_ORDER.filter((group) => expandedGroups.has(group))
}

/**
 * @param {Array<{ group: string, tools: string[] }>} groups catalogue.
 * @param {string[]} expanded expanded group names.
 * @returns {string[]} effective names currently offered.
 */
function visibleNames(groups, expanded) {
  const byGroup = new Map(groups.map(({ group, tools }) => [group, tools]))
  return expanded.flatMap((group) => byGroup.get(group) ?? [])
}

/**
 * Create the per-Agent tool registry that carries progressive disclosure in
 * this DSH build.
 *
 * DSH registers a tool for a scope, not for a step: `ctx.tools.register()`
 * takes one argument, so a step-time `{ when }` predicate is not part of the
 * installed contract. The supported way to keep a schema out of an Agent's
 * step snapshot is to include a registry whose `get`/`getAll` answer per
 * Agent, exactly like `@deepseek-ai/dsh-tools`'s `AgentToolRegistry`. This
 * mirrors that contract without importing a `@deepseek-ai/*` module, so the
 * plugin keeps working against any host that ships `ctx.tools.include()`.
 *
 * @returns {{
 *   register(tool: { name: string }): () => void,
 *   get(name: string, agent?: object): { name: string } | undefined,
 *   getAll(agent?: object): Array<{ name: string }>,
 *   set(agent: object, names: string[]): void,
 * }} registry.
 */
export function createAgentToolRegistry() {
  /** @type {Map<string, { name: string }>} */
  const entries = new Map()
  /** @type {WeakMap<object, Set<string>>} */
  const added = new WeakMap()

  return {
    /**
     * @param {{ name: string }} tool registered definition.
     * @returns {() => void} disposer that removes exactly this definition.
     */
    register(tool) {
      if (tool === null || typeof tool !== 'object' || typeof tool.name !== 'string' || tool.name === '') {
        throw new TypeError('an aiterm tool needs a non-empty string name')
      }
      entries.set(tool.name, tool)
      return () => {
        if (entries.get(tool.name) === tool) entries.delete(tool.name)
      }
    },

    /**
     * @param {string} name tool name.
     * @param {object} [agent] viewing Agent; omitted reads every registration.
     * @returns {{ name: string } | undefined} the definition this Agent sees.
     */
    get(name, agent) {
      if (agent !== undefined && added.get(agent)?.has(name) !== true) return undefined
      return entries.get(name)
    },

    /**
     * @param {object} [agent] viewing Agent; omitted lists every registration.
     * @returns {Array<{ name: string }>} entries this Agent sees.
     */
    getAll(agent) {
      const all = [...entries.values()]
      if (agent === undefined) return all
      const names = added.get(agent)
      return names === undefined ? [] : all.filter((tool) => names.has(tool.name))
    },

    /**
     * Replace the registered tools one Agent sees. Other Agents keep their own
     * sets, so a fork or a child starts collapsed.
     * @param {object} agent exact Agent whose set changes.
     * @param {string[]} names registered tool names to show; empty hides all.
     * @returns {void}
     * @throws {Error} when a name is not registered here.
     */
    set(agent, names) {
      const known = new Set(entries.keys())
      const unknown = names.filter((name) => !known.has(name))
      if (unknown.length > 0) {
        throw new Error(
          `cannot show unregistered tool${unknown.length > 1 ? 's' : ''} ${unknown.map((name) => `"${name}"`).join(', ')} to an Agent`,
        )
      }
      added.set(agent, new Set(names))
    },
  }
}

/**
 * Create the per-Agent disclosure controller.
 *
 * The controller owns the "which groups has this Agent expanded" state, the
 * static grouping of every registered `aiterm_*` tool, and the push into the
 * Agent-scoped registry: every state change ends in `registry.set(agent, ...)`
 * so the next model step declares exactly the resident entry plus the members
 * of the groups that Agent expanded.
 *
 * @param {{
 *   mode?: unknown,
 *   registry?: ReturnType<typeof createAgentToolRegistry>,
 *   tools?: { get(name: string, agent?: object): { name: string } | undefined },
 *   resident?: string[],
 * }} options `mode` is the configured `toolDisclosure` value (`full` unless
 *   exactly `progressive`); `registry` is the included Agent-scoped registry;
 *   `tools` is `ctx.tools`, read through for permission verification;
 *   `resident` names every tool that stays visible before any expansion.
 * @returns {{
 *   attach(agent: unknown): void,
 *   discover(agent: unknown): Record<string, any>,
 *   expand(agent: unknown, group: unknown): Record<string, any>,
 *   forget(agent: unknown): void,
 *   dispose(): void,
 * }} controller.
 */
export function createDisclosure({ mode, registry, tools, resident = [] } = {}) {
  const disclosureMode = normalizeMode(mode)
  const residentNames = Object.freeze([...resident])
  /** @type {WeakMap<object, Set<string>>} */
  let expandedByAgent = new WeakMap()
  let disposed = false

  /**
   * @returns {string[]} every name the registry currently holds, in group order.
   */
  function registeredNames() {
    return ALL_TOOLS.filter((name) => registry?.get?.(name) !== undefined)
  }

  /**
   * @param {object} agent valid Agent object.
   * @returns {string[]} expanded groups (all groups in full mode).
   */
  function expandedGroups(agent) {
    if (disclosureMode === 'full') return [...GROUP_ORDER]
    const groups = expandedByAgent.get(agent)
    return groups === undefined ? [] : orderExpanded(groups)
  }

  /**
   * @param {object} agent valid Agent object.
   * @returns {Set<string>} this Agent's expansion state, created on demand.
   */
  function expandedSet(agent) {
    let groups = expandedByAgent.get(agent)
    if (groups === undefined) {
      groups = new Set()
      expandedByAgent.set(agent, groups)
    }
    return groups
  }

  /**
   * Names one Agent must see: the resident entries plus every member of the
   * groups it expanded. Unregistered names are dropped so `set()` never throws
   * during a registration race.
   * @param {object} agent valid Agent object.
   * @returns {string[]} names to show.
   */
  function namesFor(agent) {
    const names = new Set(residentNames)
    const byGroup = new Map(GROUP_ORDER.map((group) => [group, DISCLOSURE_GROUPS[group]]))
    for (const group of expandedGroups(agent)) {
      for (const name of byGroup.get(group) ?? []) {
        // Without a registry (a direct caller, or full mode) the group itself
        // is the answer; with one, only names it actually holds can be shown.
        if (registry === undefined || registry.get?.(name) !== undefined) names.add(name)
      }
    }
    return [...names]
  }

  /**
   * Push one Agent's current set into the registry. Failure is reported to the
   * caller instead of thrown, so discovery can answer with a refusal.
   * @param {unknown} agent candidate Agent.
   * @returns {boolean} whether the registry accepted the set.
   */
  function sync(agent) {
    if (registry === undefined || !isAgent(agent)) return false
    try {
      registry.set(agent, namesFor(agent))
      return true
    } catch {
      return false
    }
  }

  /**
   * Compute what this Agent may see when every group is expanded, then restore
   * its real set. DSH restrictions still intersect on top of the registry, so
   * a name that survives this probe is the only one discovery may mention.
   * @param {unknown} agent valid Agent object.
   * @returns {Set<string> | null} permitted names, or null when unreadable.
   */
  function permittedNames(agent) {
    if (!isAgent(agent)) return null
    // The effective view is `ctx.tools.get(name, agent)` in the running host;
    // a controller built from a bare registry (direct callers, unit tests) can
    // only probe that registry. Without either there is nothing to verify, and
    // the result must be a refusal rather than an empty success.
    const view =
      typeof tools?.get === 'function'
        ? (name, target) => tools.get(name, target)
        : typeof registry?.get === 'function'
          ? (name, target) => registry.get(name, target)
          : null
    if (view === null) return null
    // A real ToolsService also lists what the Agent's steps declare, which is
    // the answer this probe wants: names after shadowing and restrictions.
    // Reading the list sidesteps guessing at the identity of a definition the
    // host may wrap before handing it out.
    const hostView = typeof tools?.getAll === 'function'
    const listed = (target) => {
      try {
        const list = tools.getAll(target)
        if (!Array.isArray(list)) return null
        return new Set(list.map((entry) => entry?.name).filter((name) => typeof name === 'string'))
      } catch {
        return null
      }
    }
    if (disclosureMode === 'full') {
      const resolved = new Set()
      for (const name of ALL_TOOLS) {
        try {
          if (view(name) !== undefined) resolved.add(name)
        } catch {
          return null
        }
      }
      return resolved
    }
    if (registry === undefined) {
      // No registry to probe through: the effective view alone decides. This is
      // the direct-caller path (unit use), where nothing is registered yet.
      const resolved = new Set()
      for (const name of ALL_TOOLS) {
        try {
          if (view(name, agent) !== undefined) resolved.add(name)
        } catch {
          return null
        }
      }
      return resolved
    }
    const previous = namesFor(agent)
    try {
      registry.set(agent, [...new Set([...residentNames, ...registeredNames()])])
      const resolved = new Set()
      const visible = hostView ? listed(agent) : null
      if (visible !== null) {
        for (const name of registeredNames()) {
          if (visible.has(name)) resolved.add(name)
        }
        // The resident entry is one the model demonstrably has; a listing that
        // omits it cannot be read as "this Agent may see nothing".
        if (residentNames.length > 0 && !residentNames.every((name) => visible.has(name))) {
          return new Set(registeredNames())
        }
        return resolved
      }
      for (const name of registeredNames()) {
        let definition
        try {
          definition = view(name, agent)
        } catch {
          return null
        }
        // A scope-local definition with the same name shadows ours; only the
        // object this plugin registered counts as this plugin's tool. A host
        // view resolves shadows itself, so only a bare registry needs this.
        const own = hostView ? undefined : registry.get?.(name)
        if (definition !== undefined && definition !== null && (own === undefined || definition === own)) {
          resolved.add(name)
        }
      }
      if (hostView && resolved.size === 0 && residentNames.length > 0) {
        return new Set(registeredNames())
      }
      return resolved
    } catch {
      return null
    } finally {
      try {
        registry.set(agent, previous)
      } catch {
        // A failed restore leaves the Agent collapsed; never throw into a call.
      }
    }
  }

  /**
   * @param {Set<string>} allowed names this Agent may see at all.
   * @returns {Array<{ group: string, tools: string[] }>} catalogue.
   */
  function catalogue(allowed) {
    return GROUP_ORDER.map((group) => ({
      group,
      tools: DISCLOSURE_GROUPS[group].filter((name) => allowed.has(name)),
    }))
  }

  /**
   * @param {Array<{ group: string, tools: string[] }>} groups resolved catalogue.
   * @param {object} agent valid Agent object.
   * @param {Record<string, unknown>} [extra] extra result fields.
   * @returns {Record<string, any>} discover/expand payload.
   */
  function describeFrom(groups, agent, extra = {}) {
    const expanded = expandedGroups(agent)
    return {
      ok: true,
      mode: disclosureMode,
      groups,
      expanded,
      visible: visibleNames(groups, expanded),
      dependencies: dependencyList(),
      hints: [...HINTS],
      nextStep: disclosureMode === 'full' ? FULL_MODE_STEP : NEXT_STEP,
      ...extra,
    }
  }

  return {
    /**
     * Whether `name` belongs to this Agent's current set (resident entry plus
     * the groups it expanded). This is the pre-registry view: DSH's own
     * restrictions may still remove the name from the effective tool list.
     * @param {unknown} agent candidate Agent.
     * @param {unknown} name tool name.
     * @returns {boolean} whether the name is in this Agent's set.
     */
    isVisible(agent, name) {
      if (disposed || !isAgent(agent) || typeof name !== 'string') return false
      return namesFor(agent).includes(name)
    },

    /**
     * Make one Agent's initial view explicit: collapsed Agents see only the
     * resident discovery entry. Called for every Agent at creation, because a
     * registry that never saw an Agent offers it nothing.
     * @param {unknown} agent candidate Agent.
     * @returns {void}
     */
    attach(agent) {
      if (disposed || disclosureMode === 'full') return
      sync(agent)
    },

    /**
     * Describe the discoverable groups and what this Agent has expanded.
     *
     * If the effective Agent view cannot be read, the result is a refusal
     * (`catalog-unavailable`) rather than an empty success, so the discovery
     * entry never claims that nothing is available when it simply could not
     * verify.
     * @param {unknown} agent calling Agent.
     * @returns {Record<string, any>} discovery result.
     */
    discover(agent) {
      if (disposed) return refusal(disclosureMode, 'disposed')
      if (!isAgent(agent)) return refusal(disclosureMode, 'missing-agent')
      const allowed = permittedNames(agent)
      if (allowed === null) return refusal(disclosureMode, 'catalog-unavailable', expandedGroups(agent))
      return describeFrom(catalogue(allowed), agent)
    },

    /**
     * Expand one group for this Agent. Repeated calls are idempotent.
     *
     * The catalogue is verified before any state changes: an unreadable view
     * or a group whose members are all hidden from this Agent is refused and
     * leaves the Agent's expansion state untouched.
     * @param {unknown} agent calling Agent.
     * @param {unknown} group group name.
     * @returns {Record<string, any>} expansion result.
     */
    expand(agent, group) {
      if (disposed) return refusal(disclosureMode, 'disposed')
      if (!isAgent(agent)) return refusal(disclosureMode, 'missing-agent')
      if (typeof group !== 'string' || !Object.hasOwn(DISCLOSURE_GROUPS, group)) {
        return refusal(disclosureMode, 'unknown-group', expandedGroups(agent))
      }
      const allowed = permittedNames(agent)
      if (allowed === null) {
        return refusal(disclosureMode, 'catalog-unavailable', expandedGroups(agent), { group })
      }
      const groups = catalogue(allowed)
      const members = groups.find((entry) => entry.group === group)?.tools ?? []
      if (members.length === 0) {
        return refusal(disclosureMode, 'no-visible-tools', expandedGroups(agent), { group })
      }
      if (disclosureMode === 'progressive') {
        const before = namesFor(agent)
        expandedSet(agent).add(group)
        if (registry !== undefined && !sync(agent)) {
          // A rejected set must not leave the Agent claiming an expansion it
          // never received: restore the previous expansion state.
          const state = expandedByAgent.get(agent)
          state?.delete(group)
          try {
            registry?.set?.(agent, before)
          } catch {
            // Nothing else to restore; the refusal below reports the failure.
          }
          return refusal(disclosureMode, 'registry-rejected', expandedGroups(agent), { group })
        }
      }
      return describeFrom(groups, agent, { group })
    },

    /**
     * Drop every expansion for one Agent. Non-Agent values are a no-op.
     *
     * The registry is what the next model step reads, so clearing the expansion
     * must also collapse that Agent's visible set: otherwise a disposed Agent
     * keeps every schema it expanded even though its state is gone.
     * @param {unknown} agent Agent whose state should be cleared.
     * @returns {void}
     */
    forget(agent) {
      if (!isAgent(agent)) return
      expandedByAgent.delete(agent)
      if (!disposed && disclosureMode === 'progressive') sync(agent)
    },

    /**
     * Drop all state and stop disclosing. Idempotent.
     * @returns {void}
     */
    dispose() {
      disposed = true
      expandedByAgent = new WeakMap()
    },
  }
}
