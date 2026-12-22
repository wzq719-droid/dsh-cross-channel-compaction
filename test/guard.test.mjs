// Guard behaviour tests for the auto-detecting engine: no provider/model names,
// real host Cordis + our apply() + a stub engine (we only assert the guard's
// decisions and the engine parameters). Run with Electron-as-Node.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { req } = await import('./host.mjs')
const { Context } = req('@deepseek-ai/cordis')
const { scopeTarget } = req('@deepseek-ai/dsh-scope')
const { apply } = await import('../engine.js')
// Count real engine drives by wrapping the built-in engine prototype once.
const BasicCompactionEngine = req('@deepseek-ai/dsh-compaction-basic').default
const counts = { engine: 0 }
const origCompactIfNeeded = BasicCompactionEngine.prototype.compactIfNeeded
BasicCompactionEngine.prototype.compactIfNeeded = function (...args) {
  counts.engine += 1
  return origCompactIfNeeded.apply(this, args)
}
const resetCounts = () => { counts.engine = 0 }

const WAIT = (ms) => new Promise(r => setTimeout(r, ms))

function makeSession(provider, model, id = 's1') {
  const events = []
  let seq = 0
  const nodes = []
  const s = {
    id,
    get seq() { return seq },
    surface: { get nodes() { return [...nodes] }, replaceGeneration: 1, contentGeneration: 1, systemNodes: [] },
    requestHeader: () => ({ config: { provider, model }, tools: [] }),
    requestContext: () => ({ provider, model }),
    toolHistory: () => ({ tools: [], updates: [] }),
    eventAt: (n) => events.find(e => e.seq === n) || { type: 'session/end-seed', seq: n, data: {}, time: 0 },
    deriveEventMessage(e) {
      if (e.type === 'system/message') return { id: 'sys', role: 'system', content: e.data.message.content, source: e.data.message.source }
      if (e.type === 'user/message') return { id: 'u' + e.seq, role: 'user', content: e.data.content, source: e.data.source }
      if (e.type === 'assistant/message') return { id: 'a' + e.seq, role: 'assistant', content: e.data.message.content, source: e.data.message.source }
      return null
    },
    _events: events,
    _nodes: nodes,
    setRoute(p, m) { this._provider = p; this._model = m },
    append(type, data, opts) {
      const ev = { type, data, seq: seq++, time: Date.now(), ...(opts || {}) }
      events.push(ev)
      if (opts?.surfaceOp === 'append') nodes.push(ev.seq)
      if (opts?.surfaceOp && typeof opts.surfaceOp === 'object' && opts.surfaceOp.op === 'replace') {
        const i = nodes.indexOf(opts.surfaceOp.startSeq)
        const j = nodes.indexOf(opts.surfaceOp.endSeq)
        // Replace the inclusive positional range (seqs may have gaps: an
        // earlier compaction checkpoint sits between original log seqs).
        if (i >= 0 && j >= i) nodes.splice(i, j - i + 1, ev.seq)
        s.surface.replaceGeneration += 1
      }
      return ev
    },
  }
  return s
}

