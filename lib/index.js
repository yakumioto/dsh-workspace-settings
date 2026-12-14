// @ts-check
/**
 * Per-directory settings.
 *
 * A record names a working directory and holds the settings that belong to it.
 * Today it holds a single one: the default model its new sessions start from.
 * Records live in this plugin's Config (the `workspace-settings` settings
 * namespace), so the settings UI can read and write them like any other plugin
 * setting, and later settings can extend the same record without another
 * namespace.
 *
 * A record belongs to a directory, not to a Workspace: a Session may run in a
 * directory that the sidebar never registered as one (`session.create({ cwd })`,
 * a worktree, a subdirectory), and the setting has to reach it just the same.
 * A record saved before records named a directory keeps its WorkspaceId; the
 * registry resolves it to a directory while the plugin reads it.
 *
 * Three moments need the same treatment:
 *
 * - `agent/created` covers a freshly minted Session and a blank Session
 *   restored from storage (`source` "startup" or "resume").
 * - The Web reuses a blank Session that is still live, which returns the
 *   existing Agent without any creation event. `agent/inbox/claimed` runs
 *   inside the first step, synchronously before the step reads the model
 *   selection, so it can still record one in time. That listener must stay
 *   synchronous: the registry lookup is done against an in-memory snapshot.
 * - `loader/volatile-update` reports that the records themselves changed. A
 *   blank Session that is already live keeps the selection this plugin
 *   recorded earlier, so a changed default would otherwise never reach it —
 *   the person sees a stale model in the composer until they pick one. Every
 *   live blank Session is refreshed in place, which also covers a record that
 *   was removed: that Session goes back to the deployment default.
 *
 * A session that already ran a turn keeps its selection, a model the person
 * picked before sending wins over a directory default.
 *
 * Directories nest, so a record belongs to the subtree below it: a directory
 * without a record of its own takes the nearest record of a directory above it,
 * and only a tree with no record at all falls back to the deployment default.
 *
 * Telling "this plugin wrote it" from "the person picked it" needs care,
 * because both land as the same pending selection on the Session. Each write
 * is remembered per Agent, so only a Session this plugin itself wrote may be
 * overwritten later. A Session that was already live when this process started
 * carries a selection this plugin wrote in an earlier process; it is
 * recognised by matching the default in force at startup.
 *
 * @module @yakumioto/dsh-workspace-settings
 */

import z from '@deepseek-ai/schemastery'

export const name = 'workspace-settings'

/**
 * @typedef {object} ModelSelection
 * @property {string} provider Provider id of the model to record.
 * @property {string} model Model id to record.
 * @property {string} [reasoningEffort] Optional effort level.
 */

/**
 * @typedef {object} DirectorySettings
 * @property {string} [path] Directory the record belongs to.
 * @property {string} [workspaceId] Workspace an older record names instead.
 * @property {ModelSelection} [defaultModel] Model this directory's new sessions start from.
 */

/**
 * @typedef {object} Workspace
 * @property {string} id Stable WorkspaceId.
 * @property {string} path Canonical directory of the workspace.
 */

/**
 * @typedef {object} RecordedSelection
 * @property {ModelSelection | null} [lastUsed] Selection an earlier request used.
 * @property {ModelSelection | null} [next] Selection the session currently shows.
 */

/**
 * What this plugin knows about the selections it wrote. It answers one
 * question: was the selection a Session already carries written here, or did
 * the person choose it? Anything else still counts as a person's choice.
 * @typedef {object} Publishing
 * @property {Map<string, string>} sessions Key of the selection this plugin last wrote, per Session.
 * @property {Map<string, ReadonlySet<string>>} defaults Keys of the defaults in force when this process started, per directory.
 */

/**
 * @typedef {object} HostContext
 * @property {{ resolveByPath(path: string): Promise<Workspace | undefined>, list(): readonly Workspace[] }} workspaceRegistry
 * @property {{ snapshot(session: unknown, keys?: readonly string[]): { values: { modelSelection?: RecordedSelection } } }} sessionProjections
 * @property {{ list(): readonly AgentContext[] }} agents
 * @property {{ warn(message: string, ...args: unknown[]): void }} logger
 * @property {(event: string, listener: (...args: any[]) => unknown) => void} on
 * @property {(name: string) => any} [get]
 */

/**
 * @typedef {object} AgentContext
 * @property {{ id?: string, header: { cwd?: string, origin?: string }, requestHeader(): unknown }} session
 * @property {{ select(selection: ModelSelection): void }} model
 */

