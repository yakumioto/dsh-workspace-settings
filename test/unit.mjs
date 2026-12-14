import {
  apply,
  applyWorkspaceDefaultModel,
  applyWorkspaceDefaultModelSync,
} from '../lib/index.js'

function makeAgent({ cwd = '/work/a', origin, recorded, header, onSelect }) {
  const session = {
    header: { cwd, origin },
    requestHeader: () => header,
  }
  return { session, model: { select: (s) => onSelect(s) } }
}

function makeConfig(entries) {
  return { workspaces: { get: () => entries } }
}

function makeCtx({ workspace, workspaces, throwOnResolve = false, throwOnList = false, recorded }) {
  return {
    workspaceRegistry: {
      resolveByPath: async () => {
        if (throwOnResolve) throw new Error('ENOENT')
        return workspace
      },
      list: () => {
        if (throwOnList) throw new Error('registry down')
        return workspaces ?? (workspace === undefined ? [] : [workspace])
      },
    },
    sessionProjections: {
      snapshot: () => ({ values: recorded === undefined ? {} : { modelSelection: recorded } }),
    },
  }
}

/** What the plugin knows about its own writes; empty for a direct call. */
function fresh() {
  return { sessions: new Map(), defaults: new Map() }
}

const cases = []
async function check(name, fn, expected) {
  const calls = []
  let error
  try {
    await fn(calls)
  } catch (e) {
    error = e
  }
  const got = calls.length === 0 ? 'none' : JSON.stringify(calls)
  const pass = got === expected && !error
  cases.push({ name, pass, got, expected, error: error?.message })
}

const entry = { path: '/work/a', defaultModel: { provider: 'deepseek', model: 'deepseek-flash', reasoningEffort: 'high' } }
const bare = { path: '/work/a', defaultModel: { provider: 'deepseek', model: 'deepseek-flash' } }
const noModel = { path: '/work/a' }
/** A record saved before records named a directory; the registry still resolves it. */
const legacy = { workspaceId: 'w1', defaultModel: { provider: 'deepseek', model: 'deepseek-flash', reasoningEffort: 'high' } }
const applied = JSON.stringify([{ provider: 'deepseek', model: 'deepseek-flash', reasoningEffort: 'high' }])

// --- async path (agent/created) ---
await check('async: subagent skipped',
  (calls) => applyWorkspaceDefaultModel(makeCtx({ workspace: { id: 'w1' } }), makeConfig([entry]), makeAgent({ origin: 'subagent', onSelect: s => calls.push(s) }), fresh()),
  'none')

await check('async: missing cwd skipped',
  (calls) => applyWorkspaceDefaultModel(makeCtx({ workspace: { id: 'w1' } }), makeConfig([entry]), makeAgent({ cwd: '', onSelect: s => calls.push(s) }), fresh()),
  'none')

await check('async: resume with a request header skipped',
  (calls) => applyWorkspaceDefaultModel(makeCtx({ workspace: { id: 'w1' } }), makeConfig([entry]), makeAgent({ header: { config: { provider: 'x', model: 'y' } }, onSelect: s => calls.push(s) }), fresh()),
  'none')

await check('async: blank resume applies',
  (calls) => applyWorkspaceDefaultModel(makeCtx({ workspace: { id: 'w1' } }), makeConfig([entry]), makeAgent({ header: undefined, onSelect: s => calls.push(s) }), fresh()),
  applied)

await check('async: a registry failure does not block a directory record',
  (calls) => applyWorkspaceDefaultModel(makeCtx({ workspace: { id: 'w1' }, throwOnResolve: true }), makeConfig([entry]), makeAgent({ onSelect: s => calls.push(s) }), fresh()),
  applied)

await check('async: legacy record without a Workspace skipped',
  (calls) => applyWorkspaceDefaultModel(makeCtx({ workspace: undefined, workspaces: [] }), makeConfig([legacy]), makeAgent({ onSelect: s => calls.push(s) }), fresh()),
  'none')