// A fake ctx built on a real Cordis Context with stubbed services.
function makeCtx(opts = {}) {
  const ctx = new Context()
  const calls = { summary: 0, summaryOptions: [] }
  let pressure = opts.pressure ?? 0
  let localSurface = opts.localSurface ?? 0
  let declaredWindow = opts.declaredWindow ?? 1000000
  let defaultMaxTokens = opts.defaultMaxTokens ?? 65536
  ctx.provide('llm', {
    resolveModelInfo: async (provider, model) => ({ provider, id: model, name: model, context: { contextWindow: declaredWindow }, defaultMaxTokens }),
    stream: async function* (options) {
      calls.summary++
      calls.summaryOptions.push(options)
      yield { type: 'text-delta', index: 0, text: 'summary text' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  })
  ctx.provide('tokenMeter', {
    contextPressure: () => ({ pressureTokens: pressure, contextWindow: declaredWindow }),
    measure: (s) => ({
      logRevision: s.seq, baseline: { kind: 'estimated', tokens: 0 }, surfaceDeltaTokens: 0,
      totalTokens: localSurface, surfaceTokens: localSurface,
      nodes: s.surface.nodes.map(seq => ({ seq, tokens: 100, heuristicTokens: 100 })),
    }),
    estimateMessage: () => 150,
  })
  ctx.provide('sessions', { flush: async () => true })
  ctx.provide('sessionProjections', { register: async () => ({ stateOf: () => null }) })
  const agents = new Map()
  ctx.provide('agents', { get: (id) => agents.get(id) })
  return {
    ctx, calls, agents,
    setUsage(p, l) { pressure = p; localSurface = l },
    setDeclared(w, m) { declaredWindow = w; defaultMaxTokens = m },
    getPressure: () => pressure,
  }
}

function firePreStep(ctx, session, selection) {
  const agent = { session, options: { provider: selection.provider, model: selection.model } }
  return ctx.waterfall(scopeTarget(agent, undefined), 'agent/pre-step',
    { agent, messages: [], turn: 1, step: 1, signal: new AbortController().signal, modelSelection: selection },
    async () => ({ kind: 'enter', messages: [] }))
}

async function mount(ctx, cfg) {
  resetCounts()
  const dir = cfg.auditDir ?? mkdtempSync(join(tmpdir(), 'ccc-guard-'))
  // These tests exercise the behavioural-fingerprint fallback: a bili state
  // directory that exists but has no usable origin → ownership 'unknown'.
  // Ownership-driven verdicts (folded/open from bili's status endpoint) are
  // covered in ownership.test.mjs with a mock server.
  const biliDir = join(dir, 'bili-unknown')
  mkdirSync(biliDir, { recursive: true })
  writeFileSync(join(biliDir, 'proxy-origin'), JSON.stringify({ origin: 'unreachable' }), 'utf8')
  const fiber = ctx.plugin(apply, { auditDir: dir, headroomTokens: 0, maxTokens: 2048, biliStateDir: biliDir, ...cfg })
  await fiber.await()
  return { dir, fiber }
}

function auditRows(dir) {
  const f = join(dir, 'audit.jsonl')
  if (!existsSync(f)) return []
  return readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
}

// Add a real-shaped surface to a session: a system head plus `turns` user and
// assistant messages, each priced at `price` heuristic tokens by the fake meter.
function seed(s, provider, model, turns = 12, price = 100) {
  s.append('system/message', { turn: 1, step: 1, message: { id: 'sys', role: 'system', content: [{ type: 'text', text: 'You are helpful.' }], source: { kind: 'system-prompt' } } }, { surfaceOp: 'append' })
  for (let i = 0; i < turns; i++) {
    s.append('user/message', { id: 'u' + i, role: 'user', content: [{ type: 'text', text: `filler ${i} `.repeat(40) }], source: { kind: 'user' } }, { surfaceOp: 'append' })
    s.append('assistant/message', { turn: 1, step: i + 1, message: { id: 'a' + i, role: 'assistant', content: [{ type: 'text', text: `reply ${i}` }], source: { kind: 'model', provider, model } }, stream: [] }, { surfaceOp: 'append' })
  }
  s.append('turn/start', { turn: 1 })
  return s
}

test('unseen provider/model: cold start needs 2 samples, then compacts on real usage (no names configured)', async () => {
  const t = makeCtx()
  const { dir } = await mount(t.ctx, { realUsageThresholdRatio: 0.5 })
  const s = makeSession('brand-new-relay', 'mystery-model-7')
  seed(s, 'brand-new-relay', 'mystery-model-7')
  // Sample 1: 300k real usage / 400k local on a declared 1M window → 30% (not armed), but sample recorded
  t.setUsage(300000, 400000)
  await firePreStep(t.ctx, s, { provider: 'brand-new-relay', model: 'mystery-model-7' })
  assert.equal(counts.engine, 0, 'no compaction before cold start is satisfied')
  assert.equal(t.calls.summary, 0)
  // Sample 2: 520k real usage / 450k local → open + 52% ≥ 50% → compact
  t.setUsage(520000, 450000)
  const decision = await firePreStep(t.ctx, s, { provider: 'brand-new-relay', model: 'mystery-model-7' })
  assert.equal(decision.kind, 'enter', 'decision preserved')
  assert.equal(counts.engine, 1, 'engine driven once')
  assert.equal(t.calls.summary, 1, 'summary produced by guarded engine')
  const rows = auditRows(dir)
  const guard = rows.filter(r => r.kind === 'guard').at(-1)
  assert.equal(guard.bail, 'compacted', JSON.stringify(guard).slice(0, 600))
  assert.equal(guard.verdict, 'open')
  assert.equal(guard.route, 'brand-new-relay/mystery-model-7')
  assert.equal(guard.win, 1000000)
  // summary went to the CURRENT route, not any previous one
  assert.equal(t.calls.summaryOptions[0].provider, 'brand-new-relay')
  assert.equal(t.calls.summaryOptions[0].model, 'mystery-model-7')
  assert.equal(t.calls.summaryOptions[0].purpose, 'compaction')
})

test('bili-like lane (low P/L sustained + flat prompt) is never natively compacted', async () => {
  const t = makeCtx()
  const { dir } = await mount(t.ctx, { realUsageThresholdRatio: 0.5 })
  const s = makeSession('deepseek-account', 'deepseek-flash')
  t.setUsage(416590, 600000)
  await firePreStep(t.ctx, s, { provider: 'deepseek-account', model: 'deepseek-flash' })
  t.setUsage(431552, 627884)
  await firePreStep(t.ctx, s, { provider: 'deepseek-account', model: 'deepseek-flash' })
  assert.equal(counts.engine, 0)
  assert.equal(t.calls.summary, 0)
  const guard = auditRows(dir).filter(r => r.kind === 'guard').at(-1)
  assert.equal(guard.bail, 'folding-guard')
  assert.equal(guard.verdict, 'folded')
})

test('unfolded WorkBuddy-like lane with high P/L is open and compacts at ratio', async () => {
  const t = makeCtx()
  const { dir } = await mount(t.ctx, { realUsageThresholdRatio: 0.5 })
  const s = makeSession('aggregate', 'auto')
  seed(s, 'aggregate', 'auto')
  t.setUsage(520000, 300000)
  await firePreStep(t.ctx, s, { provider: 'aggregate', model: 'auto' })
  t.setUsage(714497, 581976)
  await firePreStep(t.ctx, s, { provider: 'aggregate', model: 'auto' })
  assert.equal(counts.engine, 1)
  const guard = auditRows(dir).filter(r => r.kind === 'guard').at(-1)
  assert.equal(guard.bail, 'compacted')
  assert.equal(guard.verdict, 'open')
})

test('tokenizer that undercounts but grows in sync is NOT mistaken for folded', async () => {
  const t = makeCtx()
  await mount(t.ctx, { realUsageThresholdRatio: 0.5 })
  const s = makeSession('relay-x', 'cheap-tokenizer')
  seed(s, 'relay-x', 'cheap-tokenizer')
  t.setUsage(200000, 400000)   // P/L 0.5
  await firePreStep(t.ctx, s, { provider: 'relay-x', model: 'cheap-tokenizer' })
  t.setUsage(600000, 800000)   // P/L 0.75, ΔP = 400k with ΔL = 400k → slope 1.0 → proportional → open, 60% → compact
  await firePreStep(t.ctx, s, { provider: 'relay-x', model: 'cheap-tokenizer' })
  assert.equal(counts.engine, 1, 'proportional growth treated as open lane')
})

test('overflow learns the real window; next pre-step compacts at 50% of the learned 100k instead of waiting for 1M', async () => {
  const t = makeCtx({ declaredWindow: 1000000, defaultMaxTokens: 64000 })
  const { dir } = await mount(t.ctx, { realUsageThresholdRatio: 0.5 })
  const s = makeSession('aggregate', 'hy4flash-free')
  seed(s, 'aggregate', 'hy4flash-free')
  const agent = { session: s, options: { provider: 'aggregate', model: 'hy4flash-free' } }
  // First overflow arrives before any pre-step sample: real limit 100000 learned from the message.
  const action = await t.ctx.waterfall(scopeTarget(agent, undefined), 'agent/request-error',
    { agent, turn: 1, step: 1, provider: 'aggregate', failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'prompt is too long: 100001 tokens > 100000 maximum' }, retryPolicy: undefined, signal: new AbortController().signal },
    async () => undefined)
  assert.deepEqual(action, { kind: 'retry' })
  const rows = auditRows(dir)
  assert.equal(rows.find(r => r.kind === 'overflow-learned').learnedWindow, 100000)
  const routes = JSON.parse(readFileSync(join(dir, 'routes.json'), 'utf8'))
  assert.equal(routes.routes['aggregate/hy4flash-free'].learnedWindow, 100000)
  // Now 2 samples at 55k on the declared 960k route: effective window 100k, threshold min(50k, 100k-50k-0)=50k → 55k arms
  t.setUsage(55000, 50000)
  await firePreStep(t.ctx, s, { provider: 'aggregate', model: 'hy4flash-free' })
  t.setUsage(56000, 51000)
  await firePreStep(t.ctx, s, { provider: 'aggregate', model: 'hy4flash-free' })
  assert.equal(counts.engine, 2, 'overflow recovery + learned-window pressure compaction')
  const guard = rows.concat(auditRows(dir)).filter(r => r.kind === 'guard').at(-1)
  assert.equal(guard.win, 100000)
  assert.equal(guard.learned, 100000)
})

test('success above a stale learned cap invalidates it (via session/event usage settlement)', async () => {
  const t = makeCtx({ declaredWindow: 1000000 })
  const { dir } = await mount(t.ctx, { realUsageThresholdRatio: 0.5 })
  const s = makeSession('aggregate', 'model-y')
  const agent = { session: s, options: { provider: 'aggregate', model: 'model-y' } }
  t.agents.set(s.id, agent)
  // Learn a stale 80000 cap from an overflow
  await t.ctx.waterfall(scopeTarget(agent, undefined), 'agent/request-error',
    { agent, turn: 1, step: 1, provider: 'aggregate', failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'prompt is too long: 80001 tokens > 80000 maximum' }, signal: new AbortController().signal },
    async () => undefined)
  assert.equal(JSON.parse(readFileSync(join(dir, 'routes.json'), 'utf8')).routes['aggregate/model-y'].learnedWindow, 80000)
  // Later a request succeeds with prompt 120000 + output 3000
  t.ctx.emit(scopeTarget({ id: s.id }, undefined), 'session/event', s, {
    type: 'assistant/message',
    data: { message: { source: { provider: 'aggregate', model: 'model-y' } }, usage: { inputTokens: 120000, outputTokens: 3000 } },
  })
  await WAIT(50)
  const routes = JSON.parse(readFileSync(join(dir, 'routes.json'), 'utf8'))
  assert.equal(routes.routes['aggregate/model-y'].learnedWindow, undefined, 'stale cap dropped')
  assert.equal(routes.routes['aggregate/model-y'].maxSucceededTotal, 123000)
  assert.ok(auditRows(dir).some(r => r.kind === 'cap-invalidated' && r.staleLimit === 80000))
})

