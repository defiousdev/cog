import { describe, it, expect, vi } from 'vitest'
import express from 'express'
import request from 'supertest'
import { createRoutes, type AgentBridge } from '../../src/main/hub/routes'
import { ProposalsChannel } from '../../src/main/hub/proposals-channel'

const ORCH = { id: 'o1', name: 'MainGuy', role: 'orchestrator', tabId: 'tab-default' }
const AGENTS: Record<string, { id: string; name: string }> = {
  worker: { id: 'w1', name: 'Worker' },
  w1: { id: 'w1', name: 'Worker' },
  mainguy: { id: 'o1', name: 'MainGuy' },
  o1: { id: 'o1', name: 'MainGuy' },
  sleepy: { id: 's1', name: 'Sleepy' }
}

function makeBridge(allowed: boolean, control = vi.fn((_a: string, _id: string) => ({ ok: true }))): AgentBridge & { control: typeof control } {
  return {
    close: vi.fn(() => ({ ok: true })),
    controlAllowed: () => allowed,
    resolve: (k: string) => AGENTS[k.toLowerCase()] ?? null,
    resolveKilled: (k: string) => (k.toLowerCase() === 'ghost' ? { id: 'g1', name: 'Ghost' } : null),
    listKilled: () => [{ name: 'Ghost', role: 'worker', cli: 'claude', killedAt: '2026-12-01T00:00:00Z', resumable: true }],
    control
  }
}

function makeApp(opts: { requester?: any; session?: boolean; bridge?: AgentBridge; proposals?: ProposalsChannel; inbox?: any }) {
  const requester = opts.requester ?? ORCH
  const registry = { get: (name: string) => (name === 'MainGuy' ? requester : null) }
  const app = express()
  app.use(express.json())
  app.use(createRoutes(
    registry as any, {} as any, { accessor: null }, {} as any, {} as any,
    { store: null }, { path: null }, undefined,
    (opts.inbox ?? { postMessage: vi.fn() }) as any,
    opts.proposals ?? new ProposalsChannel(),
    () => ({ autonomyEnabled: () => opts.session === true } as any),
    undefined,
    () => opts.bridge
  ))
  return app
}

const post = (app: express.Express, body: Record<string, unknown>) =>
  request(app).post('/agents/control').send({ requestedBy: 'MainGuy', ...body })

describe('POST /agents/control', () => {
  it('403 for non-orchestrators', async () => {
    const app = makeApp({ requester: { ...ORCH, role: 'worker' }, bridge: makeBridge(true) })
    const res = await post(app, { action: 'sleep', targets: ['Worker'] })
    expect(res.status).toBe(403)
  })

  it('403 when the author has not enabled agent control', async () => {
    const bridge = makeBridge(false)
    const app = makeApp({ bridge })
    const res = await post(app, { action: 'close', targets: ['Worker'] })
    expect(res.status).toBe(403)
    expect(res.body.error).toMatch(/not allowed/)
    expect(bridge.control).not.toHaveBeenCalled()
  })

  it('400 for an unknown action', async () => {
    const app = makeApp({ bridge: makeBridge(true) })
    const res = await post(app, { action: 'nuke', targets: ['Worker'] })
    expect(res.status).toBe(400)
  })

  it('first call asks the author: files a pending request, pings via inbox, runs nothing', async () => {
    const bridge = makeBridge(true)
    const proposals = new ProposalsChannel()
    const inbox = { postMessage: vi.fn() }
    const app = makeApp({ bridge, proposals, inbox })
    const res = await post(app, { action: 'sleep', targets: ['Worker', 'MainGuy', 'Ghost'], reason: 'idle' })
    expect(res.status).toBe(200)
    expect(res.body.status).toBe('awaiting_author')
    expect(res.body.blocked).toEqual(['MainGuy'])
    expect(res.body.notFound).toEqual(['Ghost'])
    expect(res.body.next).toMatch(/terminal/)
    expect(bridge.control).not.toHaveBeenCalled()
    const req = proposals.get(res.body.requestId)!
    expect(req.kind).toBe('agent-control')
    expect(req.control).toEqual({ action: 'sleep', targets: [{ id: 'w1', name: 'Worker' }], reason: 'idle' })
    expect(inbox.postMessage).toHaveBeenCalledTimes(1)
    expect(inbox.postMessage.mock.calls[0][4]).toContain(`proposal:${req.id}`)
  })

  it('terminal answer: userConfirmed + requestId executes and settles the request', async () => {
    const bridge = makeBridge(true)
    const proposals = new ProposalsChannel()
    const app = makeApp({ bridge, proposals })
    const first = await post(app, { action: 'restart', targets: ['Worker'] })
    const res = await post(app, { action: 'restart', targets: ['Worker'], userConfirmed: true, requestId: first.body.requestId })
    expect(res.status).toBe(200)
    expect(res.body.status).toBe('executed')
    expect(bridge.control).toHaveBeenCalledWith('restart', 'w1')
    expect(proposals.get(first.body.requestId)!.status).toBe('approved')
  })

  it('refuses to act on a request the author already rejected', async () => {
    const bridge = makeBridge(true)
    const proposals = new ProposalsChannel()
    const app = makeApp({ bridge, proposals })
    const first = await post(app, { action: 'close', targets: ['Worker'] })
    proposals.resolve(first.body.requestId, 'rejected')
    const res = await post(app, { action: 'close', targets: ['Worker'], userConfirmed: true, requestId: first.body.requestId })
    expect(res.status).toBe(409)
    expect(bridge.control).not.toHaveBeenCalled()
  })

  it('an armed autonomous session executes immediately', async () => {
    const bridge = makeBridge(true)
    const app = makeApp({ bridge, session: true })
    const res = await post(app, { action: 'wake', targets: ['Sleepy'] })
    expect(res.body.status).toBe('executed')
    expect(bridge.control).toHaveBeenCalledWith('wake', 's1')
  })

  it('400 when every target is self or unknown', async () => {
    const app = makeApp({ bridge: makeBridge(true) })
    const res = await post(app, { action: 'close', targets: ['o1', 'Ghost'] })
    expect(res.status).toBe(400)
  })

  it('restore looks targets up in the killed list, not the registry', async () => {
    const bridge = makeBridge(true)
    const proposals = new ProposalsChannel()
    const app = makeApp({ bridge, proposals })
    const res = await post(app, { action: 'restore', targets: ['Ghost', 'Worker'] })
    expect(res.body.status).toBe('awaiting_author')
    expect(res.body.notFound).toEqual(['Worker'])
    expect(proposals.get(res.body.requestId)!.control!.targets).toEqual([{ id: 'g1', name: 'Ghost' }])
    const ok = await post(app, { action: 'restore', targets: ['Ghost'], userConfirmed: true, requestId: res.body.requestId })
    expect(ok.body.status).toBe('executed')
    expect(bridge.control).toHaveBeenCalledWith('restore', 'g1')
  })
})