await check('async: another directory untouched',
  (calls) => applyWorkspaceDefaultModel(makeCtx({ workspace: { id: 'other' } }), makeConfig([entry]), makeAgent({ cwd: '/work/b', onSelect: s => calls.push(s) }), fresh()),
  'none')

await check('async: entry applies with effort',
  (calls) => applyWorkspaceDefaultModel(makeCtx({ workspace: { id: 'w1' } }), makeConfig([entry]), makeAgent({ onSelect: s => calls.push(s) }), fresh()),
  applied)

await check('async: entry applies without effort',
  (calls) => applyWorkspaceDefaultModel(makeCtx({ workspace: { id: 'w1' } }), makeConfig([bare]), makeAgent({ onSelect: s => calls.push(s) }), fresh()),
  JSON.stringify([{ provider: 'deepseek', model: 'deepseek-flash' }]))

await check('async: record without a default model skipped',
  (calls) => applyWorkspaceDefaultModel(makeCtx({ workspace: { id: 'w1' } }), makeConfig([noModel]), makeAgent({ onSelect: s => calls.push(s) }), fresh()),
  'none')

await check('async: recorded lastUsed wins',
  (calls) => applyWorkspaceDefaultModel(makeCtx({ workspace: { id: 'w1' }, recorded: { lastUsed: { provider: 'x', model: 'y' }, next: null } }), makeConfig([entry]), makeAgent({ onSelect: s => calls.push(s) }), fresh()),
  'none')

await check('async: pending next wins',
  (calls) => applyWorkspaceDefaultModel(makeCtx({ workspace: { id: 'w1' }, recorded: { lastUsed: null, next: { provider: 'x', model: 'y' } } }), makeConfig([entry]), makeAgent({ onSelect: s => calls.push(s) }), fresh()),
  'none')

await check('async: empty projection applies',
  (calls) => applyWorkspaceDefaultModel(makeCtx({ workspace: { id: 'w1' }, recorded: { lastUsed: null, next: null } }), makeConfig([entry]), makeAgent({ onSelect: s => calls.push(s) }), fresh()),
  applied)

// --- sync path (agent/inbox/claimed) ---
await check('sync: blank live agent applies',
  (calls) => applyWorkspaceDefaultModelSync(makeCtx({ workspaces: [{ id: 'w1', path: '/work/a' }] }), makeConfig([entry]), makeAgent({ onSelect: s => calls.push(s) }), fresh()),
  applied)

await check('sync: a blank session outside every record stays untouched',
  (calls) => applyWorkspaceDefaultModelSync(makeCtx({ workspaces: [{ id: 'w1', path: '/work/b' }] }), makeConfig([entry]), makeAgent({ cwd: '/work/b/deep', onSelect: s => calls.push(s) }), fresh()),
  'none')

await check('sync: session with a request header skipped',
  (calls) => applyWorkspaceDefaultModelSync(makeCtx({ workspaces: [{ id: 'w1', path: '/work/a' }] }), makeConfig([entry]), makeAgent({ header: { config: {} }, onSelect: s => calls.push(s) }), fresh()),
  'none')

await check('sync: recorded selection skipped',
  (calls) => applyWorkspaceDefaultModelSync(makeCtx({ workspaces: [{ id: 'w1', path: '/work/a' }], recorded: { lastUsed: { provider: 'x', model: 'y' }, next: null } }), makeConfig([entry]), makeAgent({ onSelect: s => calls.push(s) }), fresh()),
  'none')

await check('sync: subagent skipped',
  (calls) => applyWorkspaceDefaultModelSync(makeCtx({ workspaces: [{ id: 'w1', path: '/work/a' }] }), makeConfig([entry]), makeAgent({ origin: 'subagent', onSelect: s => calls.push(s) }), fresh()),
  'none')