test('route switch: previous route usage never reused; calibrated estimate used until new samples arrive', async () => {
  const t = makeCtx()
  await mount(t.ctx, { realUsageThresholdRatio: 0.5 })
  const s = makeSession('route-a', 'm')
  // Build a calibration on route-a (P/L = 2.0)
  t.setUsage(400000, 200000)
  await firePreStep(t.ctx, s, { provider: 'route-a', model: 'm' })
  t.setUsage(420000, 210000)
  await firePreStep(t.ctx, s, { provider: 'route-a', model: 'm' })
  const callsBefore = counts.engine
  // Switch to route-b which has no samples: header still says route-a, selection says route-b.
  // Local surface 300k, default calibration 1.0 → estimated 300k (<500k) → cold-start, not compacted.
  t.setUsage(420000, 300000)
  await firePreStep(t.ctx, s, { provider: 'route-b', model: 'n' })
  assert.equal(counts.engine, callsBefore, 'no compaction for new route before its own samples; route-a usage not reused')
  // Route-a's own state is unaffected
  assert.equal(counts.engine, callsBefore)
})

test('already-present native compaction (user turned bili off) → this plugin stands down', async () => {
  const t = makeCtx()
  await mount(t.ctx, { realUsageThresholdRatio: 0.5 })
  const s = makeSession('relay', 'm')
  const agent = { session: s, options: { provider: 'relay', model: 'm' }, ctx: { get: (name) => name === 'compaction' ? { compactIfNeeded() {} } : undefined } }
  t.setUsage(600000, 500000)
  await t.ctx.waterfall(scopeTarget(agent, undefined), 'agent/pre-step',
    { agent, messages: [], turn: 1, step: 1, signal: new AbortController().signal, modelSelection: { provider: 'relay', model: 'm' } },
    async () => ({ kind: 'enter', messages: [] }))
  t.setUsage(650000, 520000)
  await t.ctx.waterfall(scopeTarget(agent, undefined), 'agent/pre-step',
    { agent, messages: [], turn: 1, step: 1, signal: new AbortController().signal, modelSelection: { provider: 'relay', model: 'm' } },
    async () => ({ kind: 'enter', messages: [] }))
  assert.equal(counts.engine, 0)
  assert.equal(t.calls.summary, 0)
})

