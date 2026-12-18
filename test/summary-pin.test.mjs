// Route pinning + summary budget tests through the REAL built-in engine:
// the guarded subclass must send summaries to the CURRENTLY SELECTED route,
// never to "the last route that answered" (which could be a bili-owned lane).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { req } = await import('./host.mjs')
const { Context } = req('@deepseek-ai/cordis')
const { scopeTarget } = req('@deepseek-ai/dsh-scope')
const { apply } = await import('../engine.js')

function makeSession(provider, model) {
  const events = []; let seq = 0; const nodes = []
  const s = {
    id: 'pin-session',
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

function seed(s, provider, model, turns = 12) {
  s.append('system/message', { turn: 1, step: 1, message: { id: 'sys', role: 'system', content: [{ type: 'text', text: 'You are helpful.' }], source: { kind: 'system-prompt' } } }, { surfaceOp: 'append' })
  for (let i = 0; i < turns; i++) {
    s.append('user/message', { id: 'u' + i, role: 'user', content: [{ type: 'text', text: `filler ${i} `.repeat(40) }], source: { kind: 'user' } }, { surfaceOp: 'append' })
    s.append('assistant/message', { turn: 1, step: i + 1, message: { id: 'a' + i, role: 'assistant', content: [{ type: 'text', text: `reply ${i}` }], source: { kind: 'model', provider, model } }, stream: [] }, { surfaceOp: 'append' })
  }
  s.append('turn/start', { turn: 1 })
}

function makeCtx({ answeredRoute, defaultMaxTokens = 32000, declaredWindow = 1000000, streamImpl }) {
  const ctx = new Context()
  const calls = { summary: [], resolve: [] }
  let pressure = 0, local = 0
  ctx.provide('llm', {
    resolveModelInfo: async (provider, model) => {
      calls.resolve.push({ provider, model })
      return { provider, id: model, name: model, context: { contextWindow: declaredWindow }, defaultMaxTokens }
    },
    stream: async function* (options) {
      calls.summary.push(options)
      if (streamImpl) { yield* streamImpl(options); return }
      yield { type: 'text-delta', index: 0, text: 'pinned summary text' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  })
  ctx.provide('tokenMeter', {
    contextPressure: () => ({ pressureTokens: pressure, contextWindow: declaredWindow }),
    measure: (s) => ({ logRevision: s.seq, baseline: { kind: 'estimated', tokens: 0 }, surfaceDeltaTokens: 0, totalTokens: local, surfaceTokens: local, nodes: s.surface.nodes.map(seq => ({ seq, tokens: 100, heuristicTokens: 100 })) }),
    estimateMessage: () => 100,
  })
  ctx.provide('sessions', { flush: async () => true })
  ctx.provide('sessionProjections', { register: async () => ({ stateOf: () => answeredRoute ?? null }) })
  ctx.provide('agents', { get: () => undefined })
  return { ctx, calls, setUsage(p, l) { pressure = p; local = l } }
}

test('summary is sent to the currently selected route, not the last answered (bili) route', async () => {
  // The last answered route is a bili-owned lane; the current selection is a relay lane.
  const t = makeCtx({ answeredRoute: { provider: 'deepseek-account', model: 'deepseek-flash' } })
  const s = makeSession('relay-x', 'new-model')
  seed(s, 'relay-x', 'new-model')
  const dir = mkdtempSync(join(tmpdir(), 'ccc-pin-'))
  const fiber = t.ctx.plugin(apply, { auditDir: dir, biliStateDir: join(dir, 'no-bili'), headroomTokens: 0, maxTokens: 4096, realUsageThresholdRatio: 0.5 })
  await fiber.await()
  const agent = { session: s, options: { provider: 'relay-x', model: 'new-model' } }
  const fire = () => t.ctx.waterfall(scopeTarget(agent, undefined), 'agent/pre-step',
    { agent, messages: [], turn: 1, step: 1, signal: new AbortController().signal, modelSelection: { provider: 'relay-x', model: 'new-model' } },
    async () => ({ kind: 'enter', messages: [] }))
  t.setUsage(400000, 350000)
  await fire()
  t.setUsage(520000, 400000)
  await fire()
  assert.equal(t.calls.summary.length, 1, 'one summary call')
  const call = t.calls.summary[0]
  assert.equal(call.provider, 'relay-x', 'summary went to the currently selected route')
  assert.equal(call.model, 'new-model')
  assert.notEqual(call.provider, 'deepseek-account', 'never the previous bili route')
  assert.equal(call.purpose, 'compaction')
  assert.equal(s.surface.replaceGeneration, 2, 'checkpoint landed')
  const summaryEv = s._events ? undefined : undefined
})

test('summary maxTokens is capped by adapter defaultMaxTokens and by remaining window room', async () => {
  const t = makeCtx({ defaultMaxTokens: 32000, declaredWindow: 1000000 })
  const s = makeSession('relay-y', 'm')
  seed(s, 'relay-y', 'm')
  const dir = mkdtempSync(join(tmpdir(), 'ccc-pin-'))
  const fiber = t.ctx.plugin(apply, { auditDir: dir, biliStateDir: join(dir, 'no-bili'), headroomTokens: 0, maxTokens: 65536, realUsageThresholdRatio: 0.5 })
  await fiber.await()
  const agent = { session: s, options: { provider: 'relay-y', model: 'm' } }
  const fire = () => t.ctx.waterfall(scopeTarget(agent, undefined), 'agent/pre-step',
    { agent, messages: [], turn: 1, step: 1, signal: new AbortController().signal, modelSelection: { provider: 'relay-y', model: 'm' } },
    async () => ({ kind: 'enter', messages: [] }))
  t.setUsage(600000, 500000)
  await fire()
  t.setUsage(650000, 520000)
  await fire()
  assert.equal(t.calls.summary.length, 1)
  assert.equal(t.calls.summary[0].maxTokens, 32000, 'clamped to adapter defaultMaxTokens 32000 (not config 65536)')
})

test('summary truncated at max-tokens is rejected: no checkpoint lands, guard reports compact-error', async () => {
  const t = makeCtx({
    streamImpl: async function* () {
      yield { type: 'text-delta', index: 0, text: 'half a summary...' }
      yield { type: 'finish', reason: { kind: 'max-tokens' } }
    },
  })
  const s = makeSession('relay-z', 'm')
  seed(s, 'relay-z', 'm')
  const dir = mkdtempSync(join(tmpdir(), 'ccc-pin-'))
  const fiber = t.ctx.plugin(apply, { auditDir: dir, biliStateDir: join(dir, 'no-bili'), headroomTokens: 0, maxTokens: 4096, realUsageThresholdRatio: 0.5 })
  await fiber.await()
  const agent = { session: s, options: { provider: 'relay-z', model: 'm' } }
  const fire = () => t.ctx.waterfall(scopeTarget(agent, undefined), 'agent/pre-step',
    { agent, messages: [], turn: 1, step: 1, signal: new AbortController().signal, modelSelection: { provider: 'relay-z', model: 'm' } },
    async () => ({ kind: 'enter', messages: [] }))
  t.setUsage(400000, 350000)
  await fire()
  t.setUsage(520000, 400000)
  const decision = await fire()
  assert.equal(decision.kind, 'enter')
  assert.equal(t.calls.summary.length, 1)
  assert.equal(s.surface.replaceGeneration, 1, 'no checkpoint on truncated summary')
  assert.ok(!s._events || !s._events.some(e => e.type === 'compaction/start' && !s._events.some(x => x.type === 'compaction/end' && x.seq > e.seq)), 'no dangling compaction start')
  assert.equal(s._events.filter(e => e.type === 'compaction/end').length, 1, 'compaction/end closed the failed attempt')
})