// --- live records (a blank session that already exists when a record changes) ---
// The Web reuses a blank Session that is still live instead of creating one, so
// no creation event fires. The record change itself has to reach that session.

function makeLiveAgent(id, { cwd = '/work/a', origin, header } = {}) {
  const state = { lastUsed: null, pending: null, writes: 0 }
  return {
    id,
    state,
    session: { id: `session-${id}`, header: { cwd, origin }, requestHeader: () => header },
    model: {
      select: (s) => {
        // The real AgentModel.select ignores a selection it already recorded.
        const recorded = state.pending
        const same = recorded !== null && recorded.provider === s.provider && recorded.model === s.model && (recorded.reasoningEffort ?? '') === (s.reasoningEffort ?? '')
        if (same) return
        state.pending = s
        state.writes += 1
      },
    },
  }
}

function makeLiveHost(agents, workspaces = [{ id: 'w1', path: '/work/a' }], deployment = { provider: 'deepseek', model: 'deployment-default', reasoningEffort: 'high' }) {
  const listeners = new Map()
  const ctx = {
    workspaceRegistry: {
      resolveByPath: async (path) => workspaces.find(w => w.path === path),
      list: () => workspaces,
    },
    sessionProjections: {
      snapshot: (session) => {
        const agent = agents.find(a => a.session === session)
        if (agent?.state.throws === true) throw new Error('projection failed')
        const seen = agent?.state ?? { lastUsed: null, pending: null }
        return { values: { modelSelection: { lastUsed: seen.lastUsed, next: seen.pending ?? seen.lastUsed } } }
      },
    },
    agents: { list: () => agents },
    get: (name) => name === 'agentDefaultModel' ? { currentSelection: () => deployment } : undefined,
    logger: { warn: () => {} },
    on: (event, listener) => listeners.set(event, listener),
  }
  return { ctx, listeners, fire: async (event, payload) => { await listeners.get(event)?.(payload) } }
}

const newEntry = { path: '/work/a', defaultModel: { provider: 'deepseek', model: 'deepseek-v4-pro', reasoningEffort: 'high' } }
const newApplied = JSON.stringify([{ provider: 'deepseek', model: 'deepseek-v4-pro', reasoningEffort: 'high' }])
const pick = { provider: 'deepseek', model: 'deepseek-flash', reasoningEffort: 'low' }
/** No selection recorded: the observed value of an Agent left alone. */
const nothing = '[null]'

await check('live: records change reaches an existing blank session',
  async (calls) => {
    const agent = makeLiveAgent('s1')
    const host = makeLiveHost([agent])
    const config = makeConfig([entry])
    apply(host.ctx, config)
    await host.fire('agent/created', { agent, source: 'startup' })
    config.workspaces.get = () => [newEntry]
    await host.fire('loader/volatile-update', [['workspaces']])
    calls.push(agent.state.pending)
  },
  newApplied)

await check('live: the first message after a change uses the new default',
  async (calls) => {
    const agent = makeLiveAgent('s1')
    const host = makeLiveHost([agent])
    const config = makeConfig([entry])
    apply(host.ctx, config)
    await host.fire('agent/created', { agent, source: 'startup' })
    config.workspaces.get = () => [newEntry]
    await host.fire('loader/volatile-update', [['workspaces']])
    await host.fire('agent/inbox/claimed', { agent })
    calls.push(agent.state.pending)
  },
  newApplied)

await check('live: a pick the person made survives the change',
  async (calls) => {
    const agent = makeLiveAgent('s1')
    const host = makeLiveHost([agent])
    const config = makeConfig([entry])
    apply(host.ctx, config)
    await host.fire('agent/created', { agent, source: 'startup' })
    agent.model.select(pick)
    config.workspaces.get = () => [newEntry]
    await host.fire('loader/volatile-update', [['workspaces']])
    calls.push(agent.state.pending)
  },
  JSON.stringify([pick]))

