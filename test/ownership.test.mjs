// Ownership tests: the guard asks bili's local status endpoint who is
// compressing a session. A real HTTP server on 127.0.0.1 plays bili; a
// temporary proxy-origin file points the plugin at it. Nothing here touches
// the real bili state directory or the live audit ledger.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { req } = await import('./host.mjs')
const { Context } = req('@deepseek-ai/cordis')
const { scopeTarget } = req('@deepseek-ai/dsh-scope')
const { apply, normalizeConfig, DEFAULTS } = await import('../engine.js')
const BasicCompactionEngine = req('@deepseek-ai/dsh-compaction-basic').default
const counts = { engine: 0 }
const origCompactIfNeeded = BasicCompactionEngine.prototype.compactIfNeeded
BasicCompactionEngine.prototype.compactIfNeeded = function (...args) {
  counts.engine += 1
  return origCompactIfNeeded.apply(this, args)
}

// ---- mock bili status server ----
// statusBySid: sid -> { status, body } | undefined (404 default)
const statusBySid = new Map()
const seenQueries = []
const server = createServer((request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1')
  seenQueries.push(url.pathname + url.search)
  if (url.pathname !== '/__bili/plugin/status') { response.writeHead(404, { 'content-type': 'application/json' }); response.end('{"ok":false}'); return }
  const sid = url.searchParams.get('conversationId')
  const entry = statusBySid.get(sid)
  if (!entry) { response.writeHead(404, { 'content-type': 'application/json' }); response.end(JSON.stringify({ ok: false, error: 'unknown plugin conversation' })); return }
  response.writeHead(entry.status ?? 200, { 'content-type': 'application/json' })
  response.end(JSON.stringify(entry.body))
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const origin = `http://127.0.0.1:${server.address().port}`
after(() => { server.close() })

function biliDirFor(originValue, dir = mkdtempSync(join(tmpdir(), 'ccc-bili-'))) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'proxy-origin'), JSON.stringify({ origin: originValue }), 'utf8')
  return dir
}

function makeSession(provider, model, id) {
  const events = []; let seq = 0; const nodes = []
  const s = {
    id, get seq() { return seq },
    surface: { get nodes() { return [...nodes] }, replaceGeneration: 1, contentGeneration: 1, systemNodes: [] },
    requestHeader: () => ({ config: { provider, model }, tools: [] }),
    toolHistory: () => ({ tools: [], updates: [] }),
    eventAt: (n) => events.find(e => e.seq === n) || { type: 'session/end-seed', seq: n, data: {}, time: 0 },
    deriveEventMessage(e) {
      if (e.type === 'system/message') return { id: 'sys', role: 'system', content: e.data.message.content, source: e.data.message.source }
      if (e.type === 'user/message') return { id: 'u' + e.seq, role: 'user', content: e.data.content, source: e.data.source }
      if (e.type === 'assistant/message') return { id: 'a' + e.seq, role: 'assistant', content: e.data.message.content, source: e.data.message.source }
      return null
    },
    append(type, data, opts) {
      const ev = { type, data, seq: seq++, time: Date.now(), ...(opts || {}) }
      events.push(ev)
      if (opts?.surfaceOp === 'append') nodes.push(ev.seq)
      if (opts?.surfaceOp && typeof opts.surfaceOp === 'object' && opts.surfaceOp.op === 'replace') {
        const i = nodes.indexOf(opts.surfaceOp.startSeq)
        if (i >= 0) nodes.splice(i, opts.surfaceOp.endSeq - opts.surfaceOp.startSeq + 1, ev.seq)
        s.surface.replaceGeneration += 1
      }
      return ev
    },
  }
  s._events = events
  return s
}

function makeCtx() {
  const ctx = new Context()
  let pressure = 0, localSurface = 0
  const calls = { summary: 0 }
  ctx.provide('llm', {
    resolveModelInfo: async (provider, model) => ({ provider, id: model, name: model, context: { contextWindow: 1000000 }, defaultMaxTokens: 65536 }),
    stream: async function* () { calls.summary++; yield { type: 'text-delta', index: 0, text: 'summary text' }; yield { type: 'finish', reason: { kind: 'stop' } } },
  })
  ctx.provide('tokenMeter', {
    contextPressure: () => ({ pressureTokens: pressure, contextWindow: 1000000 }),
    measure: (s) => ({ totalTokens: localSurface, surfaceTokens: localSurface, nodes: s.surface.nodes.map(seq => ({ seq, tokens: 100, heuristicTokens: 100 })) }),
    estimateMessage: () => 150,
  })
  ctx.provide('sessions', { flush: async () => true })
  ctx.provide('sessionProjections', { register: async () => ({ stateOf: () => null }) })
  const agents = new Map()
  ctx.provide('agents', { get: (id) => agents.get(id) })
  return { ctx, calls, agents, setUsage(p, l) { pressure = p; localSurface = l } }
}

