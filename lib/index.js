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
 * Two moments need the same treatment:
 *
 * - `agent/created` covers a freshly minted Session and a blank Session
 *   restored from storage (`source` "startup" or "resume").
 * - The Web reuses a blank Session that is still live, which returns the
 *   existing Agent without any creation event. `agent/inbox/claimed` runs
 *   inside the first step, synchronously before the step reads the model
 *   selection, so it can still record one in time. That listener must stay
 *   synchronous: the registry lookup is done against an in-memory snapshot.
 *
 * A session that already ran a turn keeps its selection, a model the person
 * picked wins over a workspace default, and a workspace without a record is
 * left to the deployment default.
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
 * @typedef {object} HostContext
 * @property {{ resolveByPath(path: string): Promise<Workspace | undefined>, list(): readonly Workspace[] }} workspaceRegistry
 * @property {{ snapshot(session: unknown, keys?: readonly string[]): { values: { modelSelection?: RecordedSelection } } }} sessionProjections
 * @property {{ warn(message: string, ...args: unknown[]): void }} logger
 * @property {(event: string, listener: (...args: any[]) => unknown) => void} on
 */

/**
 * @typedef {object} AgentContext
 * @property {{ header: { cwd?: string, origin?: string }, requestHeader(): unknown }} session
 * @property {{ select(selection: ModelSelection): void }} model
 */

/**
 * @typedef {object} PluginConfig
 * @property {{ get(): readonly WorkspaceSettings[] }} workspaces
 */

/** Services read while resolving a workspace and its recorded settings. */
export const inject = ['workspaceRegistry', 'sessionProjections']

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
 * The cwd of an Agent that has not started its first turn, if it is a
 * conversation a person starts. Returns undefined for every Agent to leave alone.
 * @param {HostContext} ctx - Host context.
 * @param {AgentContext} agent - Agent to inspect.
 * @returns {string | undefined} the cwd of a blank Agent, or undefined.
 */
function blankAgentCwd(ctx, agent) {
  const header = agent.session.header
  // Delegated work inherits its parent's model; a workspace default is for the
  // session a person starts, not for the agents it spawns.
  if (header.origin === 'subagent') return undefined
  const cwd = header.cwd
  if (typeof cwd !== 'string' || cwd.length === 0) return undefined
  // A session that already ran a turn keeps whatever it ran with.
  if (agent.session.requestHeader() !== undefined) return undefined
  // A selection already recorded on the Session is what the person sees; it
  // wins over the workspace default.
  const recorded = ctx.sessionProjections.snapshot(agent.session, ['modelSelection']).values.modelSelection
  if (recorded !== undefined && (recorded.lastUsed != null || recorded.next != null)) return undefined
  return cwd
}

/**
 * Record the workspace's default model on a new Agent.
 * Async because the registry canonicalizes the directory it is asked about.
 * @param {HostContext} ctx - Host context.
 * @param {PluginConfig} config - Live plugin Config; read through `workspaces.get()`.
 * @param {AgentContext} agent - Agent whose creation emitted `agent/created`.
 * @returns {Promise<void>} resolves after the Agent is left alone or given a selection.
 */
export async function applyWorkspaceDefaultModel(ctx, config, agent) {
  const cwd = blankAgentCwd(ctx, agent)
  if (cwd === undefined) return

  let workspace
  try {
    workspace = await ctx.workspaceRegistry.resolveByPath(cwd)
  } catch {
    // A session whose directory disappeared keeps the deployment default.
    return
  }
  if (workspace === undefined) return

  const selection = selectionFor(config, workspace.id)
  if (selection === undefined) return
  agent.model.select(selection)
}

/**
 * Synchronous sibling of {@link applyWorkspaceDefaultModel} for the inbox-claim
 * path, where the step reads its selection as soon as the listener returns.
 * @param {HostContext} ctx - Host context.
 * @param {PluginConfig} config - Live plugin Config.
 * @param {AgentContext} agent - Agent about to claim its first message.
 * @returns {void} leaves the Agent untouched unless every guard passes.
 */
export function applyWorkspaceDefaultModelSync(ctx, config, agent) {
  const cwd = blankAgentCwd(ctx, agent)
  if (cwd === undefined) return

  // The registry list is an in-memory snapshot, so this stays synchronous. A
  // blank Session started from the Web carries the Workspace's canonical path.
  const workspace = ctx.workspaceRegistry.list().find(candidate => candidate.path === cwd)
  if (workspace === undefined) return

  const selection = selectionFor(config, workspace.id)
  if (selection === undefined) return
  agent.model.select(selection)
}

/**
 * Subscribe to the moments that start or redirect a conversation.
 * @param {HostContext} ctx - Host context.
 * @param {PluginConfig} config - Validated plugin Config.
 */
export function apply(ctx, config) {
  /** @param {{ agent: AgentContext, source: string }} payload */
  const onCreated = async ({ agent, source }) => {
    // `clear` and `compact` continue within a session that already ran, so the
    // request-header guard would reject them anyway; name the two starts.
    if (source !== 'startup' && source !== 'resume') return
    try {
      await applyWorkspaceDefaultModel(ctx, config, agent)
    } catch (error) {
      // Never fail session creation because a default could not be applied.
      ctx.logger.warn('workspace-settings: %s', error instanceof Error ? error.message : String(error))
    }
  }

  /** @param {{ agent: AgentContext }} payload */
  const onClaimed = ({ agent }) => {
    try {
      applyWorkspaceDefaultModelSync(ctx, config, agent)
    } catch (error) {
      ctx.logger.warn('workspace-settings: %s', error instanceof Error ? error.message : String(error))
    }
  }

  ctx.on('agent/created', onCreated)
  ctx.on('agent/inbox/claimed', onClaimed)
}