await check('live: a default recorded before this process is still refreshed',
  async (calls) => {
    const agent = makeLiveAgent('s1')
    agent.state.pending = { provider: 'deepseek', model: 'deepseek-flash', reasoningEffort: 'high' }
    const host = makeLiveHost([agent])
    const config = makeConfig([entry])
    apply(host.ctx, config)
    config.workspaces.get = () => [newEntry]
    await host.fire('loader/volatile-update', [['workspaces']])
    calls.push(agent.state.pending)
  },
  newApplied)

await check('live: started session untouched by a change',
  async (calls) => {
    const agent = makeLiveAgent('s0', { header: { config: { provider: 'deepseek', model: 'm0' } } })
    agent.state.lastUsed = { provider: 'deepseek', model: 'm0' }
    const host = makeLiveHost([agent])
    const config = makeConfig([entry])
    apply(host.ctx, config)
    config.workspaces.get = () => [newEntry]
    await host.fire('loader/volatile-update', [['workspaces']])
    calls.push(agent.state.pending)
  },
  nothing)

await check('live: subagent untouched by a change',
  async (calls) => {
    const agent = makeLiveAgent('s2', { origin: 'subagent' })
    const host = makeLiveHost([agent])
    const config = makeConfig([entry])
    apply(host.ctx, config)
    config.workspaces.get = () => [newEntry]
    await host.fire('loader/volatile-update', [['workspaces']])
    calls.push(agent.state.pending)
  },
  nothing)

await check('live: a workspace without a record stays untouched',
  async (calls) => {
    const agent = makeLiveAgent('s1')
    const host = makeLiveHost([agent])
    apply(host.ctx, makeConfig([]))
    await host.fire('loader/volatile-update', [['workspaces']])
    calls.push(agent.state.pending)
  },
  nothing)

const third = { path: '/work/a', defaultModel: { provider: 'deepseek', model: 'deepseek-flash' } }
const thirdApplied = JSON.stringify([{ provider: 'deepseek', model: 'deepseek-flash' }])
const deploymentApplied = JSON.stringify([{ provider: 'deepseek', model: 'deployment-default', reasoningEffort: 'high' }])
const oldDefault = { provider: 'deepseek', model: 'deepseek-flash', reasoningEffort: 'high' }

await check('live: two changes in a row keep the latest default',
  async (calls) => {
    const agent = makeLiveAgent('s1')
    const host = makeLiveHost([agent])
    const config = makeConfig([entry])
    apply(host.ctx, config)
    await host.fire('agent/created', { agent, source: 'startup' })
    config.workspaces.get = () => [newEntry]
    await host.fire('loader/volatile-update', [['workspaces']])
    config.workspaces.get = () => [third]
    await host.fire('loader/volatile-update', [['workspaces']])
    calls.push(agent.state.pending)
  },
  thirdApplied)

await check('live: a change reaches the first message without a refresh event',
  async (calls) => {
    // The settings save and the first message may race; the claim path alone
    // still has to pick the new default up.
    const agent = makeLiveAgent('s1')
    const host = makeLiveHost([agent])
    const config = makeConfig([entry])
    apply(host.ctx, config)
    await host.fire('agent/created', { agent, source: 'startup' })
    config.workspaces.get = () => [newEntry]
    await host.fire('agent/inbox/claimed', { agent })
    calls.push(agent.state.pending)
  },
  newApplied)

await check('live: a pick naming an earlier default survives two changes',
  async (calls) => {
    const agent = makeLiveAgent('s1')
    const host = makeLiveHost([agent])
    const config = makeConfig([entry])
    apply(host.ctx, config)
    await host.fire('agent/created', { agent, source: 'startup' })
    config.workspaces.get = () => [newEntry]
    await host.fire('loader/volatile-update', [['workspaces']])
    // The person picks the model this plugin stopped publishing a moment ago.
    agent.model.select(oldDefault)
    config.workspaces.get = () => [third]
    await host.fire('loader/volatile-update', [['workspaces']])
    calls.push(agent.state.pending)
  },
  JSON.stringify([oldDefault]))

