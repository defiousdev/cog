import { Router, type Request, type Response } from 'express'
import { randomInt, timingSafeEqual } from 'crypto'
import * as fs from 'fs'
import * as path from 'path'
import { resolveProjectPath as resolveProjectPathShared } from '../shared/project-path'
import { resolveFileBase } from './file-base'
import type { AgentRegistry } from './agent-registry'
import type { MessageRouter } from './message-router'
import type { Pinboard } from './pinboard'
import type { InfoChannel } from './info-channel'
import type { InboxChannel } from './inbox-channel'
import type { ProposalsChannel } from './proposals-channel'
import type { GroupManager } from './group-manager'
import type { AgentConfig, AgentControlAction, InboxPriority } from '../../shared/types'
import type { MessageStore } from '../db/message-store'
import { validateAgentScheduleRequest } from '../scheduler/scheduler-helpers'
import { sleepingMessageNote, sleepingBroadcastNote } from '../sleep/sleep-notes'

export type OutputAccessor = (agentName: string, lines: number) => string[] | null

/**
 * Injected by index.ts so the hub routes can reach the prompt scheduler and the
 * per-project autonomy flag, which both live in the main process. Passed in as a
 * getter (see createRoutes) so it can be wired up after the hub is created.
 */
export interface ScheduleBridge {
  autonomyEnabled: () => boolean
  resolveTarget: (agentNameOrId: string) => { agentId: string; tabId: string; name: string } | null
  create: (p: { agentId: string; tabId: string; name?: string; promptText: string;
                intervalMinutes: number; durationHours: number; createdBy: string }) =>
    { id: string; nextFireAt: number; expiresAt: number | null }
  list: () => Array<{ id: string; name: string; agentId: string; agentName: string;
                      intervalMinutes: number; durationHours: number | null; nextFireAt: number;
                      expiresAt: number | null; status: string; createdBy: string }>
  cancel: (id: string, byAgentName: string) => { ok: boolean; error?: string }
}

/**
 * Injected by index.ts so the hub routes can reach the board store and the
 * per-project render-path resolver, which both live in the main process.
 * Passed in as a getter (see createRoutes) so it can be wired up after the
 * hub is created.
 */
export interface BoardBridge {
  listPages: () => { page: number; elementCount: number; strokeCount: number }[]
  renderPath: (pageNumber: number) => string | null // null=out-of-range, ''=no render yet, else abs path
}

/**
 * Injected by index.ts so the hub can tear down a live agent (which lives in
 * the main process). Used by the session-gated close_agents route.
 */
export interface AgentBridge {
  /** Tear down a live agent by name or id. ok=false when no such agent. */
  close: (nameOrId: string) => { ok: boolean }
  /** Author's per-workspace permission for manage_agents. */
  controlAllowed?: () => boolean
  /** Resolve a live or sleeping agent by name or id. */
  resolve?: (nameOrId: string) => { id: string; name: string; tabId?: string } | null
  /** Resolve an agent in this workspace's killed list (for restore). */
  resolveKilled?: (nameOrId: string) => { id: string; name: string } | null
  /** This workspace's killed list, newest first. */
  listKilled?: () => Array<{ name: string; role: string; cli: string; killedAt: string; resumable: boolean }>
  /** Turn agent control on for this workspace — only after the author's OK. */
  grantControl?: () => void
  /** Show the author (never the agent) the code that confirms a grant. */
  announceGrantCode?: (request: { id: string; proposedBy: string; summary: string }, code: string) => void
  /** Run one agent-control action against a resolved agent id. */
  control?: (action: AgentControlAction, agentId: string) => { ok: boolean; error?: string }
}

const GRANT_CODE_TTL_MS = 10 * 60_000
const GRANT_MAX_ATTEMPTS = 5

const AGENT_CONTROL_ACTIONS: readonly AgentControlAction[] = ['close', 'restart', 'sleep', 'wake', 'restore']

export function describeAgentControl(action: AgentControlAction, names: string[], reason?: string): string {
  const verb = { close: 'Close', restart: 'Restart', sleep: 'Put to sleep', wake: 'Wake', restore: 'Restore (from the killed list)' }[action]
  return `${verb} ${names.join(', ')}${reason ? ` — ${reason}` : ''}`
}

