// Unit tests for the pure helpers of the auto-detecting guard (no host needed).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  usagePromptTokens, usageTotalTokens, parseOverflowMessage, parseOverflowFailure,
  effectiveWindow, computeThreshold, evaluateFold, RouteLedger, normalizeConfig,
} from '../engine.js'

test('usage buckets: prompt excludes output, total includes it', () => {
  const u = { inputTokens: 100, cacheReadTokens: 700, cacheWriteTokens: 50, outputTokens: 30 }
  assert.equal(usagePromptTokens(u), 850)
  assert.equal(usageTotalTokens(u), 880)
  assert.equal(usagePromptTokens(undefined), 0)
  assert.equal(usageTotalTokens({ inputTokens: 5 }), 5)
})

test('overflow wording: gateway "prompt is too long: N tokens > M maximum"', () => {
  const p = parseOverflowMessage('prompt is too long: 100001 tokens > 100000 maximum')
  assert.deepEqual(p, { requestedTokens: 100001, limitTokens: 100000 })
  const q = parseOverflowMessage('prompt is too long: 1,783,701 tokens > 1,048,576 maximum code=CONTEXT_WINDOW_EXCEEDED status=400')
  assert.deepEqual(q, { requestedTokens: 1783701, limitTokens: 1048576 })
})

test('overflow wording: escaped gateway JSON and embedded in a wrapper line', () => {
  const p = parseOverflowMessage('aggregate: workbuddy 上游失败: {"msg":"prompt is too long: 1061554 tokens \\u003e 1048576 maximum"}')
  assert.deepEqual(p, { requestedTokens: 1061554, limitTokens: 1048576 })
})

test('overflow wording: OpenAI/Anthropic style maximum context length', () => {
  assert.equal(parseOverflowMessage("This model's maximum context length is 131072 tokens. However, your messages resulted in 140000 tokens.").limitTokens, 131072)
  assert.equal(parseOverflowMessage('input length and `max_tokens` exceed context limit: 200000 + 8192 > 200000').limitTokens, 200000)
  assert.equal(parseOverflowMessage('prompt is too long: 12345 tokens > 10000 maximum').limitTokens, 10000)
})

test('overflow wording: only N present → requested parsed, limit null (caller uses N-1 conservatively)', () => {
  const p = parseOverflowMessage('prompt is too long: 123456 tokens')
  assert.equal(p.requestedTokens, 123456)
  assert.equal(p.limitTokens, null)
})

test('non-overflow errors are not classified as overflow', () => {
  assert.equal(parseOverflowMessage('rate limit exceeded, retry in 3s'), null)
  assert.equal(parseOverflowMessage('insufficient quota'), null)
  assert.equal(parseOverflowMessage(''), null)
  assert.equal(parseOverflowFailure({ code: 'RATE_LIMIT', message: '429 too many requests' }), null)
  assert.equal(parseOverflowFailure(undefined), null)
})

test('parseOverflowFailure honours canonical code and host predicate', () => {
  const a = parseOverflowFailure({ code: 'CONTEXT_WINDOW_EXCEEDED', message: 'prompt is too long: 100001 tokens > 100000 maximum' })
  assert.deepEqual(a, { overflow: true, requestedTokens: 100001, limitTokens: 100000 })
  const b = parseOverflowFailure({ code: 'INVALID_REQUEST', message: 'maximum context length is 8192 tokens' }, () => true)
  assert.equal(b.overflow, true)
  assert.equal(b.limitTokens, 8192)
  const c = parseOverflowFailure({ code: 'INVALID_REQUEST', message: 'bad tool schema' }, () => false)
  assert.equal(c, null)
})

test('effectiveWindow: override > min(declared, learned)', () => {
  assert.equal(effectiveWindow('aggregate', 'hy4flash-free', 960000, 100000, []), 100000)
  assert.equal(effectiveWindow('aggregate', 'auto', 1000000, null, []), 1000000)
  assert.equal(effectiveWindow('aggregate', 'hy4flash-free', 960000, 100000, [{ provider: 'aggregate', model: 'hy4flash-free', contextWindow: 50000 }]), 50000)
  assert.equal(effectiveWindow('x', 'm', undefined, 8000, []), 8000)
  assert.equal(effectiveWindow('x', 'm', undefined, undefined, []), null)
  // a learned cap above the declaration is ignored (declaration is the tighter known bound)
  assert.equal(effectiveWindow('x', 'm', 32000, 64000, []), 32000)
})

