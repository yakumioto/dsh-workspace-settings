// @ts-check
/**
 * Per-workspace settings.
 *
 * A workspace record holds the settings that belong to one workspace. Today it
 * holds a single one: the default model its new sessions start from. Records
 * live in this plugin's Config (the `workspace-settings` settings namespace),
 * so the settings UI can read and write them like any other plugin setting,
 * and later settings can extend the same record without another namespace.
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
 * picked before sending wins over a workspace default.
 *
 * Workspaces form the directory tree the sidebar draws, so a record belongs to
 * the subtree below it: a workspace without a record of its own takes the
 * nearest record of a workspace above it, and only a tree with no record at all
 * falls back to the deployment default.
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
 * @typedef {object} WorkspaceSettings
 * @property {string} workspaceId Stable WorkspaceId the record belongs to.
 * @property {ModelSelection} defaultModel Model this workspace's new sessions start from.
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
 * @property {Map<string, ReadonlySet<string>>} defaults Keys of the defaults in force when this process started, per workspace.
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
 * @property {{ get(): readonly WorkspaceSettings[] }} workspaces
 */

/** Services read while resolving a workspace and its recorded settings. */
export const inject = ['workspaceRegistry', 'sessionProjections', 'agents']

/** The default model of one workspace record. */
export const defaultModelSchema = z.object({
  provider: z.string().required(),
  model: z.string().required(),
  reasoningEffort: z.string(),
})

/** One workspace record, keyed by the stable WorkspaceId. */
export const workspaceSettingsSchema = z.object({
  workspaceId: z.string().required(),
  defaultModel: defaultModelSchema.required(),
})

/**
 * Settings-shaped Config: the workspace settings dialog edits this array
 * through the settings namespace.
 */
export const Config = z.object({
  workspaces: z.array(workspaceSettingsSchema).default([]).volatile(),
})

/**
 * Build a detached model selection from the model of one workspace record.
 * @param {ModelSelection} model - Model of one workspace record.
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
 * The selection this plugin recorded for one workspace, if any.
 * @param {PluginConfig} config - Live plugin Config.
 * @param {string} workspaceId - Workspace whose record is asked about.
 * @returns {ModelSelection | undefined} the selection to record, or undefined.
 */
function selectionFor(config, workspaceId) {
  const records = config.workspaces.get() ?? []
  const record = records.find(candidate => candidate.workspaceId === workspaceId)
  if (record === undefined || record.defaultModel == null) return undefined
  return selectionOf(record.defaultModel)
}

/**
 * One comparable form of a workspace directory, matching what the sidebar's
 * tree uses: Windows separators fold to `/` without reading a POSIX backslash
 * as one, and trailing separators drop. Matching stays case-sensitive, like
 * Workspace identity itself.
 * @param {string | undefined} path - Directory to normalize.
 * @returns {string} the folded path.
 */
function folderPath(path) {
  if (typeof path !== 'string' || path.length === 0) return ''
  const windows = /^[A-Za-z]:[/\\]/.test(path) || path.startsWith('\\\\')
  return (windows ? path.replaceAll('\\', '/') : path).replace(/\/+$/, '')
}

/**
 * The record that governs one workspace, and the workspace it belongs to: the
 * workspace's own record, or the nearest record of a workspace above it in the
 * directory tree the sidebar draws. A record below the workspace never reaches
 * it, and a record that holds no model does not stop the search, so a setting
 * added to a record later cannot shadow a parent's model by accident.
 * @param {PluginConfig} config - Live plugin Config.
 * @param {readonly Workspace[]} workspaces - Registered Workspaces.
 * @param {Workspace} workspace - Workspace whose default is asked about.
 * @returns {{ workspaceId: string, selection: ModelSelection } | undefined} the
 *   governing record, or undefined when nothing above records a model.
 */
function governingRecord(config, workspaces, workspace) {
  const own = selectionFor(config, workspace.id)
  if (own !== undefined) return { workspaceId: workspace.id, selection: own }

  const child = folderPath(workspace.path)
  const paths = new Map(workspaces.map(candidate => [candidate.id, folderPath(candidate.path)]))
  /** @type {string | undefined} */
  let owner
  /** @type {ModelSelection | undefined} */
  let selection
  let length = -1
  for (const record of config.workspaces.get() ?? []) {
    if (record.defaultModel == null) continue
    const root = paths.get(record.workspaceId)
    // The deepest ancestor wins; the workspace itself cannot be its own parent.
    if (root === undefined || root.length <= length) continue
    if (child === root || !child.startsWith(`${root}/`)) continue
    owner = record.workspaceId
    selection = selectionOf(record.defaultModel)
    length = root.length
  }
  if (owner === undefined || selection === undefined) return undefined
  return { workspaceId: owner, selection }
}

/**
 * Selections every workspace starts out publishing, so a Session that predates
 * this process and still shows the configured default is recognised as this
 * plugin's doing rather than a person's choice. A Session this process creates
 * is remembered per Agent instead, which keeps a person's later pick safe even
 * when it names a value this plugin wrote before.
 * @param {HostContext} ctx - Host context; the tree decides what each workspace starts with.
 * @param {PluginConfig} config - Live plugin Config.
 * @returns {Map<string, ReadonlySet<string>>} keys of the configured defaults.
 */