await check('live: deleting the record returns the session to the deployment default',
  async (calls) => {
    const agent = makeLiveAgent('s1')
    const host = makeLiveHost([agent])
    const config = makeConfig([entry])
    apply(host.ctx, config)
    await host.fire('agent/created', { agent, source: 'startup' })
    // The dialog drops the record when the person asks for the global default.
    config.workspaces.get = () => []
    await host.fire('loader/volatile-update', [['workspaces']])
    calls.push(agent.state.pending)
  },
  deploymentApplied)

await check('live: deleting the record releases the first message too',
  async (calls) => {
    const agent = makeLiveAgent('s1')
    const host = makeLiveHost([agent])
    const config = makeConfig([entry])
    apply(host.ctx, config)
    await host.fire('agent/created', { agent, source: 'startup' })
    config.workspaces.get = () => []
    await host.fire('agent/inbox/claimed', { agent })
    calls.push(agent.state.pending)
  },
  deploymentApplied)

await check('live: a deleted record leaves a person\'s pick alone',
  async (calls) => {
    const agent = makeLiveAgent('s1')
    const host = makeLiveHost([agent])
    const config = makeConfig([entry])
    apply(host.ctx, config)
    await host.fire('agent/created', { agent, source: 'startup' })
    agent.model.select(pick)
    config.workspaces.get = () => []
    await host.fire('loader/volatile-update', [['workspaces']])
    calls.push(agent.state.pending)
  },
  JSON.stringify([pick]))

await check('live: two blank sessions are refreshed independently',
  async (calls) => {
    const blank = makeLiveAgent('s1')
    const chosen = makeLiveAgent('s2')
    const host = makeLiveHost([blank, chosen])
    const config = makeConfig([entry])
    apply(host.ctx, config)
    await host.fire('agent/created', { agent: blank, source: 'startup' })
    await host.fire('agent/created', { agent: chosen, source: 'startup' })
    chosen.model.select(pick)
    config.workspaces.get = () => [newEntry]
    await host.fire('loader/volatile-update', [['workspaces']])
    calls.push(blank.state.pending, chosen.state.pending)
  },
  JSON.stringify([JSON.parse(newApplied)[0], pick]))

await check('live: another workspace keeps its own default',
  async (calls) => {
    const other = { workspaceId: 'w2', defaultModel: { provider: 'deepseek', model: 'deepseek-flash' } }
    const agent = makeLiveAgent('s1', { cwd: '/work/b' })
    const host = makeLiveHost([agent], [{ id: 'w1', path: '/work/a' }, { id: 'w2', path: '/work/b' }])
    const config = makeConfig([entry, other])
    apply(host.ctx, config)
    await host.fire('agent/created', { agent, source: 'startup' })
    config.workspaces.get = () => [newEntry, other]
    await host.fire('loader/volatile-update', [['workspaces']])
    calls.push(agent.state.pending)
  },
  JSON.stringify([{ provider: 'deepseek', model: 'deepseek-flash' }]))

await check('live: a session that predates the plugin follows two later changes',
  async (calls) => {
    const agent = makeLiveAgent('s1')
    // Written by the process that ran before this one, which is all the
    // startup defaults can recognise.
    agent.state.pending = oldDefault
    const host = makeLiveHost([agent])
    const config = makeConfig([entry])
    apply(host.ctx, config)
    config.workspaces.get = () => [newEntry]
    await host.fire('loader/volatile-update', [['workspaces']])
    config.workspaces.get = () => [third]
    await host.fire('loader/volatile-update', [['workspaces']])
    calls.push(agent.state.pending)
  },
  thirdApplied)