test('computeThreshold: min(ratio×W, W−reserve−headroom), safe on small windows', () => {
  // 1M window, 393216 output reserve, 65536 headroom → ratio 0.5 wins
  assert.equal(computeThreshold(1048576, 393216, { realUsageThresholdRatio: 0.5, headroomTokens: 65536 }), 524288)
  // 100k window with 64k output cap: output reserve capped at 50% → budget 50000-10000=40000 < ratio 50000
  assert.equal(computeThreshold(100000, 64000, { realUsageThresholdRatio: 0.5, headroomTokens: 65536 }), 40000)
  // 200k window: reserve capped to 100k, headroom capped 20k → budget 80k vs ratio 100k → 80k
  assert.equal(computeThreshold(200000, 393216, { realUsageThresholdRatio: 0.5, headroomTokens: 65536 }), 80000)
  // 32k window, 16k output cap: budget 16000-3200=12800 vs 16000 → 12800
  assert.equal(computeThreshold(32000, 16000, { realUsageThresholdRatio: 0.5, headroomTokens: 65536 }), 12800)
  // no reserve declared: ratio wins when budget larger
  assert.equal(computeThreshold(100000, 0, { realUsageThresholdRatio: 0.5, headroomTokens: 0 }), 50000)
  // absolute floor: never below 1
  assert.ok(computeThreshold(100, 99, { realUsageThresholdRatio: 0.5, headroomTokens: 65536 }) >= 1)
  assert.equal(computeThreshold(0, 100), null)
})

test('evaluateFold: bili-like lane is folded; WorkBuddy-like lane is open', () => {
  const cfg = { foldSignatureRatio: 0.85, foldHardRatio: 0.35, foldSlopeThreshold: 0.9, foldMinSamples: 2 }
  // bili folded: P/L ≈ 0.69, ΔP small while ΔL grows
  assert.equal(evaluateFold([{ prompt: 416590, local: 600000 }, { prompt: 431552, local: 627884 }], cfg), 'folded')
  // WorkBuddy: P/L 1.23 / 3.13 → open
  assert.equal(evaluateFold([{ prompt: 700000, local: 570000 }, { prompt: 714497, local: 581976 }], cfg), 'open')
  // tokenizer undercounts but grows in sync: P/L 0.7 both, ΔP/ΔL ≈ 0.7 < 0.9? borderline: slope 0.7 would be folded, so use 0.9+ growth
  assert.equal(evaluateFold([{ prompt: 70000, local: 100000 }, { prompt: 160000, local: 150000 }], cfg), 'open')
  // one low sample only → unknown (cold start)
  assert.equal(evaluateFold([{ prompt: 300000, local: 600000 }], cfg), 'unknown')
  // low both, local barely moved → ratio 0.5 (between hard and signature) with no growth → unknown, conservative
  assert.equal(evaluateFold([{ prompt: 300000, local: 600000 }, { prompt: 300100, local: 600050 }], cfg), 'unknown')
  // very low ratio (hard folded) with no local growth yet → folded immediately
  assert.equal(evaluateFold([{ prompt: 50000, local: 600000 }, { prompt: 50050, local: 600050 }], cfg), 'folded')
  // prompt decreased while local grew → folded
  assert.equal(evaluateFold([{ prompt: 500000, local: 700000 }, { prompt: 400000, local: 800000 }], cfg), 'folded')
  // recovers: after being folded, P starts tracking L → open
  assert.equal(evaluateFold([{ prompt: 100000, local: 600000 }, { prompt: 500000, local: 800000 }], cfg), 'open')
  // WorkBuddy-like live session: P/L 0.74→0.79 with P growing with L (slope ~1.8) → open, not folded
  const live = [{ prompt: 334375, local: 452577 }, { prompt: 337046, local: 452742 }, { prompt: 340313, local: 454817 }, { prompt: 370244, local: 468190 }]
  assert.equal(evaluateFold(live, cfg), 'open')
  // alqw-like: P/L 0.06-0.08 with P flat while L grows → folded
  const alqw = [{ prompt: 157863, local: 828746 }, { prompt: 161145, local: 831579 }, { prompt: 50513, local: 832004 }, { prompt: 57014, local: 835961 }, { prompt: 69527, local: 844833 }]
  assert.equal(evaluateFold(alqw, cfg), 'folded')
  // moderate undercount that grows slightly slower than local (slope 0.6) over a long window → folded
  assert.equal(evaluateFold([{ prompt: 500000, local: 800000 }, { prompt: 620000, local: 1000000 }], cfg), 'folded')
})