test('explicit reservedProviders exemption wins; no name-based exemption exists by default', async () => {
  const t = makeCtx()
  await mount(t.ctx, { reservedProviders: ['some-proxy'] })
  const a = makeSession('some-proxy', 'x', 'a')
  t.setUsage(600000, 500000)
  await firePreStep(t.ctx, a, { provider: 'some-proxy', model: 'x' })
  t.setUsage(650000, 520000)
  await firePreStep(t.ctx, a, { provider: 'some-proxy', model: 'x' })
  assert.equal(counts.engine, 0, 'reserved provider untouched')
  // a provider literally named deepseek-* is NOT auto-reserved without configuration
  const b = makeSession('deepseek-custom', 'y', 'b')
  seed(b, 'deepseek-custom', 'y')
  t.setUsage(600000, 500000)
  await firePreStep(t.ctx, b, { provider: 'deepseek-custom', model: 'y' })
  t.setUsage(650000, 520000)
  await firePreStep(t.ctx, b, { provider: 'deepseek-custom', model: 'y' })
  assert.equal(counts.engine, 1, 'deepseek-* is judged by behaviour only')
})

test('folded lane recovers automatically once prompt usage starts tracking local growth', async () => {
  const t = makeCtx()
  await mount(t.ctx, { realUsageThresholdRatio: 0.5 })
  const s = makeSession('relay', 'm')
  seed(s, 'relay', 'm')
  t.setUsage(300000, 500000)
  await firePreStep(t.ctx, s, { provider: 'relay', model: 'm' })
  t.setUsage(310000, 520000)
  await firePreStep(t.ctx, s, { provider: 'relay', model: 'm' })
  assert.equal(counts.engine, 0)
  // bili disabled: P jumps to track L
  t.setUsage(600000, 700000)
  await firePreStep(t.ctx, s, { provider: 'relay', model: 'm' })
  assert.equal(counts.engine, 1, 'native compaction resumes after fold ends')
})