function seed(s, provider, model, turns = 12) {
  s.append('system/message', { message: { id: 'sys', role: 'system', content: [{ type: 'text', text: 'sys' }], source: { kind: 'system-prompt' } } }, { surfaceOp: 'append' })
  for (let i = 0; i < turns; i++) {
    s.append('user/message', { role: 'user', content: [{ type: 'text', text: 'filler ' + i }], source: { kind: 'user' } }, { surfaceOp: 'append' })
    s.append('assistant/message', { message: { id: 'a' + i, role: 'assistant', content: [{ type: 'text', text: 'reply ' + i }], source: { kind: 'model', provider, model } }, stream: [] }, { surfaceOp: 'append' })
  }
  s.append('turn/start', { turn: 1 })
}

function firePreStep(ctx, session, selection) {
  const agent = { session, options: { provider: selection.provider, model: selection.model } }
  return ctx.waterfall(scopeTarget(agent, undefined), 'agent/pre-step',
    { agent, messages: [], turn: 1, step: 1, signal: new AbortController().signal, modelSelection: selection },
    async () => ({ kind: 'enter', messages: [] }))
}

function auditRows(dir) {
  return readFileSync(join(dir, 'audit.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l))
}

async function mount(ctx, dir, biliDir, cfg = {}) {
  counts.engine = 0
  const fiber = ctx.plugin(apply, { auditDir: dir, biliStateDir: biliDir, headroomTokens: 0, maxTokens: 2048, ...cfg })
  await fiber.await()
  return fiber
}

function newDir(prefix) { return mkdtempSync(join(tmpdir(), prefix)) }

// Two real usage samples on an otherwise-open lane; returns the audit dir.
async function drive(t, s, dir, biliDir, cfg, samples = [[520000, 450000], [560000, 470000]]) {
  for (const [p, l] of samples) {
    t.setUsage(p, l)
    await firePreStep(t.ctx, s, { provider: s.requestHeader().config.provider, model: s.requestHeader().config.model })
  }
  return auditRows(dir).filter(r => r.kind === 'guard')
}

test('normalizeConfig: ownership settings have sane defaults', () => {
  const d = normalizeConfig({})
  assert.equal(d.biliSettleToleranceMs, 60000)
  assert.equal(d.ownershipCacheMs, 5000)
  assert.equal(d.biliStateDir, undefined)
  assert.equal(DEFAULTS.biliSettleToleranceMs, 60000)
  assert.equal(normalizeConfig({ biliSettleToleranceMs: -5 }).biliSettleToleranceMs, 0)
})

test('ownership open: bili answers 404 for an unknown session → lane is compacted natively', async () => {
  const t = makeCtx()
  const dir = newDir('ccc-own-open-')
  const s = makeSession('relay-new', 'm', 'sid-open-404')
  seed(s, 'relay-new', 'm')
  await mount(t.ctx, dir, biliDirFor(origin))
  const guards = await drive(t, s, dir, null, null)
  const last = guards.at(-1)
  assert.equal(last.verdict, 'open')
  assert.equal(last.ownership.state, 'open')
  assert.equal(last.ownership.reason, 'bili-does-not-know-session')
  assert.equal(last.bail, 'compacted')
  assert.equal(counts.engine, 1)
  assert.ok(seenQueries.some(q => q === '/__bili/plugin/status?conversationId=sid-open-404'))
})

test('ownership folded: bili handled this session for this model with a small folded context → never compacted', async () => {
  const t = makeCtx()
  const dir = newDir('ccc-own-folded-')
  const s = makeSession('bili-lane', 'deepseek-flash', 'sid-folded')
  seed(s, 'bili-lane', 'deepseek-flash')
  statusBySid.set('sid-folded', { body: { ok: true, model: 'deepseek-flash', contextTokens: 80000, contextTokensAt: Date.now() - 1000 } })
  await mount(t.ctx, dir, biliDirFor(origin))
  const guards = await drive(t, s, dir, null, null)
  const last = guards.at(-1)
  assert.equal(last.verdict, 'folded')
  assert.equal(last.ownership.state, 'folded')
  assert.equal(last.ownership.reason, 'bili-owns-session')
  assert.equal(last.bail, 'folding-guard')
  assert.equal(counts.engine, 0)
  assert.equal(t.calls.summary, 0)
})

test('ownership open: bili last handled a different model for this session → current model is compacted', async () => {
  const t = makeCtx()
  const dir = newDir('ccc-own-switch-')
  const s = makeSession('relay-x', 'new-model', 'sid-switch')
  seed(s, 'relay-x', 'new-model')
  statusBySid.set('sid-switch', { body: { ok: true, model: 'deepseek-flash', contextTokens: 50000, contextTokensAt: Date.now() - 1000 } })
  await mount(t.ctx, dir, biliDirFor(origin))
  const guards = await drive(t, s, dir, null, null)
  const last = guards.at(-1)
  assert.equal(last.verdict, 'open')
  assert.equal(last.ownership.reason, 'bili-handled-other-model')
  assert.equal(last.ownership.biliModel, 'deepseek-flash')
  assert.equal(last.bail, 'compacted')
  assert.equal(counts.engine, 1)
})

test('ownership unknown: bili handles this model but its folded size is not small → behavioural fingerprint decides (stays folded here)', async () => {
  const t = makeCtx()
  const dir = newDir('ccc-own-unknown-')
  const s = makeSession('deepseek-account', 'deepseek-flash', 'sid-unknown')
  statusBySid.set('sid-unknown', { body: { ok: true, model: 'deepseek-flash', contextTokens: 590000, contextTokensAt: Date.now() - 1000 } })
  await mount(t.ctx, dir, biliDirFor(origin))
  // bili-like fingerprint: P/L ~0.69, flat prompt while local grows
  const guards = await drive(t, s, dir, null, null, [[416590, 600000], [431552, 627884]])
  const last = guards.at(-1)
  assert.equal(last.ownership.state, 'unknown')
  assert.equal(last.ownership.reason, 'bili-handles-model-but-size-not-small')
  assert.equal(last.verdict, 'folded', 'behavioural fallback')
  assert.equal(last.bail, 'folding-guard')
  assert.equal(counts.engine, 0)
})

test('ownership stale: session settled long after bili stamped its record → record is ignored and the lane is compacted', async () => {
  const t = makeCtx()
  const dir = newDir('ccc-own-stale-')
  const s = makeSession('relay-x', 'm', 'sid-stale')
  seed(s, 'relay-x', 'm')
  const agent = { session: s, options: { provider: 'relay-x', model: 'm' } }
  t.agents.set(s.id, agent)
  statusBySid.set('sid-stale', { body: { ok: true, model: 'm', contextTokens: 50000, contextTokensAt: Date.now() - 500000 } })
  await mount(t.ctx, dir, biliDirFor(origin), { biliSettleToleranceMs: 1000 })
  // Now real usage samples arrive through the plugin's own session/event
  // listener. Each settlement is stamped after bili's last contextTokensAt
  // (500 s ago) by far more than the tolerance, so bili's record is stale.
  t.setUsage(520000, 450000)
  t.ctx.emit(scopeTarget({ id: s.id }, undefined), 'session/event', s, {
    type: 'assistant/message',
    data: { message: { source: { provider: 'relay-x', model: 'm' } }, usage: { inputTokens: 520000, outputTokens: 500 } },
  })
  await new Promise(r => setTimeout(r, 30))
  const guards = auditRows(dir).filter(r => r.kind === 'guard')
  const last = guards.at(-1)
  assert.ok(last, 'backstop guard ran from the settled usage: ' + JSON.stringify(auditRows(dir).map(r => r.kind + ':' + (r.bail || r.reason || r.msg || ''))).slice(0, 900))
  assert.ok(last.ownership, 'guard row carries ownership: ' + JSON.stringify(last).slice(0, 700))
  assert.equal(last.ownership.state, 'open', JSON.stringify(last).slice(0, 900))
  assert.equal(last.ownership.reason, 'bili-status-stale')
  assert.equal(last.verdict, 'unknown', 'one sample only: still cold')
  // A second real settlement (still long after bili stamped its record) gives
  // the lane its second sample; now it is open and armed by real usage.
  t.setUsage(560000, 470000)
  t.ctx.emit(scopeTarget({ id: s.id }, undefined), 'session/event', s, {
    type: 'assistant/message',
    data: { message: { source: { provider: 'relay-x', model: 'm' } }, usage: { inputTokens: 560000, outputTokens: 500 } },
  })
  await new Promise(r => setTimeout(r, 60))
  const after = auditRows(dir).filter(r => r.kind === 'guard').at(-1)
  assert.equal(after.ownership.state, 'open', 'stale bili record no longer vetoes')
  assert.equal(after.ownership.reason, 'bili-status-stale')
  assert.equal(after.verdict, 'open')
  assert.equal(after.bail, 'compacted', 'the backstop compacts the lane once it has enough real evidence')
})

test('ownership open: no bili state directory at all (bili not installed) → every lane is compacted', async () => {
  const t = makeCtx()
  const dir = newDir('ccc-own-nobili-')
  const s = makeSession('any-provider', 'any-model', 'sid-nobili')
  seed(s, 'any-provider', 'any-model')
  await mount(t.ctx, dir, join(dir, 'does-not-exist'))
  const guards = await drive(t, s, dir, null, null)
  const last = guards.at(-1)
  assert.equal(last.ownership.state, 'open')
  assert.equal(last.ownership.reason, 'no-bili-state')
  assert.equal(last.verdict, 'open')
  assert.equal(last.bail, 'compacted')
})

test('ownership unknown: bili status endpoint unreachable → behavioural fingerprint decides (WorkBuddy-like lane still open)', async () => {
  const t = makeCtx()
  const dir = newDir('ccc-own-down-')
  const s = makeSession('aggregate', 'auto', 'sid-down')
  seed(s, 'aggregate', 'auto')
  await mount(t.ctx, dir, biliDirFor('http://127.0.0.1:9')) // port 9: connection refused
  const guards = await drive(t, s, dir, null, null, [[520000, 450000], [560000, 470000]])
  const last = guards.at(-1)
  assert.equal(last.ownership.state, 'unknown')
  assert.equal(last.ownership.reason, 'status-unreachable')
  assert.equal(last.verdict, 'open', 'behavioural fallback: P/L > 1 grows in sync')
  assert.equal(last.bail, 'compacted')
})

test('cold start: bili says open but fewer than 2 real samples → conservative, no compaction yet', async () => {
  const t = makeCtx()
  const dir = newDir('ccc-own-cold-')
  const s = makeSession('brand-new', 'm', 'sid-cold')
  seed(s, 'brand-new', 'm')
  await mount(t.ctx, dir, biliDirFor(origin))
  t.setUsage(600000, 500000)
  await firePreStep(t.ctx, s, { provider: 'brand-new', model: 'm' })
  const g = auditRows(dir).filter(r => r.kind === 'guard').at(-1)
  assert.equal(g.ownership.state, 'open')
  assert.equal(g.verdict, 'unknown')
  assert.equal(g.bail, 'cold-start')
  assert.equal(counts.engine, 0)
})

test('ownership cache: repeated checks within the window reuse the verdict; a route change is not served from the old cache', async () => {
  const t = makeCtx()
  const dir = newDir('ccc-own-cache-')
  const s = makeSession('relay-cache', 'm1', 'sid-cache')
  seed(s, 'relay-cache', 'm1')
  statusBySid.set('sid-cache', { body: { ok: true, model: 'm1', contextTokens: 50000, contextTokensAt: Date.now() - 1000 } })
  await mount(t.ctx, dir, biliDirFor(origin), { ownershipCacheMs: 60000 })
  const before = seenQueries.filter(q => q.includes('sid-cache')).length
  await drive(t, s, dir, null, null, [[400000, 600000], [410000, 610000]])
  const afterFirst = seenQueries.filter(q => q.includes('sid-cache')).length
  assert.equal(afterFirst - before, 1, 'one status request served both pre-steps')
  // Switch the same session to another model: bili's record is for m1, so the new route must be re-evaluated.
  s.setRoute = undefined
  s.requestHeader = () => ({ config: { provider: 'relay-cache', model: 'm2' }, tools: [] })
  t.setUsage(420000, 620000)
  await firePreStep(t.ctx, s, { provider: 'relay-cache', model: 'm2' })
  const afterSwitch = seenQueries.filter(q => q.includes('sid-cache')).length
  assert.equal(afterSwitch - before, 2, 'route change bypassed the cache')
  const g = auditRows(dir).filter(r => r.kind === 'guard').at(-1)
  assert.equal(g.ownership.state, 'open')
  assert.equal(g.ownership.reason, 'bili-handled-other-model')
})

test('backstop: an IM-style session whose pre-step never reaches the plugin is still compacted after settlement', async () => {
  const t = makeCtx()
  const dir = newDir('ccc-own-im-')
  const s = makeSession('im-relay', 'm', 'im-session-1')
  seed(s, 'im-relay', 'm')
  const agent = { session: s, options: { provider: 'im-relay', model: 'm' } }
  t.agents.set(s.id, agent)
  await mount(t.ctx, dir, biliDirFor(origin))
  // No pre-step at all: only committed assistant usage events.
  for (const [p, l] of [[520000, 450000], [560000, 470000]]) {
    t.setUsage(p, l)
    t.ctx.emit(scopeTarget({ id: s.id }, undefined), 'session/event', s, {
      type: 'assistant/message',
      data: { message: { source: { provider: 'im-relay', model: 'm' } }, usage: { inputTokens: p, outputTokens: 200 } },
    })
    await new Promise(r => setTimeout(r, 30))
  }
  const guards = auditRows(dir).filter(r => r.kind === 'guard')
  assert.ok(guards.length >= 1, 'backstop guard ran')
  assert.equal(guards.at(-1).bail, 'compacted')
  assert.equal(counts.engine, 1, 'compacted exactly once')
  assert.equal(t.calls.summary, 1)
})

test('re-entrancy: usage settlements emitted WHILE a compaction is running never start another compaction', async () => {
  const t = makeCtx()
  const dir = newDir('ccc-own-reent-')
  const s = makeSession('relay-reent', 'm', 'sid-reent')
  seed(s, 'relay-reent', 'm')
  const agent = { session: s, options: { provider: 'relay-reent', model: 'm' } }
  t.agents.set(s.id, agent)
  await mount(t.ctx, dir, biliDirFor(origin))
  // Make the summary stream settle a usage event for the same session mid-flight
  // (exactly what the real engine's own model call does).
  const origStream = t.ctx.get('llm').stream
  let midFlight = 0
  t.ctx.get('llm').stream = async function* (options) {
    midFlight++
    t.ctx.emit(scopeTarget({ id: s.id }, undefined), 'session/event', s, {
      type: 'assistant/message',
      data: { message: { source: { provider: 'relay-reent', model: 'm' } }, usage: { inputTokens: 4000, outputTokens: 100 } },
    })
    await new Promise(r => setTimeout(r, 20))
    yield { type: 'text-delta', index: 0, text: 'summary text' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  t.setUsage(520000, 450000)
  await firePreStep(t.ctx, s, { provider: 'relay-reent', model: 'm' })
  t.setUsage(560000, 470000)
  const decision = await firePreStep(t.ctx, s, { provider: 'relay-reent', model: 'm' })
  await new Promise(r => setTimeout(r, 120))
  t.ctx.get('llm').stream = origStream
  assert.equal(decision.kind, 'enter', 'decision preserved')
  assert.equal(midFlight, 1, 'one summary stream')
  assert.equal(counts.engine, 1, 'engine driven exactly once despite mid-flight settlement events')
  const rows = auditRows(dir)
  const compEnd = rows.filter(r => r.kind === 'guard' && r.bail === 'compacted')
  assert.equal(compEnd.length, 1, 'one compacted outcome')
  assert.equal(s._events.filter(e => e.type === 'compaction/end').length, 1)
  assert.equal(s.surface.replaceGeneration, 2, 'one checkpoint landed')
})

test('re-entrancy: a second pre-step while a compaction is in flight is skipped, not stacked', async () => {
  const t = makeCtx()
  const dir = newDir('ccc-own-overlap-')
  const s = makeSession('relay-overlap', 'm', 'sid-overlap')
  seed(s, 'relay-overlap', 'm')
  await mount(t.ctx, dir, biliDirFor(origin))
  const origStream = t.ctx.get('llm').stream
  let release
  const gate = new Promise(r => { release = r })
  t.ctx.get('llm').stream = async function* () {
    await gate
    yield { type: 'text-delta', index: 0, text: 'summary text' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  t.setUsage(520000, 450000)
  await firePreStep(t.ctx, s, { provider: 'relay-overlap', model: 'm' })
  t.setUsage(560000, 470000)
  const first = firePreStep(t.ctx, s, { provider: 'relay-overlap', model: 'm' })
  await new Promise(r => setTimeout(r, 60))
  // A concurrent agent/pre-step (e.g. the model-switch hook of another layer).
  const agent = { session: s, options: { provider: 'relay-overlap', model: 'm' } }
  const second = await t.ctx.waterfall(scopeTarget(agent, undefined), 'agent/pre-step',
    { agent, messages: [], turn: 1, step: 2, signal: new AbortController().signal, modelSelection: { provider: 'relay-overlap', model: 'm' } },
    async () => ({ kind: 'enter', messages: [] }))
  assert.equal(second.kind, 'enter')
  release()
  await first
  t.ctx.get('llm').stream = origStream
  assert.equal(counts.engine, 1, 'engine driven once; overlapping guard saw the lock')
  const rows = auditRows(dir).filter(r => r.kind === 'guard')
  assert.ok(rows.some(r => r.bail === 'already-compacting'), 'overlap was reported as already-compacting: ' + JSON.stringify(rows.map(r => r.bail)))
})