test('RouteLedger: overflow learns limit, success above stale cap invalidates it, persists numbers only', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ccc-ledger-'))
  const file = join(dir, 'routes.json')
  const ledger = new RouteLedger({ file, now: () => 1000 })
  assert.equal(ledger.noteOverflow('aggregate', 'hy4flash-free', { limitTokens: 100000 }), 100000)
  assert.equal(ledger.learnedWindow('aggregate', 'hy4flash-free'), 100000)
  // second, lower limit tightens
  assert.equal(ledger.noteOverflow('aggregate', 'hy4flash-free', { limitTokens: 90000 }), 90000)
  // only N known → N-1
  assert.equal(ledger.noteOverflow('acme', 'new-model', { requestedTokens: 50001, limitTokens: null }), 50000)
  // success below cap keeps it
  assert.equal(ledger.noteSuccess('aggregate', 'hy4flash-free', 80000, 82000, 2000), null)
  assert.equal(ledger.learnedWindow('aggregate', 'hy4flash-free'), 90000)
  // success above cap invalidates it
  assert.equal(ledger.noteSuccess('aggregate', 'hy4flash-free', 120000, 122000, 2000), 90000)
  assert.equal(ledger.learnedWindow('aggregate', 'hy4flash-free'), null)
  // persisted file holds only numeric fields
  const disk = JSON.parse(readFileSync(file, 'utf8'))
  const rec = disk.routes['aggregate/hy4flash-free']
  assert.equal(rec.learnedWindow, undefined)
  assert.equal(rec.maxSucceededTotal, 122000)
  for (const v of Object.values(rec)) assert.ok(['number', 'object', 'undefined'].includes(typeof v))
  // reload from disk gives same facts
  const again = new RouteLedger({ file })
  assert.equal(again.learnedWindow('aggregate', 'hy4flash-free'), null)
  assert.equal(again.learnedWindow('acme', 'new-model'), 50000)
})

test('RouteLedger: corrupt file starts fresh; samples record, dedupe and calibration', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ccc-ledger-'))
  const file = join(dir, 'routes.json')
  writeFileSync(file, '{not json', 'utf8')
  const ledger = new RouteLedger({ file, now: () => 42 })
  assert.equal(ledger.learnedWindow('a', 'b'), null)
  ledger.recordSample('a', 'b', 714497, 581976)
  ledger.recordSample('a', 'b', 714497, 581976) // duplicate collapsed
  assert.equal(ledger.samples('a', 'b').length, 1)
  ledger.recordSample('a', 'b', 720000, 590000)
  assert.equal(ledger.samples('a', 'b').length, 2)
  assert.ok(Math.abs(ledger.calibration('a', 'b') - 720000 / 590000) < 1e-9)
  ledger.resetSamples('a', 'b')
  assert.equal(ledger.samples('a', 'b').length, 0)
  assert.equal(ledger.calibration('a', 'b'), null)
  assert.ok(existsSync(file))
})

test('normalizeConfig: no built-in provider/model lists; legacy fields accepted as optional overrides', () => {
  const d = normalizeConfig({})
  assert.deepEqual(d.reservedProviders, [])
  assert.deepEqual(d.modelWindows, [])
  assert.equal(d.realUsageThresholdRatio, 0.5)
  assert.equal(d.absoluteTokenThreshold, 350000)
  assert.equal(d.foldMinSamples, 2)
  const legacy = normalizeConfig({ biliProviders: ['deepseek-account', 'MyReserved'], modelWindows: [{ provider: 'aggregate', model: 'hy4flash-free', contextWindow: 100000 }] })
  assert.deepEqual(legacy.reservedProviders, ['deepseek-account', 'myreserved'])
  assert.equal(legacy.modelWindows.length, 1)
  const explicit = normalizeConfig({ reservedProviders: ['foo'] })
  assert.deepEqual(explicit.reservedProviders, ['foo'])
  // legacy ratio alias still works
  assert.equal(normalizeConfig({ biliFoldingRatio: 0.8 }).foldSignatureRatio, 0.8)
})