test('engine error is contained: decision preserved, request not blocked', async () => {
  const t = makeCtx()
  // Make llm.stream throw
  const orig = t.ctx.get('llm').stream
  t.ctx.get('llm').stream = async function* () { throw new Error('upstream exploded') }
  const { dir } = await mount(t.ctx, { realUsageThresholdRatio: 0.5 })
  const s = makeSession('relay', 'm')
  seed(s, 'relay', 'm')
  t.setUsage(600000, 500000)
  await firePreStep(t.ctx, s, { provider: 'relay', model: 'm' })
  t.setUsage(650000, 520000)
  const beforeGen = s.surface.replaceGeneration
  const d = await firePreStep(t.ctx, s, { provider: 'relay', model: 'm' })
  assert.equal(d.kind, 'enter', 'step decision preserved even though summarization threw')
  assert.equal(counts.engine, 1, 'engine was driven once and its failure was contained')
  assert.equal(t.calls.summary, 0, 'no summary produced')
  assert.equal(s.surface.replaceGeneration, beforeGen, 'no checkpoint landed')
  const guard = auditRows(dir).filter(r => r.kind === 'guard').at(-1)
  assert.equal(guard.bail, 'compact-error')
  t.ctx.get('llm').stream = orig
})

test('partial-prefix fallback: whole-history overflow error in summary falls back to compactRegion', async () => {
  const t = makeCtx({ declaredWindow: 100000, defaultMaxTokens: 32000 })
  // Real-ish session with system + 20 small messages; tokenMeter prices each 100 tokens.
  const s = makeSession('relay', 'small-window')
  s.append('system/message', { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } }, { surfaceOp: 'append' })
  for (let i = 0; i < 20; i++) s.append('user/message', { role: 'user', content: [{ type: 'text', text: 'hi ' + i }] }, { surfaceOp: 'append' })
  s.append('turn/start', { turn: 1 })
  const agent = { session: s, options: { provider: 'relay', model: 'small-window' } }
  // First call (whole history) throws a simulated max-tokens; compactRegion is expected to be called after.
  let regionCalls = 0
  let first = true
  const origStream = t.ctx.get('llm').stream
  t.ctx.get('llm').stream = async function* (options) {
    t.calls.summary++
    t.calls.summaryOptions.push(options)
    if (first) { first = false; yield { type: 'finish', reason: { kind: 'max-tokens' } }; return }
    yield { type: 'text-delta', index: 0, text: 'short' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  // Track compactRegion invocations through a wrapped engine instance
  const dir = mkdtempSync(join(tmpdir(), 'ccc-partial-'))
  const fiber = t.ctx.plugin(apply, { auditDir: dir, headroomTokens: 0, maxTokens: 2048, summarySafetyMarginTokens: 100 })
  await fiber.await()
  const result = await t.ctx.waterfall(scopeTarget(agent, undefined), 'agent/request-error',
    { agent, turn: 1, step: 1, provider: 'relay', failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'prompt is too long: 100001 tokens > 100000 maximum' }, signal: new AbortController().signal },
    async () => undefined)
  const rows = auditRows(dir)
  assert.equal(t.calls.summary >= 2, true, 'summarizer retried on a smaller range: ' + JSON.stringify(rows.filter(r => r.kind === 'overflow-recovery')))
  assert.deepEqual(result, { kind: 'retry' })
  const rec = rows.find(r => r.kind === 'overflow-recovery' && r.ok === true)
  assert.ok(rec && rec.partial === true, 'recovered through partial prefix')
  t.ctx.get('llm').stream = origStream
})