function publishDefaults(ctx, config) {
  /** @type {Map<string, Set<string>>} */
  const defaults = new Map()
  const workspaces = ctx.workspaceRegistry.list()
  for (const workspace of workspaces) {
    // Only the record a lookup would use may be recognised this way; a second
    // record for the same workspace never reaches a Session.
    if (defaults.has(workspace.id)) continue
    const governing = governingRecord(config, workspaces, workspace)
    if (governing === undefined) continue
    defaults.set(workspace.id, new Set([selectionKey(governing.selection)]))
  }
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
  // Delegated work inherits its parent's model; a workspace default is for the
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
 * @param {string} workspaceId - Workspace the Agent runs in.
 * @returns {boolean} whether the shown selection came from here.
 */
function wroteIt(ctx, agent, publishing, workspaceId) {
  const shown = ctx.sessionProjections.snapshot(agent.session, ['modelSelection']).values.modelSelection?.next
  if (shown == null) return false
  const key = selectionKey(shown)
  const id = sessionId(agent)
  const written = id === undefined ? undefined : publishing.sessions.get(id)
  // The startup defaults cover a Session that outlived the process that wrote
  // its selection; after that, only what was written to this Session counts.
  if (written === undefined) return publishing.defaults.get(workspaceId)?.has(key) ?? false
  return written === key
}

/**
 * Whether a blank Agent may take the workspace default. A Session that shows no
 * selection takes it; one that shows a selection this plugin wrote takes the
 * current default instead, since the person changed the record. Any other
 * selection is the person's own pick and wins.
 * @param {HostContext} ctx - Host context.
 * @param {AgentContext} agent - Blank Agent to inspect.
 * @param {Publishing} publishing - Selections this plugin wrote.
 * @param {string} workspaceId - Workspace the Agent runs in.
 * @returns {boolean} whether the workspace default may be recorded.
 */
function mayAdopt(ctx, agent, publishing, workspaceId) {
  const recorded = ctx.sessionProjections.snapshot(agent.session, ['modelSelection']).values.modelSelection
  // A selection a request already used belongs to a conversation that started.
  if (recorded?.lastUsed != null) return false
  // `next` is `pending ?? lastUsed`: before the first message it is only a
  // pending choice, and the record of what was written says whose it is.
  if (recorded?.next == null) return true
  return wroteIt(ctx, agent, publishing, workspaceId)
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
 * Record one workspace default on a blank Agent, replacing an earlier default
 * this plugin published and leaving a person's own choice alone.
 * @param {HostContext} ctx - Host context.
 * @param {AgentContext} agent - Blank Agent to give a selection.
 * @param {string} workspaceId - Workspace the Agent runs in.
 * @param {ModelSelection} selection - Default model of that workspace.
 * @param {Publishing} publishing - Selections this plugin wrote.
 * @returns {boolean} whether a selection was recorded.
 */
function grant(ctx, agent, workspaceId, selection, publishing) {
  if (!mayAdopt(ctx, agent, publishing, workspaceId)) return false
  agent.model.select(selection)
  const id = sessionId(agent)
  if (id !== undefined) publishing.sessions.set(id, selectionKey(selection))
  return true
}

/**
 * Hand a blank Agent back to the deployment default once its workspace stops
 * recording a model. Only a Session this plugin wrote to is released, so a
 * person's own pick outlives a deleted record as well.
 * @param {HostContext} ctx - Host context.
 * @param {AgentContext} agent - Blank Agent to release.
 * @param {string} workspaceId - Workspace the Agent runs in.
 * @param {Publishing} publishing - Selections this plugin wrote.
 * @returns {boolean} whether a selection was recorded.
 */
function release(ctx, agent, workspaceId, publishing) {
  if (!wroteIt(ctx, agent, publishing, workspaceId)) return false
  const selection = deploymentSelection(ctx)
  if (selection === undefined) return false
  agent.model.select(selection)
  const id = sessionId(agent)
  if (id !== undefined) publishing.sessions.set(id, selectionKey(selection))
  return true
}

/**
 * Record the workspace's default model on a new Agent.
 * Async because the registry canonicalizes the directory it is asked about.
 * @param {HostContext} ctx - Host context.
 * @param {PluginConfig} config - Live plugin Config; read through `workspaces.get()`.
 * @param {AgentContext} agent - Agent whose creation emitted `agent/created`.
 * @param {Publishing} publishing - Selections this plugin wrote.
 * @returns {Promise<void>} resolves after the Agent is left alone or given a selection.
 */
export async function applyWorkspaceDefaultModel(ctx, config, agent, publishing) {
  const cwd = blankAgentCwd(agent)
  if (cwd === undefined) return

  let workspace
  try {
    workspace = await ctx.workspaceRegistry.resolveByPath(cwd)
  } catch {
    // A session whose directory disappeared keeps the deployment default.
    return
  }
  if (workspace === undefined) return

  const governing = governingRecord(config, ctx.workspaceRegistry.list(), workspace)
  if (governing === undefined) {
    release(ctx, agent, workspace.id, publishing)
    return
  }
  grant(ctx, agent, workspace.id, governing.selection, publishing)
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

  // The registry list is an in-memory snapshot, so this stays synchronous. A
  // blank Session started from the Web carries the Workspace's canonical path.
  const workspace = ctx.workspaceRegistry.list().find(candidate => candidate.path === cwd)
  if (workspace === undefined) return

  const governing = governingRecord(config, ctx.workspaceRegistry.list(), workspace)
  if (governing === undefined) {
    release(ctx, agent, workspace.id, publishing)
    return
  }
  grant(ctx, agent, workspace.id, governing.selection, publishing)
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