await check('live: one unreadable session does not keep the others stale',
  async (calls) => {
    const broken = makeLiveAgent('s1')
    broken.state.throws = true
    const blank = makeLiveAgent('s2')
    const host = makeLiveHost([broken, blank])
    const config = makeConfig([entry])
    apply(host.ctx, config)
    config.workspaces.get = () => [newEntry]
    await host.fire('loader/volatile-update', [['workspaces']])
    calls.push(blank.state.pending)
  },
  newApplied)

await check('live: starting the plugin gives a live blank session its default',
  async (calls) => {
    const agent = makeLiveAgent('s1')
    const host = makeLiveHost([agent])
    // No creation event: the plugin starts while the session is already live.
    apply(host.ctx, makeConfig([entry]))
    calls.push(agent.state.pending)
  },
  applied)

await check('live: starting the plugin leaves a person\'s pick alone',
  async (calls) => {
    const agent = makeLiveAgent('s1')
    agent.state.pending = pick
    const host = makeLiveHost([agent])
    apply(host.ctx, makeConfig([entry]))
    calls.push(agent.state.pending)
  },
  JSON.stringify([pick]))

await check('live: provenance follows the session, not the agent that carried it',
  async (calls) => {
    const first = makeLiveAgent('s1')
    const agents = [first]
    const host = makeLiveHost(agents)
    const config = makeConfig([entry])
    apply(host.ctx, config)
    await host.fire('agent/created', { agent: first, source: 'startup' })
    config.workspaces.get = () => [newEntry]
    await host.fire('loader/volatile-update', [['workspaces']])
    // A reload rebuilds the Agent for the same Session, keeping its selection.
    const rebuilt = makeLiveAgent('s1')
    rebuilt.state.pending = first.state.pending
    agents.length = 0
    agents.push(rebuilt)
    config.workspaces.get = () => [third]
    await host.fire('loader/volatile-update', [['workspaces']])
    calls.push(rebuilt.state.pending)
  },
  thirdApplied)

await check('live: a refresh that records the same selection writes it once',
  async (calls) => {
    const agent = makeLiveAgent('s1')
    const host = makeLiveHost([agent])
    const config = makeConfig([entry])
    apply(host.ctx, config)
    await host.fire('agent/created', { agent, source: 'startup' })
    await host.fire('loader/volatile-update', [['workspaces']])
    calls.push(agent.state.writes)
  },
  JSON.stringify([1]))

// --- workspace tree (a record is the default for the Workspaces below it) ---
// The sidebar nests Workspaces by directory, so a record set on a parent is the
// default for every Workspace under it. Only a record of the Workspace's own
// overrides it, and the nearest record above wins over a farther one.

const tree = [
  { id: 'root', path: '/work/a' },
  { id: 'parent', path: '/work/a/sub' },
  { id: 'child', path: '/work/a/sub/deep' },
]
const rootEntry = { path: '/work/a', defaultModel: { provider: 'deepseek', model: 'root-model', reasoningEffort: 'high' } }
const parentEntry = { path: '/work/a/sub', defaultModel: { provider: 'deepseek', model: 'parent-model' } }
const childEntry = { path: '/work/a/sub/deep', defaultModel: { provider: 'deepseek', model: 'child-model', reasoningEffort: 'low' } }
const rootApplied = JSON.stringify([{ provider: 'deepseek', model: 'root-model', reasoningEffort: 'high' }])
const parentApplied = JSON.stringify([{ provider: 'deepseek', model: 'parent-model' }])
const childApplied = JSON.stringify([{ provider: 'deepseek', model: 'child-model', reasoningEffort: 'low' }])

await check('tree: a workspace without a record takes its parent\'s default',
  (calls) => applyWorkspaceDefaultModelSync(makeCtx({ workspaces: tree }), makeConfig([parentEntry]), makeAgent({ cwd: '/work/a/sub/deep', onSelect: s => calls.push(s) }), fresh()),
  parentApplied)