// ---- v1.2.2 regressions: overflow / near-overflow blind spots ----
// Incident 2026-12-22 (session "爸爸的音乐搭子"): a 1.02M-token surface was
// switched onto routes bili does not fold. Cold-start conservatism let the
// over-window request through, and the overflow fallback compacted one prefix
// only — 26k tokens out of a 1M surface against a 100k window.

test('regression: a cold-start route already over its window compacts instead of waiting for samples', async () => {
  const t = makeCtx()
  const { dir } = await mount(t.ctx, { realUsageThresholdRatio: 0.5 })
  const s = makeSession('brand-new-relay', 'mystery-model-7')
  seed(s, 'brand-new-relay', 'mystery-model-7')
  // One sample only (still cold), but the predicted prompt fills the whole 1M window.
  t.setUsage(1050000, 1000000)
  const decision = await firePreStep(t.ctx, s, { provider: 'brand-new-relay', model: 'mystery-model-7' })
  assert.equal(decision.kind, 'enter', 'step decision preserved')
  assert.equal(counts.engine, 1, 'forced compaction ran despite the cold-start verdict')
  assert.equal(t.calls.summary, 1)
  const guard = auditRows(dir).filter(r => r.kind === 'guard').at(-1)
  assert.equal(guard.verdict, 'unknown', 'still a cold-start verdict')
  assert.equal(guard.bail, 'compacted')
  assert.equal(guard.forced, 'over-window')
  assert.equal(guard.armed, true)
})