/**
 * @typedef {object} PluginConfig
 * @property {{ get(): readonly DirectorySettings[] }} workspaces
 */

/** Services read while resolving a directory and its recorded settings. */
export const inject = ['workspaceRegistry', 'sessionProjections', 'agents']

/** The default model of one directory record. */
export const defaultModelSchema = z.object({
  provider: z.string().required(),
  model: z.string().required(),
  reasoningEffort: z.string(),
})

/**
 * One directory record. `path` is the directory it belongs to; `workspaceId`
 * is what records saved before the plugin named directories carry, and the
 * registry resolves it to one while the record is read.
 */
export const workspaceSettingsSchema = z.object({
  path: z.string(),
  workspaceId: z.string(),
  defaultModel: defaultModelSchema.required(),
})

/**
 * Settings-shaped Config: the directory settings dialog edits this array
 * through the settings namespace.
 */
export const Config = z.object({
  workspaces: z.array(workspaceSettingsSchema).default([]).volatile(),
})

/**
 * Build a detached model selection from the model of one directory record.
 * @param {ModelSelection} model - Model of one directory record.
 * @returns {ModelSelection} the selection to record on the Agent.
 */
function selectionOf(model) {
  return model.reasoningEffort == null || model.reasoningEffort === ''
    ? { provider: model.provider, model: model.model }
    : { provider: model.provider, model: model.model, reasoningEffort: model.reasoningEffort }
}

/**
 * One comparable form of a selection: two records that name the same route and
 * effort must produce the same key, and an omitted effort must not read as a
 * different effort than an empty one.
 * @param {ModelSelection} selection - Selection to key.
 * @returns {string} comparable key.
 */
function selectionKey(selection) {
  return [selection.provider, selection.model, selection.reasoningEffort ?? ''].join('\u0000')
}

/**
 * One comparable form of a directory, matching what the sidebar's tree uses:
 * Windows separators fold to `/` without reading a POSIX backslash as one, and
 * trailing separators drop. Matching stays case-sensitive, like Workspace
 * identity itself.
 * @param {string | undefined} path - Directory to normalize.
 * @returns {string} the folded path.
 */
function folderPath(path) {
  if (typeof path !== 'string' || path.length === 0) return ''
  const windows = /^[A-Za-z]:[/\\]/.test(path) || path.startsWith('\\\\')
  return (windows ? path.replaceAll('\\', '/') : path).replace(/\/+$/, '')
}

/**
 * The directory one record belongs to: its own path, or the path of the
 * Workspace an older record names. The registry list is an in-memory snapshot,
 * so this never waits.
 * @param {DirectorySettings} record - Record to place.
 * @param {Map<string, string>} paths - Folded path per WorkspaceId.
 * @returns {string} the folded path, or an empty string when it names none.
 */
function recordedPath(record, paths) {
  const own = folderPath(record.path)
  if (own !== '') return own
  const workspaceId = record.workspaceId
  return workspaceId === undefined ? '' : paths.get(workspaceId) ?? ''
}

/**
 * Every directory that records a model, folded and ready to match a cwd. A
 * record that holds no model is left out, so it cannot shadow a parent's model
 * by accident; the first record for one directory wins, like a lookup did.
 * @param {PluginConfig} config - Live plugin Config.
 * @param {readonly Workspace[]} workspaces - Registered Workspaces.
 * @returns {Map<string, ModelSelection>} the selection per directory.
 */
function recordedDirectories(config, workspaces) {
  const paths = new Map(workspaces.map(workspace => [workspace.id, folderPath(workspace.path)]))
  /** @type {Map<string, ModelSelection>} */
  const directories = new Map()
  for (const record of config.workspaces.get() ?? []) {
    if (record?.defaultModel == null) continue
    const path = recordedPath(record, paths)
    if (path === '' || directories.has(path)) continue
    directories.set(path, selectionOf(record.defaultModel))
  }
  return directories
}

/**
 * The record that governs one directory, and the directory it belongs to: the
 * directory's own record, or the nearest record of a directory above it. A
 * record below the directory never reaches it.
 * @param {PluginConfig} config - Live plugin Config.
 * @param {readonly Workspace[]} workspaces - Registered Workspaces.
 * @param {string | undefined} cwd - Directory whose default is asked about.
 * @returns {{ path: string, selection: ModelSelection } | undefined} the
 *   governing record, or undefined when nothing above records a model.
 */