await check('tree: the async path follows the tree too',
  (calls) => applyWorkspaceDefaultModel(makeCtx({ workspace: tree[2], workspaces: tree }), makeConfig([parentEntry]), makeAgent({ cwd: '/work/a/sub/deep', onSelect: s => calls.push(s) }), fresh()),
  parentApplied)

await check('tree: the nearest record above wins',
  (calls) => applyWorkspaceDefaultModelSync(makeCtx({ workspaces: tree }), makeConfig([rootEntry, parentEntry]), makeAgent({ cwd: '/work/a/sub/deep', onSelect: s => calls.push(s) }), fresh()),
  parentApplied)

await check('tree: a record of its own overrides the nearest parent',
  (calls) => applyWorkspaceDefaultModelSync(makeCtx({ workspaces: tree }), makeConfig([rootEntry, parentEntry, childEntry]), makeAgent({ cwd: '/work/a/sub/deep', onSelect: s => calls.push(s) }), fresh()),
  childApplied)

await check('tree: a parent keeps its own record over its parent\'s',
  (calls) => applyWorkspaceDefaultModelSync(makeCtx({ workspaces: tree }), makeConfig([rootEntry, parentEntry]), makeAgent({ cwd: '/work/a/sub', onSelect: s => calls.push(s) }), fresh()),
  parentApplied)

await check('tree: a record below the session does not reach it',
  (calls) => applyWorkspaceDefaultModelSync(makeCtx({ workspaces: tree }), makeConfig([childEntry]), makeAgent({ cwd: '/work/a/sub', onSelect: s => calls.push(s) }), fresh()),
  'none')

await check('tree: a sibling directory is not an ancestor',
  (calls) => applyWorkspaceDefaultModelSync(makeCtx({ workspaces: [{ id: 'root', path: '/work/a' }, { id: 'sibling', path: '/work/ab' }] }), makeConfig([rootEntry]), makeAgent({ cwd: '/work/ab', onSelect: s => calls.push(s) }), fresh()),
  'none')

await check('tree: a trailing separator does not hide the parent',
  (calls) => applyWorkspaceDefaultModelSync(makeCtx({ workspaces: [{ id: 'parent', path: '/work/a/sub/' }, { id: 'child', path: '/work/a/sub/deep' }] }), makeConfig([parentEntry]), makeAgent({ cwd: '/work/a/sub/deep', onSelect: s => calls.push(s) }), fresh()),
  parentApplied)

await check('tree: windows separators are folded like the sidebar does',
  (calls) => applyWorkspaceDefaultModelSync(makeCtx({ workspaces: [{ id: 'root', path: 'C:\\work\\a' }, { id: 'child', path: 'C:\\work\\a\\sub' }] }), makeConfig([{ ...rootEntry, path: 'C:\\work\\a\\' }]), makeAgent({ cwd: 'C:\\work\\a\\sub', onSelect: s => calls.push(s) }), fresh()),
  rootApplied)

await check('tree: a record without a model does not block the ancestor',
  (calls) => applyWorkspaceDefaultModelSync(makeCtx({ workspaces: tree }), makeConfig([parentEntry, { path: '/work/a/sub/deep' }]), makeAgent({ cwd: '/work/a/sub/deep', onSelect: s => calls.push(s) }), fresh()),
  parentApplied)

await check('tree: a directory outside every workspace stays untouched',
  (calls) => applyWorkspaceDefaultModelSync(makeCtx({ workspaces: tree }), makeConfig([rootEntry]), makeAgent({ cwd: '/elsewhere/deep', onSelect: s => calls.push(s) }), fresh()),
  'none')

await check('live: a child session follows the parent record',
  async (calls) => {
    const agent = makeLiveAgent('s1', { cwd: '/work/a/sub/deep' })
    const host = makeLiveHost([agent], tree)
    apply(host.ctx, makeConfig([parentEntry]))
    calls.push(agent.state.pending)
  },
  parentApplied)

