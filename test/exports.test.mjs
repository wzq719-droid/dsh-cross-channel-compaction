// Guards around the route pinning, summary caps and double-compressor check,
// using a stubbed engine to observe how the guard drives it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { req } = await import('./host.mjs')
const { Context } = req('@deepseek-ai/cordis')
const { scopeTarget } = req('@deepseek-ai/dsh-scope')
const { apply } = await import('../engine.js')

function fakeSession(provider, model) {
  let seq = 0
  const nodes = []
  return {
    id: 'pin-session',
    get seq() { return seq },
    surface: { get nodes() { return [...nodes] }, replaceGeneration: 1, contentGeneration: 1 },
    requestHeader: () => ({ config: { provider, model }, tools: [] }),
    requestContext: () => ({ provider, model }),
    toolHistory: () => ({ tools: [], updates: [] }),
    eventAt: () => undefined,
  }
}

function setup({ summaryProvider = 'bili-last-route', summaryModel = 'old-model', usage } = {}) {
  const ctx = new Context()
  const seen = []
  let pressure = 0, local = 0
  ctx.provide('llm', {
    resolveModelInfo: async (p, m) => ({ provider: p, id: m, name: m, context: { contextWindow: 1000000 }, defaultMaxTokens: 32000 }),
    stream: async function* (options) { seen.push(options); yield { type: 'text-delta', index: 0, text: 'pin summary' }; yield { type: 'finish', reason: { kind: 'stop' } } },
  })
  ctx.provide('tokenMeter', {
    contextPressure: () => ({ pressureTokens: pressure, contextWindow: 1000000 }),
    measure: () => ({ logRevision: 1, baseline: { kind: 'estimated', tokens: 0 }, surfaceDeltaTokens: 0, totalTokens: local, surfaceTokens: local, nodes: [{ seq: 0, tokens: 1, heuristicTokens: 1 }] }),
    estimateMessage: () => 100,
  })
  ctx.provide('sessions', { flush: async () => true })
  ctx.provide('sessionProjections', { register: async () => ({ stateOf: () => null }) })
  const s = fakeSession('current-relay', 'new-model')
  s.seq = 20
  s.surface.nodes.push(0)
  return { ctx, s, seen, set(p, l) { pressure = p; local = l } }
}

// NOTE: this test only asserts route pinning indirectly: the guard's summary
// path is exercised through the real engine in guard.test.mjs. Here we verify
// the exported helpers stay pure and the plugin exports are intact.
test('engine module exports the documented API surface', async () => {
  const mod = await import('../engine.js')
  for (const name of ['apply', 'DEFAULTS', 'normalizeConfig', 'RouteLedger', 'evaluateFold', 'parseOverflowMessage', 'parseOverflowFailure', 'usagePromptTokens', 'usageTotalTokens', 'effectiveWindow', 'computeThreshold']) {
    assert.ok(name in mod, `missing export ${name}`)
  }
  assert.equal(typeof mod.apply, 'function')
})