function governingRecord(config, workspaces, cwd) {
  const child = folderPath(cwd)
  if (child === '') return undefined
  const directories = recordedDirectories(config, workspaces)

  const own = directories.get(child)
  if (own !== undefined) return { path: child, selection: own }

  /** @type {string | undefined} */
  let owner
  /** @type {ModelSelection | undefined} */
  let selection
  let length = -1
  for (const [path, candidate] of directories) {
    // The deepest ancestor wins; the directory itself is not its own parent.
    if (path.length <= length) continue
    if (!child.startsWith(`${path}/`)) continue
    owner = path
    selection = candidate
    length = path.length
  }
  if (owner === undefined || selection === undefined) return undefined
  return { path: owner, selection }
}

/**
 * The registered Workspaces, or none when the registry cannot be listed: a
 * record that names a directory does not depend on it, so a failing registry
 * must not stop one from being read.
 * @param {HostContext} ctx - Host context.
 * @returns {readonly Workspace[]} the Workspaces this process knows about.
 */
function workspacesOf(ctx) {
  try {
    return ctx.workspaceRegistry.list()
  } catch {
    return []
  }
}

/**
 * Selections every directory starts out publishing, so a Session that predates
 * this process and still shows the configured default is recognised as this
 * plugin's doing rather than a person's choice. A Session this process creates
 * is remembered per Agent instead, which keeps a person's later pick safe even
 * when it names a value this plugin wrote before.
 *
 * A Session belongs to its cwd, so that is what a key is filed under: every
 * registered Workspace and every live Session at startup answers what its
 * directory governs right now.
 * @param {HostContext} ctx - Host context; the tree decides what each directory starts with.
 * @param {PluginConfig} config - Live plugin Config.
 * @returns {Map<string, ReadonlySet<string>>} keys of the configured defaults.
 */
function publishDefaults(ctx, config) {
  const workspaces = workspacesOf(ctx)
  /** @type {Map<string, Set<string>>} */
  const defaults = new Map()

  /** @param {string | undefined} cwd - Directory to file the default under. */
  const remember = (cwd) => {
    const key = folderPath(cwd)
    // Only the record a lookup would use may be recognised this way; a second
    // record for the same directory never reaches a Session.
    if (key === '' || defaults.has(key)) return
    const governing = governingRecord(config, workspaces, key)
    if (governing === undefined) return
    defaults.set(key, new Set([selectionKey(governing.selection)]))
  }

  for (const workspace of workspaces) remember(workspace.path)
  // A Session that outlived the process that wrote its selection may run in a
  // directory the sidebar never registered.
  for (const agent of ctx.agents.list()) remember(agent.session.header.cwd)
  return defaults
}

/**
 * The cwd of an Agent that has not started its first turn, if it is a
 * conversation a person starts. Returns undefined for every Agent to leave alone.
 * @param {AgentContext} agent - Agent to inspect.
 * @returns {string | undefined} the cwd of a blank Agent, or undefined.
 */
function blankAgentCwd(agent) {
  const header = agent.session.header
  // Delegated work inherits its parent's model; a directory default is for the
  // session a person starts, not for the agents it spawns.
  if (header.origin === 'subagent') return undefined
  const cwd = header.cwd
  if (typeof cwd !== 'string' || cwd.length === 0) return undefined
  // A session that already ran a turn keeps whatever it ran with.
  if (agent.session.requestHeader() !== undefined) return undefined
  return cwd
}

/**
 * The identity a Session keeps across the Agents that host it, so provenance
 * survives a reload that rebuilds the Agent for the same Session.
 * @param {AgentContext} agent - Agent to ask.
 * @returns {string | undefined} the Session id, or undefined.
 */
function sessionId(agent) {
  const id = agent.session.id
  return typeof id === 'string' && id.length > 0 ? id : undefined
}

/**
 * Whether a blank Agent already shows a selection this plugin wrote, so that a
 * changed default may replace it. A selection the person picked is not ours,
 * even when it happens to name the same route as one written earlier.
 * @param {HostContext} ctx - Host context.
 * @param {AgentContext} agent - Blank Agent to inspect.
 * @param {Publishing} publishing - Selections this plugin wrote.
 * @param {string} cwd - Directory the Agent runs in.
 * @returns {boolean} whether the shown selection came from here.
 */