describe('GET /agents/killed', () => {
  it('lists the killed agents when control is enabled', async () => {
    const app = makeApp({ bridge: makeBridge(true) })
    const res = await request(app).get('/agents/killed?requestedBy=MainGuy')
    expect(res.status).toBe(200)
    expect(res.body[0].name).toBe('Ghost')
  })
  it('403 when the author has not enabled control', async () => {
    const app = makeApp({ bridge: makeBridge(false) })
    const res = await request(app).get('/agents/killed?requestedBy=MainGuy')
    expect(res.status).toBe(403)
  })
})

describe('POST /agents/control/permission (author grants control)', () => {
  function grantSetup() {
    let allowed = false
    let announced: string | null = null
    const bridge = makeBridge(false)
    bridge.controlAllowed = () => allowed
    bridge.grantControl = vi.fn(() => { allowed = true })
    bridge.announceGrantCode = vi.fn((_r, code: string) => { announced = code })
    const proposals = new ProposalsChannel()
    const inbox = { postMessage: vi.fn() }
    const app = makeApp({ bridge, proposals, inbox })
    const ask = (body: Record<string, unknown> = {}) =>
      request(app).post('/agents/control/permission').send({ requestedBy: 'MainGuy', ...body })
    return { bridge, proposals, inbox, ask, code: () => announced!, isAllowed: () => allowed }
  }

  it('first call files a request and shows the code only to the author', async () => {
    const t = grantSetup()
    const res = await t.ask({ reason: 'cleanup' })
    expect(res.body.status).toBe('awaiting_author')
    expect(t.code()).toMatch(/^\d{6}$/)
    // the code never reaches the agent: not in the response, the request or the inbox
    expect(JSON.stringify(res.body)).not.toContain(t.code())
    expect(JSON.stringify(t.proposals.get(res.body.requestId))).not.toContain(t.code())
    expect(t.inbox.postMessage).not.toHaveBeenCalled()
    expect(t.isAllowed()).toBe(false)
  })

  it('the right code from the terminal grants control and settles the request', async () => {
    const t = grantSetup()
    const first = await t.ask()
    const res = await t.ask({ code: t.code() })
    expect(res.body.status).toBe('enabled')
    expect(t.isAllowed()).toBe(true)
    expect(t.proposals.get(first.body.requestId)!.status).toBe('approved')
  })

  it('a wrong code does not grant; five wrong codes cancel the request', async () => {
    const t = grantSetup()
    const first = await t.ask()
    const wrong = t.code() === '000000' ? '111111' : '000000'
    for (let i = 0; i < 4; i++) expect((await t.ask({ code: wrong })).status).toBe(403)
    const last = await t.ask({ code: wrong })
    expect(last.body.error).toMatch(/cancelled/)
    expect(t.proposals.get(first.body.requestId)!.status).toBe('expired')
    expect((await t.ask({ code: t.code() })).status).toBe(409)
    expect(t.isAllowed()).toBe(false)
  })

  it('a code without a pending request is refused', async () => {
    const t = grantSetup()
    const res = await t.ask({ code: '123456' })
    expect(res.status).toBe(409)
    expect(t.bridge.grantControl).not.toHaveBeenCalled()
  })

  it('a request rejected in Cog cannot be confirmed by code', async () => {
    const t = grantSetup()
    const first = await t.ask()
    t.proposals.resolve(first.body.requestId, 'rejected')
    expect((await t.ask({ code: t.code() })).status).toBe(409)
    expect(t.isAllowed()).toBe(false)
  })

  it('non-orchestrators cannot ask', async () => {
    const bridge = makeBridge(false)
    const app = makeApp({ requester: { ...ORCH, role: 'worker' }, bridge })
    const res = await request(app).post('/agents/control/permission').send({ requestedBy: 'MainGuy' })
    expect(res.status).toBe(403)
  })
})