await check('live: deleting the parent record returns the child to the deployment default',
  async (calls) => {
    const agent = makeLiveAgent('s1', { cwd: '/work/a/sub/deep' })
    const host = makeLiveHost([agent], tree)
    const config = makeConfig([parentEntry])
    apply(host.ctx, config)
    config.workspaces.get = () => []
    await host.fire('loader/volatile-update', [['workspaces']])
    calls.push(agent.state.pending)
  },
  deploymentApplied)

await check('live: a parent default recorded before this process still reaches the child',
  async (calls) => {
    const agent = makeLiveAgent('s1', { cwd: '/work/a/sub/deep' })
    agent.state.pending = { provider: 'deepseek', model: 'parent-model' }
    const host = makeLiveHost([agent], tree)
    const config = makeConfig([parentEntry])
    apply(host.ctx, config)
    config.workspaces.get = () => [{ path: '/work/a/sub', defaultModel: { provider: 'deepseek', model: 'parent-model-2' } }]
    await host.fire('loader/volatile-update', [['workspaces']])
    calls.push(agent.state.pending)
  },
  JSON.stringify([{ provider: 'deepseek', model: 'parent-model-2' }]))

// --- any working directory (a record names a directory, not a Workspace) ---
// A Session may run in a directory that is not a Workspace at all
// (session.create({ cwd })), and in a subdirectory of one. A record set on a
// directory is the default for that directory and everything below it.

const plainApplied = parentApplied

await check('directory: a plain directory gets its record (async)',
  (calls) => applyWorkspaceDefaultModel(makeCtx({ workspaces: [] }), makeConfig([entry]), makeAgent({ onSelect: s => calls.push(s) }), fresh()),
  applied)

await check('directory: a plain directory gets its record (sync)',
  (calls) => applyWorkspaceDefaultModelSync(makeCtx({ workspaces: [] }), makeConfig([entry]), makeAgent({ onSelect: s => calls.push(s) }), fresh()),
  applied)

await check('directory: a subdirectory inherits the record above it',
  (calls) => applyWorkspaceDefaultModelSync(makeCtx({ workspaces: [] }), makeConfig([parentEntry]), makeAgent({ cwd: '/work/a/sub/deep/tool', onSelect: s => calls.push(s) }), fresh()),
  plainApplied)

await check('directory: the nearest record above wins without a Workspace',
  (calls) => applyWorkspaceDefaultModelSync(makeCtx({ workspaces: [] }), makeConfig([rootEntry, parentEntry]), makeAgent({ cwd: '/work/a/sub/deep', onSelect: s => calls.push(s) }), fresh()),
  plainApplied)

await check('directory: a legacy record is resolved through the registry',
  (calls) => applyWorkspaceDefaultModel(makeCtx({ workspaces: [{ id: 'w1', path: '/work/a' }] }), makeConfig([legacy]), makeAgent({ cwd: '/work/a/sub/deep', onSelect: s => calls.push(s) }), fresh()),
  applied)

await check('directory: a registry failure does not block a path record',
  (calls) => applyWorkspaceDefaultModelSync(makeCtx({ throwOnList: true }), makeConfig([entry]), makeAgent({ onSelect: s => calls.push(s) }), fresh()),
  applied)

await check('directory: a sibling directory is not covered',
  (calls) => applyWorkspaceDefaultModelSync(makeCtx({ workspaces: [] }), makeConfig([entry]), makeAgent({ cwd: '/work/ab', onSelect: s => calls.push(s) }), fresh()),
  'none')

const failed = cases.filter(c => !c.pass)
for (const c of cases) console.log(`${c.pass ? 'ok  ' : 'FAIL'} ${c.name}${c.pass ? '' : `  got=${c.got} expected=${c.expected}${c.error ? ` error=${c.error}` : ''}`}`)
console.log(failed.length === 0 ? `ALL PASS (${cases.length})` : `${failed.length} FAILED`)
process.exit(failed.length === 0 ? 0 : 1)