function wroteIt(ctx, agent, publishing, cwd) {
  const shown = ctx.sessionProjections.snapshot(agent.session, ['modelSelection']).values.modelSelection?.next
  if (shown == null) return false
  const key = selectionKey(shown)
  const id = sessionId(agent)
  const written = id === undefined ? undefined : publishing.sessions.get(id)
  // The startup defaults cover a Session that outlived the process that wrote
  // its selection; after that, only what was written to this Session counts.
  if (written === undefined) return publishing.defaults.get(folderPath(cwd))?.has(key) ?? false
  return written === key
}

/**
 * Whether a blank Agent may take the directory default. A Session that shows no
 * selection takes it; one that shows a selection this plugin wrote takes the
 * current default instead, since the person changed the record. Any other
 * selection is the person's own pick and wins.
 * @param {HostContext} ctx - Host context.
 * @param {AgentContext} agent - Blank Agent to inspect.
 * @param {Publishing} publishing - Selections this plugin wrote.
 * @param {string} cwd - Directory the Agent runs in.
 * @returns {boolean} whether the directory default may be recorded.
 */
function mayAdopt(ctx, agent, publishing, cwd) {
  const recorded = ctx.sessionProjections.snapshot(agent.session, ['modelSelection']).values.modelSelection
  // A selection a request already used belongs to a conversation that started.
  if (recorded?.lastUsed != null) return false
  // `next` is `pending ?? lastUsed`: before the first message it is only a
  // pending choice, and the record of what was written says whose it is.
  if (recorded?.next == null) return true
  return wroteIt(ctx, agent, publishing, cwd)
}

/**
 * The selection the deployment would use for a Session that has no record. It
 * comes from the default-model service rather than from an Agent's options: an
 * options object may be a static snapshot that omits the effort.
 * @param {HostContext} ctx - Host context.
 * @returns {ModelSelection | undefined} the deployment default, or undefined.
 */
function deploymentSelection(ctx) {
  try {
    // An optional service: a profile without it leaves the choice with the
    // Session, which keeps whatever it showed.
    const defaults = ctx.get?.('agentDefaultModel')
    const current = defaults?.currentSelection()
    if (current == null) return undefined
    const { provider, model, reasoningEffort } = current
    if (typeof provider !== 'string' || typeof model !== 'string') return undefined
    return reasoningEffort == null || reasoningEffort === ''
      ? { provider, model }
      : { provider, model, reasoningEffort }
  } catch {
    return undefined
  }
}

/**
 * Record one directory default on a blank Agent, replacing an earlier default
 * this plugin published and leaving a person's own choice alone.
 * @param {HostContext} ctx - Host context.
 * @param {AgentContext} agent - Blank Agent to give a selection.
 * @param {string} cwd - Directory the Agent runs in.
 * @param {ModelSelection} selection - Default model of that directory.
 * @param {Publishing} publishing - Selections this plugin wrote.
 * @returns {boolean} whether a selection was recorded.
 */
function grant(ctx, agent, cwd, selection, publishing) {
  if (!mayAdopt(ctx, agent, publishing, cwd)) return false
  agent.model.select(selection)
  const id = sessionId(agent)
  if (id !== undefined) publishing.sessions.set(id, selectionKey(selection))
  return true
}

/**
 * Hand a blank Agent back to the deployment default once its directory stops
 * recording a model. Only a Session this plugin wrote to is released, so a
 * person's own pick outlives a deleted record as well.
 * @param {HostContext} ctx - Host context.
 * @param {AgentContext} agent - Blank Agent to release.
 * @param {string} cwd - Directory the Agent runs in.
 * @param {Publishing} publishing - Selections this plugin wrote.
 * @returns {boolean} whether a selection was recorded.
 */
function release(ctx, agent, cwd, publishing) {
  if (!wroteIt(ctx, agent, publishing, cwd)) return false
  const selection = deploymentSelection(ctx)
  if (selection === undefined) return false
  agent.model.select(selection)
  const id = sessionId(agent)
  if (id !== undefined) publishing.sessions.set(id, selectionKey(selection))
  return true
}

/**
 * Record the directory's default model on a new Agent. Async because the
 * registry canonicalizes the directory it is asked about, which is the only way
 * a Session that reached its workspace through a symlink names it.
 * @param {HostContext} ctx - Host context.
 * @param {PluginConfig} config - Live plugin Config; read through `workspaces.get()`.
 * @param {AgentContext} agent - Agent whose creation emitted `agent/created`.
 * @param {Publishing} publishing - Selections this plugin wrote.
 * @returns {Promise<void>} resolves after the Agent is left alone or given a selection.
 */