test('regression: a cold-start route below its window stays conservative; a folded lane is never forced', async () => {
  const t = makeCtx()
  const { dir } = await mount(t.ctx, { realUsageThresholdRatio: 0.5 })
  const s = makeSession('brand-new-relay', 'm')
  seed(s, 'brand-new-relay', 'm')
  // 60% of the window with one sample: cold start, but there is still room.
  t.setUsage(600000, 500000)
  await firePreStep(t.ctx, s, { provider: 'brand-new-relay', model: 'm' })
  let guard = auditRows(dir).filter(r => r.kind === 'guard').at(-1)
  assert.equal(guard.bail, 'cold-start')
  assert.equal(counts.engine, 0)
  // A bili-folded lane reports a tiny prompt although the local surface is
  // over the window: the folding guard still wins and nothing is compacted.
  const folded = makeSession('bili-lane', 'deepseek-flash')
  seed(folded, 'bili-lane', 'deepseek-flash')
  t.setUsage(200000, 1500000)
  await firePreStep(t.ctx, folded, { provider: 'bili-lane', model: 'deepseek-flash' })
  t.setUsage(210000, 1600000)
  await firePreStep(t.ctx, folded, { provider: 'bili-lane', model: 'deepseek-flash' })
  guard = auditRows(dir).filter(r => r.kind === 'guard' && r.provider === 'bili-lane').at(-1)
  assert.equal(guard.bail, 'folding-guard', JSON.stringify(guard).slice(0, 400))
  assert.equal(counts.engine, 0, 'folded lane never forced')
})