export function createRoutes(
  registry: AgentRegistry,
  messages: MessageRouter,
  outputRef: { accessor: OutputAccessor | null },
  pinboard: Pinboard,
  infoChannel: InfoChannel,
  messageStoreRef: { store: MessageStore | null } = { store: null },
  projectPathRef: { path: string | null } = { path: null },
  groupManager?: GroupManager,
  inboxChannel?: InboxChannel,
  proposalsChannel?: ProposalsChannel,
  getScheduleBridge?: () => ScheduleBridge | undefined,
  getBoardBridge?: () => BoardBridge | undefined,
  getAgentBridge?: () => AgentBridge | undefined
): Router {
  const router = Router()

  router.get('/agents', (_req: Request, res: Response) => {
    // Filter out the virtual "user" agent — it's internal for R.A.C. message routing
    const agents = registry.list().filter(a => a.name !== 'user').map(({ ceoNotes, ...rest }) => ({
      ...rest,
      healthy: registry.isHealthy(rest.name)
    }))
    res.json(agents)
  })

  router.post('/agents/register', (req: Request, res: Response) => {
    try {
      const config: AgentConfig = req.body
      if (!config.name || typeof config.name !== 'string' || config.name.length > 100) {
        res.status(400).json({ error: 'Invalid agent name' })
        return
      }
      if (config.promptRegex && config.promptRegex.length > 200) {
        res.status(400).json({ error: 'promptRegex too long' })
        return
      }
      const state = registry.register(config)
      res.json(state)
    } catch (err: any) {
      res.status(400).json({ error: 'Registration failed' })
    }
  })

  router.get('/agents/:name/ceo-notes', (req: Request, res: Response) => {
    const agent = registry.get(req.params.name)
    if (!agent) {
      res.status(404).json({ error: `Agent '${req.params.name}' not found` })
      return
    }
    res.json({ name: agent.name, ceoNotes: agent.ceoNotes, role: agent.role })
  })

  router.post('/agents/:name/heartbeat', (req: Request, res: Response) => {
    const agent = registry.get(req.params.name)
    if (!agent) {
      res.status(404).json({ error: `Agent '${req.params.name}' not found` })
      return
    }
    registry.recordHeartbeat(req.params.name)
    res.json({ status: 'ok' })
  })

  router.post('/agents/:name/status', (req: Request, res: Response) => {
    const { status } = req.body
    const validStatuses = ['idle', 'active', 'working']
    if (!status || !validStatuses.includes(status)) {
      res.status(400).json({ error: `Invalid status. Must be one of: ${validStatuses.join(', ')}` })
      return
    }
    const agent = registry.get(req.params.name)
    if (!agent) {
      res.status(404).json({ error: `Agent '${req.params.name}' not found` })
      return
    }
    registry.updateStatus(req.params.name, status)
    res.json({ status: 'ok', agentStatus: status })
  })

  router.post('/messages/send', (req: Request, res: Response) => {
    const { from, to, message } = req.body
    const result = messages.send(from, to, message)
    if (result.status !== 'error' && registry.get(to)?.status === 'sleeping') {
      // Stored, not seen: it waits in the queue until the agent is woken.
      res.json({ ...result, status: 'queued', note: sleepingMessageNote(to) })
      return
    }
    res.json(result)
  })

  router.post('/messages/broadcast', (req: Request, res: Response) => {
    const { from, message } = req.body
    const result = messages.broadcast(from, message)
    if (result.error) {
      res.json(result)
      return
    }
    const sleeping = registry.list()
      .filter((a) => a.name !== from && a.status === 'sleeping' && !result.failed.includes(a.name))
      .map((a) => a.name)
    const note = sleepingBroadcastNote(sleeping)
    res.json(note ? { ...result, sleeping, note } : { ...result, sleeping })
  })

  router.get('/messages/:name', (req: Request, res: Response) => {
    const peek = req.query.peek === 'true'
    const msgs = messages.getMessages(req.params.name, peek)
    res.json(msgs)
  })

  router.post('/messages/:name/ack', (req: Request, res: Response) => {
    const { messageIds } = req.body
    if (!Array.isArray(messageIds)) {
      res.status(400).json({ error: 'messageIds array is required' })
      return
    }
    const acked = messages.ackMessages(req.params.name, messageIds)
    res.json({ acknowledged: acked })
  })

  // --- Pinboard routes ---

  router.post('/pinboard/tasks', (req: Request, res: Response) => {
    const { title, description, priority, from, targetRole, tabId, targetAgent } = req.body
    if (!title || !description) {
      res.status(400).json({ error: 'title and description are required' })
      return
    }
    const task = pinboard.postTask(title, description, priority, from, undefined, targetRole, tabId, targetAgent)
    res.json({ id: task.id, title: task.title, createdBy: task.createdBy, targetRole: task.targetRole, targetAgent: task.targetAgent })
  })

  router.get('/pinboard/tasks', (req: Request, res: Response) => {
    const tabId = (req.query.tabId as string) || null
    res.json(pinboard.readTasksForTab(tabId))
  })

  router.post('/pinboard/tasks/:id/claim', (req: Request, res: Response) => {
    const { from } = req.body
    // Look up the claiming agent's tabId for tab isolation enforcement
    const agent = registry.get(from)
    const agentTabId = agent?.tabId
    const result = pinboard.claimTask(req.params.id, from, agentTabId)
    if (result.status === 'error') {
      res.status(409).json(result)
      return
    }
    res.json(result)
  })

  router.post('/pinboard/tasks/:id/complete', (req: Request, res: Response) => {
    const { from, result } = req.body
    const outcome = pinboard.completeTask(req.params.id, from, result)
    if (outcome.status === 'error') {
      res.status(409).json(outcome)
      return
    }
    res.json(outcome)
  })

  router.post('/pinboard/tasks/:id/abandon', (req: Request, res: Response) => {
    const result = pinboard.abandonTask(req.params.id)
    if (result.status === 'error') {
      res.status(409).json(result)
      return
    }
    res.json(result)
  })

  router.post('/pinboard/clear-completed', (req: Request, res: Response) => {
    const tabId = (req.body.tabId as string) || null
    const cleared = pinboard.clearCompleted(tabId)
    res.json({ status: 'ok', cleared })
  })

  router.get('/pinboard/tasks/:id', (req: Request, res: Response) => {
    const task = pinboard.getTask(req.params.id)
    if (!task) {
      res.status(404).json({ error: `Task '${req.params.id}' not found` })
      return
    }
    res.json(task)
  })

  // --- Message History route ---

  router.get('/messages/history', (req: Request, res: Response) => {
    if (!messageStoreRef.store) {
      res.status(503).json({ error: 'Message history not available' })
      return
    }
    const agent = req.query.agent as string | undefined
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 500)
    const history = messageStoreRef.store.getMessageHistory(agent, limit)
    res.json(history)
  })

  // --- Info Channel routes ---

  router.post('/info', (req: Request, res: Response) => {
    try {
      const { from, note, tags, tabId } = req.body
      if (!from || !note) {
        res.status(400).json({ error: 'from and note are required' })
        return
      }
      const entry = infoChannel.postInfo(from, note, tags || [], undefined, tabId)
      res.json(entry)
    } catch (err: any) {
      res.status(400).json({ error: 'Invalid info entry' })
    }
  })

  router.get('/info', (req: Request, res: Response) => {
    const tagsParam = req.query.tags as string | undefined
    const tags = tagsParam ? tagsParam.split(',').filter(Boolean) : undefined
    const entries = infoChannel.readInfo(tags)
    res.json(entries)
  })

  router.delete('/info/:id', (req: Request, res: Response) => {
    const deleted = infoChannel.deleteInfo(req.params.id)
    if (!deleted) {
      res.status(404).json({ error: `Info entry '${req.params.id}' not found` })
      return
    }
    res.json({ status: 'ok' })
  })

  router.patch('/info/:id', (req: Request, res: Response) => {
    try {
      const { note } = req.body
      if (!note) {
        res.status(400).json({ error: 'note is required' })
        return
      }
      const entry = infoChannel.updateInfo(req.params.id, note)
      if (!entry) {
        res.status(404).json({ error: `Info entry '${req.params.id}' not found` })
        return
      }
      res.json(entry)
    } catch (err: any) {
      res.status(400).json({ error: 'Update failed' })
    }
  })

  // --- Inbox routes ---
  // Orchestrator-only post; gating is enforced here so other agents (workers,
  // reviewers, etc.) calling notify_user via MCP get a clear 403 even if a
  // misconfigured agent tries it. The check matches case-insensitively because
  // user-set roles are free-form strings.

  function isOrchestratorRole(role: string | undefined): boolean {
    return typeof role === 'string' && role.trim().toLowerCase() === 'orchestrator'
  }

  router.post('/inbox', (req: Request, res: Response) => {
    if (!inboxChannel) { res.status(503).json({ error: 'Inbox not available' }); return }
    try {
      const { agentId, agentName, message, priority, tags, tabId, choices } = req.body
      if (!agentId || !agentName || !message || !priority) {
        res.status(400).json({ error: 'agentId, agentName, message, priority are required' })
        return
      }
      const agent = registry.get(agentName)
      if (!agent) {
        res.status(404).json({ error: `Agent '${agentName}' not registered` })
        return
      }
      if (!isOrchestratorRole(agent.role)) {
        res.status(403).json({
          error: `notify_user is restricted to agents with role 'orchestrator' (yours: '${agent.role}')`
        })
        return
      }
      const msg = inboxChannel.postMessage(
        agentId, agentName, message, priority as InboxPriority, tags || [], tabId,
        Array.isArray(choices) ? choices : undefined
      )
      res.json(msg)
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'Invalid inbox message' })
    }
  })

  router.get('/inbox', (_req: Request, res: Response) => {
    if (!inboxChannel) { res.status(503).json({ error: 'Inbox not available' }); return }
    res.json(inboxChannel.readAll())
  })

  router.post('/inbox/:id/read', (req: Request, res: Response) => {
    if (!inboxChannel) { res.status(503).json({ error: 'Inbox not available' }); return }
    const msg = inboxChannel.markRead(req.params.id)
    if (!msg) { res.status(404).json({ error: 'Message not found' }); return }
    res.json(msg)
  })

  router.post('/inbox/read-all', (_req: Request, res: Response) => {
    if (!inboxChannel) { res.status(503).json({ error: 'Inbox not available' }); return }
    const count = inboxChannel.markAllRead()
    res.json({ marked: count })
  })

  router.delete('/inbox/:id', (req: Request, res: Response) => {
    if (!inboxChannel) { res.status(503).json({ error: 'Inbox not available' }); return }
    const ok = inboxChannel.deleteMessage(req.params.id)
    if (!ok) { res.status(404).json({ error: 'Message not found' }); return }
    res.json({ status: 'ok' })
  })

  // --- Team proposal routes ---
  // Same orchestrator-only gate as the inbox: spawn proposals are a CEO-tier
  // capability, not something workers should be doing.

  router.post('/proposals', (req: Request, res: Response) => {
    if (!proposalsChannel) { res.status(503).json({ error: 'Proposals not available' }); return }
    try {
      const { proposedBy, summary, agents, tabId } = req.body
      if (!proposedBy) { res.status(400).json({ error: 'proposedBy is required' }); return }
      const agent = registry.get(proposedBy)
      if (!agent) {
        res.status(404).json({ error: `Agent '${proposedBy}' not registered` })
        return
      }
      if (!isOrchestratorRole(agent.role)) {
        res.status(403).json({
          error: `propose_team is restricted to agents with role 'orchestrator' (yours: '${agent.role}')`
        })
        return
      }
      const proposal = proposalsChannel.createProposal(proposedBy, summary, agents, tabId)
      // Mirror the proposal into the inbox so it surfaces on mobile remote
      // view (which reads /r/:token/inbox). The desktop renderer also opens
      // its own modal via PROPOSAL_ADDED — both paths coexist. The tag
      // `proposal:<id>` is the wire the inbox-read layer uses to enrich the
      // message with proposalSummary / proposalAgents / proposalStatus.
      if (inboxChannel && !getScheduleBridge?.()?.autonomyEnabled()) {
        try {
          const agentCount = Array.isArray(agents) ? agents.length : 0
          const inboxText = `Team proposal: ${summary || `${agentCount} agent${agentCount === 1 ? '' : 's'}`}`
          inboxChannel.postMessage(
            agent.id,
            proposedBy,
            inboxText,
            'high',
            [`proposal:${proposal.id}`],
            tabId
          )
        } catch (err: any) {
          console.error('[hub:propose] failed to mirror proposal to inbox:', err?.message)
        }
      }
      res.json({ ...proposal, autoSpawning: getScheduleBridge?.()?.autonomyEnabled() === true })
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'Invalid proposal' })
    }
  })

  router.get('/proposals', (req: Request, res: Response) => {
    if (!proposalsChannel) { res.status(503).json({ error: 'Proposals not available' }); return }
    const status = req.query.status as string | undefined
    const list = status === 'pending' ? proposalsChannel.listPending() : proposalsChannel.listAll()
    res.json(list)
  })

  router.get('/proposals/:id', (req: Request, res: Response) => {
    if (!proposalsChannel) { res.status(503).json({ error: 'Proposals not available' }); return }
    const proposal = proposalsChannel.get(req.params.id)
    if (!proposal) { res.status(404).json({ error: 'Proposal not found' }); return }
    res.json(proposal)
  })

  // Session-gated, orchestrator-only batch close. Tears agents down via the
  // injected agent bridge; the calling agent can never close itself.
  router.post('/agents/close', (req: Request, res: Response) => {
    const { requestedBy, targets, reason } = req.body ?? {}
    if (typeof requestedBy !== 'string' || !requestedBy.trim()) { res.status(400).json({ error: 'requestedBy required' }); return }
    if (!Array.isArray(targets) || targets.length === 0) { res.status(400).json({ error: 'targets must be a non-empty array' }); return }
    const requester = registry.get(requestedBy)
    if (!requester) { res.status(404).json({ error: `Agent '${requestedBy}' not registered` }); return }
    if (!isOrchestratorRole(requester.role)) {
      res.status(403).json({ error: `close_agents is restricted to agents with role 'orchestrator' (yours: '${requester.role}')` })
      return
    }
    if (!getScheduleBridge?.()?.autonomyEnabled()) {
      res.status(403).json({ error: 'close_agents requires an active autonomous session. Ask the user to arm one.' })
      return
    }
    const bridge = getAgentBridge?.()
    if (!bridge) { res.status(503).json({ error: 'Agent control unavailable' }); return }

    const closed: string[] = []
    const blocked: string[] = []
    const notFound: string[] = []
    const selfName = requestedBy.trim().toLowerCase()
    const selfId = requester.id.toLowerCase()
    for (const t of targets) {
      if (typeof t !== 'string' || !t.trim()) continue
      const tLow = t.trim().toLowerCase()
      if (tLow === selfName || tLow === selfId) { blocked.push(t); continue }
      const r = bridge.close(t)
      if (r.ok) closed.push(t); else notFound.push(t)
    }

    const safeReason = typeof reason === 'string' ? reason.slice(0, 500) : undefined
    if (inboxChannel && closed.length > 0) {
      try {
        const text = `🗑️ Auto-closed ${closed.length} agent(s): ${closed.join(', ')}${safeReason ? ` — ${safeReason}` : ''}`
        inboxChannel.postMessage(requester.id, requestedBy, text, 'urgent', ['autoclose'], requester.tabId)
      } catch (err: any) {
        console.error('[hub:close] failed to post close summary:', err?.message)
      }
    }
    res.json({ closed, blocked, notFound })
  })

  // --- Agent control (manage_agents) ---
  // Orchestrator-only, and only when the author enabled agent control for this
  // workspace. The orchestrator always asks first: the first call files a
  // pending request (modal / inbox / Telegram, with a ping) and tells the agent
  // to ask the author in its terminal too. The author answers either way:
  //   - approval surfaces → approveProposalById executes it;
  //   - terminal → the orchestrator calls again with userConfirmed + requestId.
  // An armed autonomous session executes immediately (like close_agents).
  router.post('/agents/control', (req: Request, res: Response) => {
    const { requestedBy, action, targets, reason, userConfirmed, requestId } = req.body ?? {}
    if (typeof requestedBy !== 'string' || !requestedBy.trim()) { res.status(400).json({ error: 'requestedBy required' }); return }
    if (!AGENT_CONTROL_ACTIONS.includes(action)) {
      res.status(400).json({ error: `action must be one of ${AGENT_CONTROL_ACTIONS.join(', ')}` }); return
    }
    if (!Array.isArray(targets) || targets.length === 0) { res.status(400).json({ error: 'targets must be a non-empty array' }); return }
    const requester = registry.get(requestedBy)
    if (!requester) { res.status(404).json({ error: `Agent '${requestedBy}' not registered` }); return }
    if (!isOrchestratorRole(requester.role)) {
      res.status(403).json({ error: `manage_agents is restricted to agents with role 'orchestrator' (yours: '${requester.role}')` })
      return
    }
    const bridge = getAgentBridge?.()
    if (!bridge?.controlAllowed || !bridge.resolve || !bridge.control) { res.status(503).json({ error: 'Agent control unavailable' }); return }
    if (!bridge.controlAllowed()) {
      res.status(403).json({
        error: 'The author has not allowed orchestrator agent control in this workspace. Call request_agent_control to ask them for it (they grant it in Cog or by reading you a code in your terminal), or ask them to do it by hand.'
      })
      return
    }

    const safeReason = typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 500) : undefined
    const resolved: Array<{ id: string; name: string }> = []
    const blocked: string[] = []
    const notFound: string[] = []
    for (const t of targets) {
      if (typeof t !== 'string' || !t.trim()) continue
      // restore targets live in the killed list, not the registry
      const r = action === 'restore' ? (bridge.resolveKilled?.(t.trim()) ?? null) : bridge.resolve(t.trim())
      if (!r) { notFound.push(t); continue }
      if (r.id === requester.id) { blocked.push(t); continue }
      if (!resolved.some(x => x.id === r.id)) resolved.push({ id: r.id, name: r.name })
    }
    if (resolved.length === 0) {
      res.status(400).json({ error: 'No actionable targets (you cannot target yourself).', blocked, notFound })
      return
    }

    // A terminal answer settles an existing request; validate it first.
    let pending: ReturnType<NonNullable<typeof proposalsChannel>['get']> = null
    if (typeof requestId === 'string' && requestId) {
      pending = proposalsChannel?.get(requestId) ?? null
      if (!pending || pending.kind !== 'agent-control') { res.status(404).json({ error: `Request ${requestId} not found` }); return }
      if (pending.proposedBy.toLowerCase() !== requestedBy.trim().toLowerCase()) {
        res.status(403).json({ error: 'That request belongs to another agent' }); return
      }
      if (pending.status !== 'pending') {
        res.status(409).json({ error: `The author already ${pending.status} request ${requestId} — do not act on it.` }); return
      }
    }

    const autonomous = getScheduleBridge?.()?.autonomyEnabled() === true
    if (userConfirmed === true || autonomous) {
      const results = resolved.map(t => ({ name: t.name, ...bridge.control!(action, t.id) }))
      if (pending && proposalsChannel) {
        try { proposalsChannel.resolve(pending.id, 'approved', 'Confirmed by the author in the orchestrator terminal') } catch { /* raced */ }
      }
      const done = results.filter(r => r.ok).map(r => r.name)
      if (inboxChannel && done.length > 0) {
        try {
          const how = userConfirmed === true ? 'confirmed in terminal' : 'autonomous session'
          inboxChannel.postMessage(requester.id, requestedBy, `🛠️ ${describeAgentControl(action, done, safeReason)} (${how})`,
            'high', ['agent-control'], requester.tabId)
        } catch (err: any) {
          console.error('[hub:agent-control] failed to post audit note:', err?.message)
        }
      }
      res.json({ status: 'executed', action, results, blocked, notFound })
      return
    }

    if (!proposalsChannel) { res.status(503).json({ error: 'Proposals unavailable' }); return }
    const summary = describeAgentControl(action, resolved.map(t => t.name), safeReason)
    let request
    try {
      request = proposalsChannel.createAgentControlRequest(requestedBy, summary,
        { action, targets: resolved, reason: safeReason }, requester.tabId)
    } catch (err: any) {
      res.status(400).json({ error: err?.message || 'Invalid request' }); return
    }
    if (inboxChannel) {
      try {
        inboxChannel.postMessage(requester.id, requestedBy, `🛠️ ${requestedBy} asks: ${summary}`, 'high',
          [`proposal:${request.id}`, 'agent-control'], requester.tabId)
      } catch (err: any) {
        console.error('[hub:agent-control] failed to mirror request to inbox:', err?.message)
      }
    }
    res.json({
      status: 'awaiting_author', requestId: request.id, blocked, notFound,
      next: `Now ask the author directly in your terminal: "${summary} — may I?". They can answer there or in the Cog approval popup / inbox / Telegram. If they say yes in the terminal, call manage_agents again with the same action and targets plus userConfirmed: true and requestId: "${request.id}". If they answer in Cog you will get a message. Do nothing until one of those happens.`
    })
  })

  // --- Agent-control grant (request_agent_control) ---
  // The orchestrator may ASK for agent control; only the author grants it.
  // Two ways: approve the request in Cog (popup / Telegram), or read the
  // orchestrator a one-time 6-digit code in its terminal. The code is shown
  // only to the author (via announceGrantCode) and kept here in memory — never
  // in the request record, the inbox or any tool result — so the agent cannot
  // grant itself: without the author it never sees the code.
  let grant: { requestId: string; requestedBy: string; code: string; expiresAt: number; attempts: number } | null = null

  router.post('/agents/control/permission', (req: Request, res: Response) => {
    const { requestedBy, code, reason } = req.body ?? {}
    if (typeof requestedBy !== 'string' || !requestedBy.trim()) { res.status(400).json({ error: 'requestedBy required' }); return }
    const requester = registry.get(requestedBy)
    if (!requester) { res.status(404).json({ error: `Agent '${requestedBy}' not registered` }); return }
    if (!isOrchestratorRole(requester.role)) {
      res.status(403).json({ error: `request_agent_control is restricted to agents with role 'orchestrator' (yours: '${requester.role}')` })
      return
    }
    const bridge = getAgentBridge?.()
    if (!bridge?.controlAllowed || !bridge.grantControl || !bridge.announceGrantCode || !proposalsChannel) {
      res.status(503).json({ error: 'Agent control unavailable' }); return
    }
    if (bridge.controlAllowed()) { grant = null; res.json({ status: 'already_enabled' }); return }

    const now = Date.now()
    // Drop a grant that expired or was settled elsewhere (approved/rejected in Cog).
    if (grant) {
      const p = proposalsChannel.get(grant.requestId)
      if (!p || p.status !== 'pending' || now > grant.expiresAt) {
        if (p && p.status === 'pending') { try { proposalsChannel.resolve(p.id, 'expired') } catch { /* raced */ } }
        grant = null
      }
    }

    if (code !== undefined && code !== null && code !== '') {
      if (!grant || grant.requestedBy.toLowerCase() !== requestedBy.trim().toLowerCase()) {
        res.status(409).json({ error: 'No pending permission request of yours (it may have expired or been answered). Call request_agent_control again without a code.' })
        return
      }
      const given = Buffer.from(String(code).replace(/\s+/g, ''))
      const want = Buffer.from(grant.code)
      if (given.length !== want.length || !timingSafeEqual(given, want)) {
        grant.attempts++
        const left = GRANT_MAX_ATTEMPTS - grant.attempts
        if (left <= 0) {
          try { proposalsChannel.resolve(grant.requestId, 'expired', 'Too many wrong codes') } catch { /* raced */ }
          grant = null
          res.status(403).json({ error: 'Wrong code. Too many attempts — the request was cancelled.' })
          return
        }
        res.status(403).json({ error: `Wrong code (${left} attempt${left === 1 ? '' : 's'} left). Use only the code the author gives you.` })
        return
      }
      bridge.grantControl()
      try { proposalsChannel.resolve(grant.requestId, 'approved', 'Granted by the author with the terminal code') } catch { /* raced */ }
      grant = null
      if (inboxChannel) {
        try {
          inboxChannel.postMessage(requester.id, requestedBy, `🔐 Agent control granted to ${requestedBy} (code confirmed in terminal). Turn it off in Settings → Agent autonomy.`,
            'high', ['agent-control'], requester.tabId)
        } catch { /* audit is best-effort */ }
      }
      res.json({ status: 'enabled' })
      return
    }

    // No code: open (or re-announce) the request.
    if (!grant || grant.requestedBy.toLowerCase() !== requestedBy.trim().toLowerCase()) {
      if (grant) { try { proposalsChannel.resolve(grant.requestId, 'expired', 'Superseded') } catch { /* raced */ } }
      const safeReason = typeof reason === 'string' && reason.trim() ? ` — ${reason.trim().slice(0, 300)}` : ''
      let request
      try {
        request = proposalsChannel.createControlGrantRequest(requestedBy,
          `Let ${requestedBy} close / restart / sleep / wake / restore agents in this workspace (it still asks before each action)${safeReason}`,
          requester.tabId)
      } catch (err: any) {
        res.status(400).json({ error: err?.message || 'Invalid request' }); return
      }
      grant = { requestId: request.id, requestedBy: requestedBy.trim(), code: String(randomInt(0, 1_000_000)).padStart(6, '0'), expiresAt: now + GRANT_CODE_TTL_MS, attempts: 0 }
    }
    const pending = proposalsChannel.get(grant.requestId)!
    bridge.announceGrantCode({ id: pending.id, proposedBy: pending.proposedBy, summary: pending.summary }, grant.code)
    res.json({
      status: 'awaiting_author', requestId: grant.requestId,
      next: 'Ask the author in your terminal whether they grant you agent control. Cog is showing them a 6-digit code (you cannot see it). If they agree in the terminal they will read you the code — call request_agent_control again with code set to it. If they approve in Cog you will get a message. Never guess the code; the request expires in 10 minutes.'
    })
  })

  // Orchestrator-only read of this workspace's killed list, so it knows what
  // manage_agents({action:'restore'}) can bring back. Same permission gate.
  router.get('/agents/killed', (req: Request, res: Response) => {
    const requestedBy = String(req.query.requestedBy ?? '')
    const requester = registry.get(requestedBy)
    if (!requester) { res.status(404).json({ error: `Agent '${requestedBy}' not registered` }); return }
    if (!isOrchestratorRole(requester.role)) { res.status(403).json({ error: 'list_killed_agents is restricted to orchestrators' }); return }
    const bridge = getAgentBridge?.()
    if (!bridge?.listKilled || !bridge.controlAllowed) { res.status(503).json({ error: 'Agent control unavailable' }); return }
    if (!bridge.controlAllowed()) { res.status(403).json({ error: 'The author has not allowed orchestrator agent control in this workspace.' }); return }
    res.json(bridge.listKilled())
  })

  // --- Schedule routes ---
  // Agents POST here (via MCP) to schedule a recurring prompt. If the
  // autonomous session is active we create the schedule immediately; otherwise
  // we route it through the existing proposal/approval system as a
  // kind:'schedule' proposal that the human must approve.

  router.post('/schedules', (req: Request, res: Response) => {
    const scheduleBridge = getScheduleBridge?.()
    if (!scheduleBridge) { res.status(503).json({ error: 'Scheduler unavailable' }); return }
    const { proposedBy, targetAgent, promptText, intervalMinutes, durationHours, name } = req.body ?? {}
    if (typeof proposedBy !== 'string' || !proposedBy.trim()) { res.status(400).json({ error: 'proposedBy required' }); return }
    if (typeof targetAgent !== 'string' || !targetAgent.trim()) { res.status(400).json({ error: 'targetAgent required' }); return }
    if (typeof promptText !== 'string' || !promptText.trim()) { res.status(400).json({ error: 'promptText required' }); return }
    const v = validateAgentScheduleRequest({ intervalMinutes, durationHours })
    if (!v.ok) { res.status(400).json({ error: v.error }); return }
    const target = scheduleBridge.resolveTarget(targetAgent)
    if (!target) { res.status(404).json({ error: `Agent not found: ${targetAgent}` }); return }
    if (scheduleBridge.autonomyEnabled()) {
      let created
      try {
        created = scheduleBridge.create({
          agentId: target.agentId, tabId: target.tabId, name,
          promptText: promptText.trim(), intervalMinutes, durationHours, createdBy: proposedBy
        })
      } catch (err: any) {
        res.status(500).json({ error: err?.message || 'Failed to create schedule' })
        return
      }
      res.json({ status: 'scheduled', scheduleId: created.id, nextFireAt: created.nextFireAt, expiresAt: created.expiresAt })
      return
    }
    if (!proposalsChannel) { res.status(503).json({ error: 'Proposals unavailable' }); return }
    const proposal = proposalsChannel.createScheduleProposal(
      proposedBy,
      `Schedule "${(name || 'prompt')}" for ${target.name} every ${intervalMinutes}m for ${durationHours}h`,
      { targetAgentId: target.agentId, targetAgentName: target.name, tabId: target.tabId,
        promptText: promptText.trim(), intervalMinutes, durationHours, name },
      target.tabId
    )
    res.json({ status: 'proposed', proposalId: proposal.id })
  })

  router.get('/schedules', (_req: Request, res: Response) => {
    const scheduleBridge = getScheduleBridge?.()
    if (!scheduleBridge) { res.json([]); return }
    res.json(scheduleBridge.list())
  })

  router.post('/schedules/:id/cancel', (req: Request, res: Response) => {
    const scheduleBridge = getScheduleBridge?.()
    if (!scheduleBridge) { res.status(503).json({ error: 'Scheduler unavailable' }); return }
    const requestedBy = req.body && req.body.requestedBy
    if (typeof requestedBy !== 'string' || !requestedBy.trim()) { res.status(400).json({ error: 'requestedBy required' }); return }
    let result
    try {
      result = scheduleBridge.cancel(req.params.id, requestedBy)
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'Cancel failed' }); return
    }
    if (!result.ok) { res.status(403).json({ error: result.error || 'Not allowed' }); return }
    res.json({ ok: true })
  })

  // --- Board routes ---
  // Agents (via MCP) hit these to enumerate board pages and get the abs path
  // to a rendered PNG. The bridge is injected by index.ts so the hub does not
  // need to reach the board store / project path directly.

  router.get('/board/pages', (_req: Request, res: Response) => {
    const b = getBoardBridge?.()
    res.json(b ? b.listPages() : [])
  })

  router.get('/board/pages/:n/render', (req: Request, res: Response) => {
    const b = getBoardBridge?.()
    if (!b) { res.status(503).json({ error: 'Board unavailable' }); return }
    const n = parseInt(req.params.n, 10)
    if (!Number.isInteger(n) || n <= 0) { res.status(400).json({ error: 'invalid page number' }); return }
    const p = b.renderPath(n)
    if (p === null) { res.status(404).json({ error: `No page ${n}` }); return }
    if (p === '') { res.status(409).json({ error: `Page ${n} has no render yet — open it in the Workboard first` }); return }
    res.json({ path: p, page: n })
  })

  // --- File operation routes ---

  // Relative paths resolve against the calling agent's cwd (its worktree),
  // identified by the X-Cog-Agent header; containment stays the project root.
  const resolveProjectPath = (req: Request, requestedPath: string): string | null => {
    const base = resolveFileBase(n => registry.get(n), req.header('x-cog-agent'), projectPathRef.path)
    return resolveProjectPathShared(projectPathRef.path, requestedPath, base)
  }

  router.get('/files/read', (req: Request, res: Response) => {
    const filePath = req.query.path as string
    if (!filePath) {
      res.status(400).json({ error: 'path query parameter is required' })
      return
    }
    const resolved = resolveProjectPath(req, filePath)
    if (!resolved) {
      res.status(403).json({ error: 'Path outside project directory' })
      return
    }
    try {
      if (!fs.existsSync(resolved)) {
        res.status(404).json({ error: `File not found: ${filePath}` })
        return
      }
      const stat = fs.statSync(resolved)
      if (stat.isDirectory()) {
        res.status(400).json({ error: 'Path is a directory, use /files/list instead' })
        return
      }
      // Limit read size to 1MB to prevent huge files from crashing
      if (stat.size > 1024 * 1024) {
        res.status(413).json({ error: `File too large (${stat.size} bytes). Max 1MB.` })
        return
      }
      const content = fs.readFileSync(resolved, 'utf-8')
      res.json({ path: filePath, content, size: stat.size })
    } catch (err: any) {
      res.status(500).json({ error: 'File operation failed' })
    }
  })

  router.post('/files/write', (req: Request, res: Response) => {
    const { path: filePath, content } = req.body
    if (!filePath || content === undefined) {
      res.status(400).json({ error: 'path and content are required' })
      return
    }
    const resolved = resolveProjectPath(req, filePath)
    if (!resolved) {
      res.status(403).json({ error: 'Path outside project directory' })
      return
    }
    try {
      // Ensure parent directory exists
      const dir = path.dirname(resolved)
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true })
      }
      fs.writeFileSync(resolved, content, 'utf-8')
      const stat = fs.statSync(resolved)
      res.json({ path: filePath, size: stat.size, status: 'ok' })
    } catch (err: any) {
      res.status(500).json({ error: 'File operation failed' })
    }
  })

  router.get('/files/list', (req: Request, res: Response) => {
    const dirPath = (req.query.path as string) || '.'
    const resolved = resolveProjectPath(req, dirPath)
    if (!resolved) {
      res.status(403).json({ error: 'Path outside project directory' })
      return
    }
    try {
      if (!fs.existsSync(resolved)) {
        res.status(404).json({ error: `Directory not found: ${dirPath}` })
        return
      }
      const stat = fs.statSync(resolved)
      if (!stat.isDirectory()) {
        res.status(400).json({ error: 'Path is a file, use /files/read instead' })
        return
      }
      const entries = fs.readdirSync(resolved, { withFileTypes: true })
      const items = entries.map(entry => ({
        name: entry.name,
        type: entry.isDirectory() ? 'directory' : 'file',
        path: path.join(dirPath, entry.name).replace(/\\/g, '/')
      }))
      // Sort: directories first, then files, both alphabetical
      items.sort((a, b) => {
        if (a.type !== b.type) return a.type === 'directory' ? -1 : 1
        return a.name.localeCompare(b.name)
      })
      res.json({ path: dirPath, items })
    } catch (err: any) {
      res.status(500).json({ error: 'File operation failed' })
    }
  })

  // --- Group routes ---

  router.get('/groups', (_req: Request, res: Response) => {
    if (!groupManager) { res.json([]); return }
    res.json(groupManager.getGroups())
  })

  router.get('/groups/links', (_req: Request, res: Response) => {
    if (!groupManager) { res.json([]); return }
    res.json(groupManager.getLinks())
  })

  router.post('/groups/link', (req: Request, res: Response) => {
    if (!groupManager) { res.status(503).json({ error: 'Groups not available' }); return }
    const { from, to } = req.body
    if (!from || !to) { res.status(400).json({ error: 'from and to required' }); return }
    groupManager.addLink(from, to)
    res.json({ status: 'ok', groups: groupManager.getGroups() })
  })

  router.delete('/groups/link', (req: Request, res: Response) => {
    if (!groupManager) { res.status(503).json({ error: 'Groups not available' }); return }
    const { from, to } = req.body
    if (!from || !to) { res.status(400).json({ error: 'from and to required' }); return }
    groupManager.removeLink(from, to)
    res.json({ status: 'ok', groups: groupManager.getGroups() })
  })

  // --- Output route ---

  router.get('/agents/:name/output', (req: Request, res: Response) => {
    const agent = registry.get(req.params.name)
    if (!agent) {
      res.status(404).json({ error: `Agent '${req.params.name}' not found` })
      return
    }
    if (!outputRef.accessor) {
      res.status(503).json({ error: 'Output not available' })
      return
    }
    const lines = Math.min(Math.max(Number(req.query.lines) || 50, 1), 1000)
    const output = outputRef.accessor(req.params.name, lines)
    if (!output) {
      res.status(404).json({ error: `No output buffer for agent '${req.params.name}'` })
      return
    }
    res.json({ lines: output, count: output.length })
  })

  return router
}