export async function applyWorkspaceDefaultModel(ctx, config, agent, publishing) {
  const cwd = blankAgentCwd(agent)
  if (cwd === undefined) return
  const workspaces = workspacesOf(ctx)

  const governing = governingRecord(config, workspaces, cwd)
  if (governing !== undefined) {
    grant(ctx, agent, cwd, governing.selection, publishing)
    return
  }

  // A directory reached through a symlink only names its record once the
  // registry canonicalizes it; the synchronous path cannot wait for that, so
  // this is the one place that tries again.
  let canonical
  try {
    canonical = (await ctx.workspaceRegistry.resolveByPath(cwd))?.path
  } catch {
    canonical = undefined
  }
  if (canonical !== undefined && folderPath(canonical) !== folderPath(cwd)) {
    const resolved = governingRecord(config, workspaces, canonical)
    if (resolved !== undefined) {
      grant(ctx, agent, cwd, resolved.selection, publishing)
      return
    }
  }

  release(ctx, agent, cwd, publishing)
}

/**
 * Synchronous sibling of {@link applyWorkspaceDefaultModel} for the inbox-claim
 * path, where the step reads its selection as soon as the listener returns.
 * @param {HostContext} ctx - Host context.
 * @param {PluginConfig} config - Live plugin Config.
 * @param {AgentContext} agent - Agent about to claim its first message.
 * @param {Publishing} publishing - Selections this plugin wrote.
 * @returns {void} leaves the Agent untouched unless every guard passes.
 */
export function applyWorkspaceDefaultModelSync(ctx, config, agent, publishing) {
  const cwd = blankAgentCwd(agent)
  if (cwd === undefined) return

  // The registry list is an in-memory snapshot, so this stays synchronous.
  const governing = governingRecord(config, workspacesOf(ctx), cwd)
  if (governing === undefined) {
    release(ctx, agent, cwd, publishing)
    return
  }
  grant(ctx, agent, cwd, governing.selection, publishing)
}

/**
 * Re-record the current defaults on every live blank Agent. Called after the
 * records change and once when the plugin starts: a Session that is already
 * live would otherwise keep the selection recorded when it was created.
 * @param {HostContext} ctx - Host context.
 * @param {PluginConfig} config - Live plugin Config.
 * @param {Publishing} publishing - Selections this plugin wrote.
 * @returns {void} records whatever the guards allow and leaves the rest.
 */
export function refreshBlankAgents(ctx, config, publishing) {
  for (const agent of ctx.agents.list()) {
    // One Agent that cannot be inspected must not keep the others stale.
    try {
      applyWorkspaceDefaultModelSync(ctx, config, agent, publishing)
    } catch (error) {
      ctx.logger.warn('workspace-settings: %s', error instanceof Error ? error.message : String(error))
    }
  }
}

/**
 * Subscribe to the moments that start or redirect a conversation.
 * @param {HostContext} ctx - Host context.
 * @param {PluginConfig} config - Validated plugin Config.
 */
export function apply(ctx, config) {
  /** @type {Publishing} */
  const publishing = { sessions: new Map(), defaults: publishDefaults(ctx, config) }

  /** @param {{ agent: AgentContext, source: string }} payload */
  const onCreated = async ({ agent, source }) => {
    // `clear` and `compact` continue within a session that already ran, so the
    // request-header guard would reject them anyway; name the two starts.
    if (source !== 'startup' && source !== 'resume') return
    try {
      await applyWorkspaceDefaultModel(ctx, config, agent, publishing)
    } catch (error) {
      // Never fail session creation because a default could not be applied.
      ctx.logger.warn('workspace-settings: %s', error instanceof Error ? error.message : String(error))
    }
  }

  /** @param {{ agent: AgentContext }} payload */
  const onClaimed = ({ agent }) => {
    try {
      applyWorkspaceDefaultModelSync(ctx, config, agent, publishing)
    } catch (error) {
      ctx.logger.warn('workspace-settings: %s', error instanceof Error ? error.message : String(error))
    }
  }

  // The records live in a volatile Config field, so a settings save commits the
  // new value in place and announces it here; live blank Sessions follow.
  const onVolatileUpdate = () => {
    refreshBlankAgents(ctx, config, publishing)
  }

  ctx.on('agent/created', onCreated)
  ctx.on('agent/inbox/claimed', onClaimed)
  ctx.on('loader/volatile-update', onVolatileUpdate)

  // A reloaded plugin meets Sessions that were already live; the startup
  // defaults let it recognise its own earlier writes on them.
  refreshBlankAgents(ctx, config, publishing)
}