test('regression: overflow recovery iterates partial prefixes until the surface is back inside the window', async () => {
  const t = makeCtx({ declaredWindow: 1000000, defaultMaxTokens: 64000 })
  const { dir } = await mount(t.ctx, { realUsageThresholdRatio: 0.5 })
  const s = makeSession('buddy', 'hy4flash-free')
  seed(s, 'buddy', 'hy4flash-free', 40) // 1 system head + 80 message nodes
  const agent = { session: s, options: { provider: 'buddy', model: 'hy4flash-free' } }
  const meter = t.ctx.get('tokenMeter')
  const origMeasure = meter.measure
  const perNode = 10000
  // Price every message like a big one, so the whole-history summary request
  // cannot fit the real 100k window and the engine falls back to prefixes.
  meter.estimateMessage = () => perNode
  meter.measure = (sess) => {
    const m = origMeasure(sess)
    const n = sess.surface.nodes.length
    return { ...m, totalTokens: n * perNode, surfaceTokens: n * perNode, nodes: m.nodes.map(x => ({ ...x, tokens: perNode, heuristicTokens: perNode })) }
  }
  // The upstream confirms the real window is 100k while the surface is 810k.
  const action = await t.ctx.waterfall(scopeTarget(agent, undefined), 'agent/request-error',
    { agent, turn: 1, step: 1, provider: 'buddy', failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'prompt is too long: 100001 tokens > 100000 maximum' }, signal: new AbortController().signal },
    async () => undefined)
  meter.measure = origMeasure
  assert.deepEqual(action, { kind: 'retry' })
  const rows = auditRows(dir)
  const rec = rows.find(r => r.kind === 'overflow-recovery' && r.ok === true)
  assert.ok(rec, 'recovery succeeded: ' + JSON.stringify(rows.filter(r => r.kind === 'overflow-recovery' || r.kind === 'partial-compact-failed')).slice(0, 700))
  assert.equal(rec.partial, true)
  assert.ok(rec.rounds > 1, 'compacted more than one prefix, got ' + rec.rounds)
  assert.ok(rec.shadowedTotal > 0)
  // Back inside the 100k window: the surface no longer exceeds it.
  const finalSurface = s.surface.nodes.length * perNode
  assert.ok(finalSurface <= 100000, `surface ${finalSurface} should fit the 100k window`)
  // Every round was its own legal compaction bracket.
  const starts = s._events.filter(e => e.type === 'compaction/start').length
  const ends = s._events.filter(e => e.type === 'compaction/end')
  assert.equal(starts, ends.length, 'brackets balanced')
  const clean = ends.filter(e => !e.data.error).length
  assert.equal(clean, rec.rounds, 'one clean transaction per round (plus the failed whole-history attempt)')
  assert.equal(s._events.filter(e => e.type === 'compaction/summary').length, rec.rounds)
  assert.equal(t.calls.summary, rec.rounds, 'one summary call per round; no wasted whole-history stream')
})

test('regression: partial prefix recovery reports failure when the first prefix cannot be summarized', async () => {
  const t = makeCtx({ declaredWindow: 1000000, defaultMaxTokens: 64000 })
  const { dir } = await mount(t.ctx, { realUsageThresholdRatio: 0.5 })
  const s = makeSession('buddy', 'hy4flash-free')
  seed(s, 'buddy', 'hy4flash-free', 40)
  const agent = { session: s, options: { provider: 'buddy', model: 'hy4flash-free' } }
  const meter = t.ctx.get('tokenMeter')
  const origMeasure = meter.measure
  const perNode = 10000
  meter.estimateMessage = () => perNode
  meter.measure = (sess) => {
    const m = origMeasure(sess)
    const n = sess.surface.nodes.length
    return { ...m, totalTokens: n * perNode, surfaceTokens: n * perNode, nodes: m.nodes.map(x => ({ ...x, tokens: perNode, heuristicTokens: perNode })) }
  }
  const origStream = t.ctx.get('llm').stream
  t.ctx.get('llm').stream = async function* () { throw new Error('upstream exploded') }
  const action = await t.ctx.waterfall(scopeTarget(agent, undefined), 'agent/request-error',
    { agent, turn: 1, step: 1, provider: 'buddy', failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'prompt is too long: 100001 tokens > 100000 maximum' }, signal: new AbortController().signal },
    async () => undefined)
  meter.measure = origMeasure
  t.ctx.get('llm').stream = origStream
  assert.equal(action, undefined, 'no retry when nothing shrank')
  const rows = auditRows(dir)
  const failed = rows.find(r => r.kind === 'overflow-recovery')
  assert.ok(failed && failed.ok === false, JSON.stringify(rows.filter(r => r.kind === 'overflow-recovery')).slice(0, 500))
  assert.ok(rows.some(r => r.kind === 'partial-compact-failed' && r.round === 1), 'the failing round is audited')
  assert.equal(s.surface.replaceGeneration, 1, 'no checkpoint landed')
  const starts = s._events.filter(e => e.type === 'compaction/start').length
  const ends = s._events.filter(e => e.type === 'compaction/end')
  assert.equal(starts, ends.length, 'failed brackets are still closed')
})



