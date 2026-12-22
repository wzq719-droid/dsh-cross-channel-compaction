/**
 * Cross-channel compaction guard — route-aware, no model/provider lists.
 *
 * bili folds its lanes itself and rewrites every Web preset's compaction-basic
 * row to disabled:true. On a lane bili cannot see (WorkBuddy via Jet Hub,
 * aggregate, Raccoon, any custom provider) neither compressor runs and long
 * sessions die on upstream CONTEXT_WINDOW_EXCEEDED.
 *
 * This plugin mounts its own subclass of DSH's built-in BasicCompactionEngine
 * on its own fiber, separate from the preset's disabled one, and drives it only
 * when the route in front of it is safe to compact natively. It decides that
 * from evidence, never from provider/model names:
 *
 *   - Adapter declaration (`ctx.llm.resolveModelInfo`) gives a first window.
 *   - Real provider-reported usage vs DSH's local surface estimate gives a
 *     behavioural fold fingerprint: a lane that bili is folding reports a
 *     prompt far smaller than local history AND the reported prompt stops
 *     growing with local history. Such lanes are never native-compacted.
 *   - Upstream overflow errors teach the real window limit per route
 *     (`N tokens > M maximum` => M); a later success above a learned limit
 *     invalidates that stale limit.
 *   - A route is only driven after at least `foldMinSamples` real usage samples
 *     (cold-start is conservative), and summaries are always sent to the
 *     currently selected route, never to "the last route that answered".
 *
 * Failures are contained: the guard always returns next()'s decision. Every
 * decision lands in <home>/cross-channel-compaction/audit.jsonl and learned
 * route facts in <home>/cross-channel-compaction/routes.json (numbers only).
 */

import { createRequire } from 'node:module'
import { appendFileSync, mkdirSync, renameSync, statSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

// ---------------------------------------------------------------------------
// Host module resolution
//
// The built-in BasicCompactionEngine and its sibling packages live inside
// DSH's install tree (…/resources/app.asar/dsh/node_modules/@deepseek-ai/…),
// not in the desktop profile's node_modules and not in this plugin. The env
// anchors DSH_INSTALL_DIR / DSH_PROFILE_DIR are only injected into shell-tool
// child processes, so resolve through every anchor the host actually has.
// ---------------------------------------------------------------------------
function candidateInstallDirs(ctx) {
  const out = []
  const add = (p) => { if (typeof p === 'string' && p.length > 0) out.push(String(p)) }

  let pc
  try { pc = ctx.get('profileContext') } catch {}
  if (pc && typeof pc.installAnchor === 'string') add(dirname(pc.installAnchor))
  add(process.env.DSH_INSTALL_DIR)
  if (process.resourcesPath) {
    add(join(process.resourcesPath, 'app.asar', 'dsh'))
    add(join(process.resourcesPath, 'app', 'dsh'))
  }
  if (process.execPath) {
    const exeDir = dirname(process.execPath)
    add(join(exeDir, 'resources', 'app.asar', 'dsh'))
    add(join(exeDir, 'resources', 'app', 'dsh'))
    add(join(exeDir, '..', 'resources', 'app.asar', 'dsh'))
    add(join(exeDir, '..', '..', 'resources', 'app.asar', 'dsh'))
  }
  if (pc && typeof pc.dir === 'string') add(pc.dir)
  add(process.env.DSH_PROFILE_DIR)
  return [...new Set(out)]
}

function loadHostModules(ctx) {
  const attempts = []
  for (const base of candidateInstallDirs(ctx)) {
    try {
      const req = createRequire(join(base, 'package.json'))
      const resolved = req.resolve('@deepseek-ai/dsh-compaction-basic')
      const mod = req(resolved)
      const Engine = mod && (mod.default ?? mod.BasicCompactionEngine ?? mod)
      if (typeof Engine !== 'function') {
        attempts.push({ base, error: 'module has no engine export' })
        continue
      }
      let llm
      try { llm = req('@deepseek-ai/dsh-llm') } catch (error) {
        attempts.push({ base, error: 'dsh-llm: ' + String(error && error.message || error).slice(0, 140) })
        continue
      }
      let compaction
      try { compaction = req('@deepseek-ai/dsh-compaction') } catch {}
      return {
        Engine,
        BlockAssembler: llm.BlockAssembler,
        LlmError: llm.LlmError,
        CONTEXT_WINDOW_EXCEEDED_CODE: llm.CONTEXT_WINDOW_EXCEEDED_CODE ?? 'CONTEXT_WINDOW_EXCEEDED',
        isContextWindowExceededError: llm.isContextWindowExceededError,
        toolPairingBalancedBefore: compaction && compaction.toolPairingBalancedBefore,
        toolPairingBalancedAfter: compaction && compaction.toolPairingBalancedAfter,
        resolved,
        attempts,
      }
    } catch (error) {
      attempts.push({ base, error: String(error && error.message || error).slice(0, 180) })
    }
  }
  return { Engine: undefined, resolved: null, attempts }
}

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------
const toInt = (v) => {
  const n = Number(String(v ?? '').replace(/,/g, ''))
  return Number.isFinite(n) ? Math.floor(n) : null
}

/** Prompt-side tokens from a disjoint provider usage bucket. */
export function usagePromptTokens(usage) {
  if (!usage || typeof usage !== 'object') return 0
  const n = (v) => Number.isFinite(Number(v)) ? Number(v) : 0
  return n(usage.inputTokens) + n(usage.cacheReadTokens) + n(usage.cacheWriteTokens)
}

/** Prompt-side tokens plus generated output: a lower bound on window capacity once a request succeeds. */
export function usageTotalTokens(usage) {
  if (!usage || typeof usage !== 'object') return 0
  const out = Number.isFinite(Number(usage.outputTokens)) ? Number(usage.outputTokens) : 0
  return usagePromptTokens(usage) + out
}

/**
 * Parse an upstream context-overflow message. Returns null when the text is
 * not overflow-like. `limitTokens` is the real window limit when the provider
 * stated one; `requestedTokens` is the prompt size that was rejected.
 */
export function parseOverflowMessage(message) {
  if (typeof message !== 'string' || message.length === 0) return null
  const text = message.replace(/\\u003e/gi, '>').replace(/\\u003c/gi, '<')
  let requestedTokens = null
  let limitTokens = null
  for (const re of [
    /prompt\s+is\s+too\s+long[:\s]+([\d,]+)\s*tokens?\s*>\s*([\d,]+)\s*maximum/i,
    /([\d,]+)\s*tokens?\s*>\s*([\d,]+)\s*maximum/i,
  ]) {
    const m = re.exec(text)
    if (m) { requestedTokens = toInt(m[1]); limitTokens = toInt(m[2]); break }
  }
  if (limitTokens === null) {
    for (const re of [
      /maximum\s+(?:allowed\s+|supported\s+)?(?:context|prompt|input|model\s+context)[^\d]{0,24}([\d,]+)/i,
      /(?:maximum|max)\s+(?:allowed\s+|supported\s+)?context\s+(?:length|window)[^\d]{0,16}([\d,]+)/i,
      /(?:context|prompt)\s+(?:length|window)\s*(?:is|of|:|=)?\s*([\d,]+)/i,
      /([\d,]+)\s*(?:tokens?\s*)?(?:maximum|max)\s+(?:context|prompt|input)/i,
      /(?:exceeds?|overflows?|over)\s+(?:the\s+)?(?:model'?s?\s+)?(?:context|prompt)?\s*(?:limit|window|maximum)?\s*(?:of\s+)?[:=]?\s*([\d,]+)/i,
    ]) {
      const m = re.exec(text)
      if (m) { limitTokens = toInt(m[1]); break }
    }
  }
  const mentions = /prompt\s+is\s+too\s+long|context[_\s-](?:length|window)|maximum\s+context|too\s+(?:long|large)\s+for\s+(?:this|the)\s+model|exceed(?:s|ed)?\s+(?:the\s+)?(?:model'?s?\s+)?context/i.test(text)
  if (requestedTokens === null && limitTokens === null) {
    if (!mentions) return null
    const m = /\b(\d[\d,]*)\s*tokens?\b/i.exec(text)
    if (m) requestedTokens = toInt(m[1])
  }
  return { requestedTokens, limitTokens }
}

/**
 * Classify an agent/request-error failure as a context overflow and extract
 * any real limit it states. `hostSays` is an optional predicate (dsh-llm's
 * isContextWindowExceededError) applied to the failure message.
 */
export function parseOverflowFailure(failure, hostSays) {
  if (!failure || typeof failure !== 'object') return null
  const message = typeof failure.message === 'string' ? failure.message : ''
  const codeSays = failure.code === 'CONTEXT_WINDOW_EXCEEDED'
  let host = false
  if (typeof hostSays === 'function' && message.length > 0) {
    try { host = hostSays(message) === true } catch {}
  }
  const parsed = parseOverflowMessage(message)
  if (!codeSays && !host && !parsed) return null
  return { overflow: true, requestedTokens: parsed?.requestedTokens ?? null, limitTokens: parsed?.limitTokens ?? null }
}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v))

/**
 * Effective context window for a route.
 * Priority: explicit modelWindows override > min(adapter declared, learned limit)
 * (or whichever exists). Learned limits only come from real overflow/success.
 */
export function effectiveWindow(provider, model, declared, learned, overrides) {
  if (Array.isArray(overrides)) {
    let best
    for (const w of overrides) {
      if (!w || w.model !== model) continue
      if (w.provider && w.provider !== String(provider ?? '')) continue
      if (!best || w.provider) best = w
    }
    if (best && Number.isFinite(best.contextWindow) && best.contextWindow > 0) return best.contextWindow
  }
  const d = Number.isFinite(declared) && declared > 0 ? declared : null
  const l = Number.isFinite(learned) && learned > 0 ? learned : null
  if (d && l) return Math.min(d, l)
  return l ?? d ?? null
}

/**
 * Token budget at which to compact natively.
 * min(ratio × window, window − outputReserve − headroom), where the reserves
 * are capped for small windows so a large output cap cannot make the budget
 * non-positive. Always at least 1.
 */
export function computeThreshold(window, outputReserve, cfg = {}) {
  const c = { maxOutputReserveRatio: 0.5, maxHeadroomRatio: 0.1, ...cfg }
  if (!Number.isFinite(window) || window <= 0) return null
  const rawReserve = Number.isFinite(outputReserve) && outputReserve > 0 ? outputReserve : 0
  const reserve = Math.min(rawReserve, Math.floor(window * c.maxOutputReserveRatio))
  const headroom = Math.min(Math.max(0, Number(c.headroomTokens) || 0), Math.floor(window * c.maxHeadroomRatio))
  const byRatio = window * c.realUsageThresholdRatio
  const byBudget = window - reserve - headroom
  return Math.max(1, Math.floor(Math.min(byRatio, byBudget)))
}

/**
 * Behavioural fold verdict for one route.
 * samples: chronological [{ prompt, local }] real usage observations.
 * Returns 'unknown' | 'folded' | 'open'.
 *
 * A lane is 'folded' when the provider-reported prompt stays below
 * foldSignatureRatio of the local surface estimate AND either
 *   - the ratio is far below it (below foldHardRatio), or
 *   - across the samples, reported prompt grows much slower than local history
 *     (slope ΔP/ΔL below foldSlopeThreshold).
 * A lane that is merely tokenized differently reports a smaller prompt but
 * grows roughly in proportion (slope near 1); a healthy relay reports a prompt
 * that grows at least as fast as local history. When local history has not
 * moved enough to measure a slope yet, only the hard ratio decides; otherwise
 * the verdict is 'unknown' (the guard stays conservative and does not compact).
 */
export function evaluateFold(samples, cfg = {}) {
  const c = {
    foldSignatureRatio: 0.85, foldHardRatio: 0.35, foldSlopeThreshold: 0.9,
    foldMinSamples: 2, foldMinLocalGrowthTokens: 500, foldMinLocalGrowthRatio: 0.01, ...cfg,
  }
  const valid = (s) => s && Number.isFinite(s.prompt) && Number.isFinite(s.local) && s.local > 0 && s.prompt >= 0
  if (!Array.isArray(samples)) return 'unknown'
  const clean = samples.filter(valid)
  if (clean.length < Math.max(2, c.foldMinSamples)) return 'unknown'
  const last = clean[clean.length - 1]
  // Reference sample: the oldest recent sample that is far enough behind the
  // latest one in local-history size to measure how reported prompt grew.
  let refIdx = -1
  for (let i = clean.length - 2; i >= Math.max(0, clean.length - 8); i -= 1) {
    const s = clean[i]
    const dL = last.local - s.local
    if (dL >= Math.max(c.foldMinLocalGrowthTokens, s.local * c.foldMinLocalGrowthRatio)) { refIdx = i; break }
  }
  const window = refIdx >= 0 ? clean.slice(refIdx) : clean.slice(-2)
  const avgRatio = window.reduce((sum, s) => sum + s.prompt / s.local, 0) / window.length
  if (avgRatio < c.foldHardRatio) return 'folded'
  if (avgRatio >= c.foldSignatureRatio) return 'open'
  if (refIdx < 0) return 'unknown'
  const ref = clean[refIdx]
  const dP = last.prompt - ref.prompt
  const dL = last.local - ref.local
  if (dP < 0) return 'folded'
  return (dP / dL) < c.foldSlopeThreshold ? 'folded' : 'open'
}

const routeKey = (provider, model) => `${String(provider ?? '')}/${String(model ?? '')}`

function sanitizeRecord(rec) {
  const out = {}
  if (Number.isFinite(rec.learnedWindow) && rec.learnedWindow > 0) out.learnedWindow = Math.floor(rec.learnedWindow)
  if (Number.isFinite(rec.overflowCount)) out.overflowCount = Math.floor(rec.overflowCount)
  if (Number.isFinite(rec.maxSucceededTotal)) out.maxSucceededTotal = Math.floor(rec.maxSucceededTotal)
  if (Number.isFinite(rec.observedMaxOutput)) out.observedMaxOutput = Math.floor(rec.observedMaxOutput)
  if (Number.isFinite(rec.updatedAt)) out.updatedAt = Math.floor(rec.updatedAt)
  if (Number.isFinite(rec.invalidatedAt)) out.invalidatedAt = Math.floor(rec.invalidatedAt)
  if (Array.isArray(rec.samples)) {
    out.samples = rec.samples.filter(s => s && Number.isFinite(s.prompt) && Number.isFinite(s.local) && s.local > 0)
      .slice(-8).map(s => ({ t: Number.isFinite(s.t) ? Math.floor(s.t) : 0, prompt: Math.max(0, Math.floor(s.prompt)), local: Math.max(1, Math.floor(s.local)) }))
  }
  return out
}

/**
 * Per-route learned capability ledger. Persists numbers only (no prompts, no
 * credentials, no message content). A corrupt or missing file starts fresh.
 */
export class RouteLedger {
  constructor({ file = null, now = () => Date.now(), maxRoutes = 500 } = {}) {
    this.file = file
    this.now = now
    this.maxRoutes = maxRoutes
    this.routes = new Map()
    this.loaded = false
    this.broken = false
  }

  load() {
    if (this.loaded) return
    this.loaded = true
    if (!this.file) return
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8'))
      const routes = raw && typeof raw === 'object' && raw.routes && typeof raw.routes === 'object' ? raw.routes : {}
      for (const [key, rec] of Object.entries(routes)) {
        if (typeof key !== 'string' || !rec || typeof rec !== 'object') continue
        this.routes.set(key, sanitizeRecord(rec))
      }
    } catch { /* missing or corrupt: start fresh */ }
  }

  save() {
    if (!this.file || this.broken) return
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      const payload = { version: 1, updatedAt: this.now(), routes: Object.fromEntries(this.routes) }
      const tmp = `${this.file}.${process.pid}.tmp`
      writeFileSync(tmp, JSON.stringify(payload), 'utf8')
      renameSync(tmp, this.file)
    } catch { this.broken = true }
  }

  prune() {
    if (this.routes.size <= this.maxRoutes) return
    const entries = [...this.routes.entries()].sort((a, b) => (a[1].updatedAt ?? 0) - (b[1].updatedAt ?? 0))
    while (this.routes.size > this.maxRoutes && entries.length > 0) this.routes.delete(entries.shift()[0])
  }

  get(provider, model) {
    this.load()
    return this.routes.get(routeKey(provider, model))
  }

  touch(provider, model, updater) {
    this.load()
    const key = routeKey(provider, model)
    const prev = this.routes.get(key) || {}
    let next
    try { next = updater(prev) } catch { return prev }
    const merged = sanitizeRecord({ ...prev, ...next, updatedAt: this.now() })
    this.routes.set(key, merged)
    this.prune()
    this.save()
    return merged
  }

  learnedWindow(provider, model) {
    const rec = this.get(provider, model)
    return rec && Number.isFinite(rec.learnedWindow) && rec.learnedWindow > 0 ? rec.learnedWindow : null
  }

  /** Learn the real window from an overflow failure. Returns the learned limit or null. */
  noteOverflow(provider, model, parsed) {
    let limit = parsed?.limitTokens
    if (!(Number.isFinite(limit) && limit > 0)) {
      const req = parsed?.requestedTokens
      if (!(Number.isFinite(req) && req > 0)) return null
      limit = Math.max(1, req - 1) // N tokens were rejected => the window is below N
    }
    let learned = null
    this.touch(provider, model, (prev) => {
      const existing = Number.isFinite(prev.learnedWindow) && prev.learnedWindow > 0 ? prev.learnedWindow : null
      learned = existing ? Math.min(existing, limit) : limit
      return { learnedWindow: learned, overflowCount: (prev.overflowCount ?? 0) + 1 }
    })
    return learned
  }

  /** Record a successful request; invalidate a learned cap that this success disproves. */
  noteSuccess(provider, model, prompt, total, output) {
    let invalidated = null
    this.touch(provider, model, (prev) => {
      const next = {}
      const t = Math.max(Number.isFinite(total) ? total : 0, Number.isFinite(prompt) ? prompt : 0)
      if (t > (prev.maxSucceededTotal ?? 0)) next.maxSucceededTotal = Math.floor(t)
      if (Number.isFinite(output) && output > (prev.observedMaxOutput ?? 0)) next.observedMaxOutput = Math.floor(output)
      if (Number.isFinite(prev.learnedWindow) && t > prev.learnedWindow) {
        invalidated = prev.learnedWindow
        next.learnedWindow = undefined
        next.invalidatedAt = this.now()
      }
      return next
    })
    return invalidated
  }

  recordSample(provider, model, prompt, local) {
    if (!(Number.isFinite(prompt) && prompt >= 0 && Number.isFinite(local) && local > 0)) return
    const p = Math.floor(prompt)
    const l = Math.floor(local)
    this.touch(provider, model, (prev) => {
      const samples = Array.isArray(prev.samples) ? [...prev.samples] : []
      const last = samples[samples.length - 1]
      // A new sample only counts when something moved (new prompt size or
      // meaningful local growth). Repeated identical readings on an idle or
      // short session do not accumulate evidence.
      if (last && last.prompt === p && Math.abs(last.local - l) <= Math.max(8, l * 0.001)) return { samples }
      samples.push({ t: this.now(), prompt: p, local: l })
      return { samples: samples.slice(-8) }
    })
  }

  samples(provider, model) {
    const rec = this.get(provider, model)
    return rec && Array.isArray(rec.samples) ? rec.samples : []
  }

  resetSamples(provider, model) {
    this.touch(provider, model, () => ({ samples: [] }))
  }

  /** Calibration factor P/L from the latest real sample, or null. */
  calibration(provider, model) {
    const samples = this.samples(provider, model)
    const last = samples[samples.length - 1]
    if (!last || !(last.local > 0)) return null
    return clamp(last.prompt / last.local, 0.1, 10)
  }
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
export const DEFAULTS = {
  // Trigger: predicted real prompt >= ratio × effective window, OR >= absolute floor.
  realUsageThresholdRatio: 0.5,
  absoluteTokenThreshold: 350000,
  headroomTokens: 65536,
  maxTokens: 65536,
  retainRatio: 0.16,
  compactionRetries: 1,
  maxOverflowRetries: 0,
  summarizationProvider: '',
  summarizationModel: '',
  overflowRecovery: true,
  minSeqGap: 40,
  // Behavioural fold detection.
  foldSignatureRatio: 0.85,
  foldHardRatio: 0.35,
  foldSlopeThreshold: 0.9,
  foldMinSamples: 2,
  foldMinLocalGrowthTokens: 500,
  foldMinLocalGrowthRatio: 0.01,
  defaultCalibration: 1.0,
  // Overflow recovery keeps compacting earlier prefixes until the surface is
  // back inside the window (or no prefix fits / a round fails).
  partialMaxRounds: 16,
  // Budget safety caps for small windows.
  maxOutputReserveRatio: 0.5,
  maxHeadroomRatio: 0.1,
  summarySafetyMarginTokens: 2048,
  // Optional explicit overrides. Both default to empty: nothing here is needed.
  modelWindows: [],
  reservedProviders: [],
  // Diagnosis.
  audit: true,
  auditDir: undefined,
  learnedRoutesFile: undefined,
  resolveTimeoutMs: 3000,
  ownershipCacheMs: 5000,
  // How much older than the session's latest settled assistant message bili's
  // contextTokensAt stamp may be and still count as "bili handled that turn".
  biliSettleToleranceMs: 60000,
  biliStateDir: undefined,
}

function num(v, fallback, { min = 0, max = Infinity, integer = false } = {}) {
  const n = Number(v)
  if (!Number.isFinite(n)) return fallback
  let out = Math.max(min, Math.min(max, n))
  if (integer) out = Math.floor(out)
  return out
}

export function normalizeConfig(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const cfg = { ...DEFAULTS, ...input }
  cfg.realUsageThresholdRatio = num(cfg.realUsageThresholdRatio, 0.5, { min: 0.05, max: 0.95 })
  cfg.absoluteTokenThreshold = num(cfg.absoluteTokenThreshold, 350000, { min: 0, integer: true })
  cfg.headroomTokens = num(cfg.headroomTokens, 65536, { min: 0, integer: true })
  cfg.maxTokens = num(cfg.maxTokens, 65536, { min: 1, integer: true })
  cfg.retainRatio = num(cfg.retainRatio, 0.16, { min: 0.01, max: 0.9 })
  cfg.compactionRetries = num(cfg.compactionRetries, 1, { min: 0, integer: true })
  cfg.maxOverflowRetries = num(cfg.maxOverflowRetries, 0, { min: 0, integer: true })
  cfg.minSeqGap = num(cfg.minSeqGap, 40, { min: 0, integer: true })
  cfg.overflowRecovery = cfg.overflowRecovery !== false
  cfg.foldSignatureRatio = num(input.foldSignatureRatio ?? input.biliFoldingRatio ?? DEFAULTS.foldSignatureRatio, 0.85, { min: 0.1, max: 1 })
  cfg.foldHardRatio = num(cfg.foldHardRatio, 0.35, { min: 0.05, max: 1 })
  if (cfg.foldHardRatio > cfg.foldSignatureRatio) cfg.foldHardRatio = cfg.foldSignatureRatio
  cfg.foldSlopeThreshold = num(cfg.foldSlopeThreshold, 0.9, { min: 0, max: 2 })
  cfg.foldMinSamples = num(cfg.foldMinSamples, 2, { min: 2, max: 8, integer: true })
  cfg.foldMinLocalGrowthTokens = num(cfg.foldMinLocalGrowthTokens, 500, { min: 0, integer: true })
  cfg.foldMinLocalGrowthRatio = num(cfg.foldMinLocalGrowthRatio, 0.01, { min: 0, max: 1 })
  cfg.defaultCalibration = num(cfg.defaultCalibration, 1.0, { min: 0.1, max: 10 })
  cfg.partialMaxRounds = num(cfg.partialMaxRounds, 16, { min: 1, max: 64, integer: true })
  cfg.maxOutputReserveRatio = num(cfg.maxOutputReserveRatio, 0.5, { min: 0.05, max: 0.95 })
  cfg.maxHeadroomRatio = num(cfg.maxHeadroomRatio, 0.1, { min: 0, max: 0.5 })
  cfg.summarySafetyMarginTokens = num(cfg.summarySafetyMarginTokens, 2048, { min: 0, integer: true })
  cfg.resolveTimeoutMs = num(cfg.resolveTimeoutMs, 3000, { min: 100, max: 60000, integer: true })
  cfg.ownershipCacheMs = num(cfg.ownershipCacheMs, 5000, { min: 0, max: 600000, integer: true })
  cfg.biliSettleToleranceMs = num(cfg.biliSettleToleranceMs, 60000, { min: 0, max: 3600000, integer: true })
  if (!Array.isArray(cfg.modelWindows)) cfg.modelWindows = []
  cfg.modelWindows = cfg.modelWindows.filter(w => w && typeof w === 'object'
    && typeof w.model === 'string' && Number.isFinite(Number(w.contextWindow)) && Number(w.contextWindow) > 0)
    .map(w => ({ provider: String(w.provider ?? ''), model: w.model, contextWindow: Number(w.contextWindow) }))
  // Optional explicit exemptions. Legacy biliProviders is accepted as an alias
  // only when the caller supplied it; nothing is reserved by default.
  const reserved = []
  if (Array.isArray(input.reservedProviders)) reserved.push(...input.reservedProviders)
  if (Array.isArray(input.biliProviders)) reserved.push(...input.biliProviders)
  cfg.reservedProviders = [...new Set(reserved.map(p => String(p).trim().toLowerCase()).filter(p => p.length > 0))]
  cfg.audit = cfg.audit !== false
  return cfg
}

function resolveStateDir(ctx, cfg) {
  if (typeof cfg.auditDir === 'string' && cfg.auditDir.length > 0) return cfg.auditDir
  let home
  try {
    const pc = ctx.get('profileContext')
    if (pc && typeof pc.home === 'string') home = pc.home
  } catch {}
  if (!home) home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, 'cross-channel-compaction')
}

function makeAudit(ctx, cfg) {
  const dir = resolveStateDir(ctx, cfg)
  const file = join(dir, 'audit.jsonl')
  let broken = false
  const write = (kind, data) => {
    if (!cfg.audit || broken) return
    let line
    try { line = JSON.stringify({ t: new Date().toISOString(), ...data, kind }) + '\n' } catch { return }
    try {
      mkdirSync(dir, { recursive: true })
      try { if (statSync(file).size > 4 * 1024 * 1024) renameSync(file, file + '.' + Date.now() + '.old') } catch {}
      appendFileSync(file, line, 'utf8')
    } catch { broken = true }
  }
  return { write, file, dir }
}

const SUMMARY_OPEN_TAG = '<compacted-summary>'
const SUMMARY_CLOSE_TAG = '</compacted-summary>'
const COMPACTION_INSTRUCTION = [
  'You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.',
  '',
  'Include:',
  '- Current progress and key decisions made',
  '- Important context, constraints, or user preferences',
  '- What remains to be done (clear next steps)',
  '- Any critical data, examples, or references needed to continue',
  '',
  'Be concise, structured, and focused on helping the next LLM seamlessly continue the work.',
  '',
  '- Output only the checkpoint text: do not call any tool.',
  `- If the conversation contains an earlier ${SUMMARY_OPEN_TAG} block, preserve facts that are still true and merge newer information into this summary instead of copying it forward.`,
  '',
].join('\n')

function errorMessage(error) {
  return error instanceof Error ? (error.stack || error.message) : String(error)
}

function withTimeout(promise, ms) {
  let timer
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), ms) })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------
export function apply(ctx, rawConfig = {}) {
  const cfg = normalizeConfig(rawConfig)
  const audit = makeAudit(ctx, cfg)
  const log = (level, msg) => {
    try { ctx.logger?.[level]?.(msg) } catch {}
    audit.write('log', { level, msg })
  }
  const routesFile = typeof cfg.learnedRoutesFile === 'string' && cfg.learnedRoutesFile.length > 0
    ? cfg.learnedRoutesFile
    : join(audit.dir, 'routes.json')
  const ledger = new RouteLedger({ file: routesFile })

  const state = new WeakMap()      // per-session guard state
  const traceState = new WeakMap() // per-session trace throttle
  const seenPreStep = new WeakSet()
  const reservedLogged = new WeakSet()
  const summaryTargets = new WeakMap() // session -> { provider, model } for our own summarize()
  const ownershipCache = new WeakMap() // session -> { key, at, value }
  const compacting = new WeakSet()     // sessions with a compaction transaction in flight
  const summarizing = new WeakSet()    // sessions whose own summary call is streaming
  let disposed = false

  // The context handed to apply() is the plugin's child scope; services that
  // other plugins provide live on the application root (ctx[Context.root]).
  // Reading through the child only sees services visible to this plugin, so
  // prefer the root when the child does not know a service. The context brand
  // is a global symbol, so this works across Cordis copies without importing it.
  const ROOT = (() => { try { return ctx[Symbol.for('cordis.root')] } catch { return undefined } })()
  const getService = (name) => {
    try { const v = ctx.get(name); if (v !== undefined && v !== null) return v } catch {}
    try { return ROOT && ROOT !== ctx ? ROOT.get(name) : undefined } catch { return undefined }
  }
  // For service names that may be scoped (only 'compaction' so far): read from
  // the root, because ctx.get() would see this plugin's private isolated copy.
  const getRootService = (name) => {
    try { return ROOT ? ROOT.get(name) : ctx.get(name) } catch { try { return ctx.get(name) } catch { return undefined } }
  }

  const loaded = loadHostModules(ctx)
  let profileInfo = null
  try {
    const pc = ctx.get('profileContext')
    if (pc) profileInfo = { name: pc.name, dir: pc.dir, home: pc.home, installAnchor: pc.installAnchor }
  } catch {}
  audit.write('apply', {
    pid: process.pid,
    plugin: 'cross-channel-compaction',
    auditFile: audit.file,
    routesFile,
    engine: loaded.Engine ? { resolved: loaded.resolved } : { attempts: loaded.attempts },
    profileContext: profileInfo,
    execPath: process.execPath,
    resourcesPath: process.resourcesPath ?? null,
    thresholds: {
      ratio: cfg.realUsageThresholdRatio,
      absolute: cfg.absoluteTokenThreshold,
      foldSignatureRatio: cfg.foldSignatureRatio,
      foldHardRatio: cfg.foldHardRatio,
      foldSlopeThreshold: cfg.foldSlopeThreshold,
      foldMinSamples: cfg.foldMinSamples,
      biliSettleToleranceMs: cfg.biliSettleToleranceMs,
      ownershipCacheMs: cfg.ownershipCacheMs,
      biliStateDir: cfg.biliStateDir ?? null,
      reservedProviders: cfg.reservedProviders,
      modelWindows: cfg.modelWindows.length,
    },
  })

  const isReserved = (provider) => cfg.reservedProviders.includes(String(provider ?? '').toLowerCase())

  const traceGuard = (session, provider, model, bail, extra = {}) => {
    try {
      const now = Date.now()
      const prev = traceState.get(session) || { key: '', at: 0 }
      const key = [provider, model, bail, extra.verdict ?? '', extra.armed ? 1 : 0,
        Math.floor((Number(extra.used) || 0) / 5000), Math.floor((Number(extra.seq) || 0) / 200)].join('|')
      if (prev.key === key && now - prev.at < 30000) return
      prev.key = key
      prev.at = now
      traceState.set(session, prev)
      audit.write('guard', { sid: session.id, provider, model, bail, ...extra })
    } catch {}
  }

  // ---- adapter capability (declared window / output default) ----
  const infoCache = new Map()
  const infoLastGood = new Map()
  const resolveInfo = async (provider, model, signal) => {
    const key = routeKey(provider, model)
    const cached = infoCache.get(key)
    if (cached && Date.now() - cached.at < 5 * 60 * 1000) return cached.info
    const llm = getService('llm')
    if (!llm || typeof llm.resolveModelInfo !== 'function') return infoLastGood.get(key)
    try {
      const info = await withTimeout(Promise.resolve(llm.resolveModelInfo(provider, model, signal)), cfg.resolveTimeoutMs)
      infoCache.set(key, { info, at: Date.now() })
      if (info) infoLastGood.set(key, info)
      return info
    } catch {
      return infoLastGood.get(key)
    }
  }

  // ---- native compaction already active elsewhere? (avoid double compressors) ----
  // Cordis hands out a fresh proxy for every ctx.get(), so reference equality
  // never holds. Our own engine instance is marked once mounted; any OTHER
  // compaction service visible through the agent scope means native compaction
  // is already provided elsewhere and this plugin must stand down.
  let ownEngineToken
  const hasNativeCompaction = (agent) => {
    const isOwn = (svc) => svc === engine || svc === ownEngineToken || (svc && svc.__crossChannelCompactionOwn === true)
    try {
      const presets = getService('agentPresets')
      if (presets && typeof presets.serviceFor === 'function') {
        const svc = presets.serviceFor(agent, 'compaction')
        if (svc && !isOwn(svc)) return true
      }
    } catch {}
    try {
      const direct = agent && agent.ctx && typeof agent.ctx.get === 'function' ? agent.ctx.get('compaction') : undefined
      if (direct && !isOwn(direct)) return true
    } catch {}
    // A native engine provided elsewhere normally lives on the root. Note:
    // after a hot reload the previous instance's engine may still sit there
    // and is marked as ours; Cordis may hand out a fresh proxy per get(), so
    // the marker (not reference equality) is what identifies it.
    try {
      const rootSvc = getRootService('compaction')
      if (rootSvc && !isOwn(rootSvc)) return true
    } catch {}
    return false
  }

  // ---- engine: subclass the built-in engine and force summaries onto the current route ----
  let engine
  let engineStarted
  const summarizeForCurrentRoute = async (input, agent, signal) => {
    const session = agent.session
    const target = summaryTargets.get(session)
      ?? (() => { const c = session.requestHeader()?.config; return c ? { provider: c.provider, model: c.model } : undefined })()
    if (!target || !target.provider || !target.model) throw new Error('no current route available for summarization')
    if (isReserved(target.provider)) throw new Error(`refusing to summarize on reserved route ${target.provider}`)
    const info = await resolveInfo(target.provider, target.model, signal)
    const win = effectiveWindow(target.provider, target.model, info?.context?.contextWindow, ledger.learnedWindow(target.provider, target.model), cfg.modelWindows)
    let cap = cfg.maxTokens
    const adapterCap = Number.isFinite(info?.defaultMaxTokens) && info.defaultMaxTokens > 0 ? info.defaultMaxTokens : null
    if (adapterCap) cap = Math.min(cap, adapterCap)
    let inputEstimate = 0
    try {
      const meter = getService('tokenMeter')
      if (meter && typeof meter.estimateMessage === 'function') {
        for (const m of input.messages || []) inputEstimate += Number(meter.estimateMessage(m)) || 0
      }
    } catch {}
    if (win) {
      const room = Math.floor(win - inputEstimate - cfg.summarySafetyMarginTokens)
      if (room < 64) throw new Error(`no room for a summary within ${win}-token window (input ~${inputEstimate})`)
      cap = Math.min(cap, room)
    }
    cap = Math.max(64, Math.floor(cap))
    const assembler = new loaded.BlockAssembler()
    const messages = [...(input.messages || []), Object.freeze({ role: 'user', content: Object.freeze([Object.freeze({ type: 'text', text: COMPACTION_INSTRUCTION })]) })]
    const options = {
      provider: target.provider,
      model: target.model,
      messages,
      toolHistory: session.toolHistory(),
      ...(input.tools === undefined ? {} : { tools: [...input.tools] }),
      maxTokens: cap,
      sessionId: session.id,
      purpose: 'compaction',
      ...(signal === undefined ? {} : { signal }),
    }
    const llm = getService('llm')
    if (!llm || typeof llm.stream !== 'function') throw new Error('llm service unavailable for summarization')
    // The summary call is a model call of its own: its usage settlement must
    // not be mistaken for a turn of the conversation (evidence sample, success
    // that invalidates a learned cap, or a backstop trigger).
    summarizing.add(session)
    try {
      for await (const chunk of llm.stream(options)) assembler.push(chunk)
    } finally { summarizing.delete(session) }
    const finish = assembler.finish
    if (!finish) throw new Error('summarization stream ended without a finish chunk')
    if (finish.kind === 'error' || finish.kind === 'aborted') throw loaded.LlmError.fromFailure(finish.failure)
    if (finish.kind === 'max-tokens') {
      const error = new Error('summarization truncated at the token cap (incomplete checkpoint)')
      error.code = 'MAX_TOKENS'
      throw error
    }
    const rawOutput = assembler.blocks()
    if (rawOutput.some(b => b && b.type === 'image')) throw new loaded.LlmError('compaction summary cannot contain image output', 'UNSUPPORTED_CONTENT')
    const summary = rawOutput.filter(b => b && b.type === 'text')
    if (!summary.some(b => typeof b.text === 'string' && b.text.trim().length > 0)) throw new Error('summarization produced no text summary content')
    return {
      summary,
      rawOutput,
      llmStreamCall: true,
      provider: target.provider,
      model: target.model,
      maxTokens: cap,
      ...(assembler.usage === undefined ? {} : { usage: assembler.usage }),
    }
  }

  const getEngine = async () => {
    if (engine) return engine
    if (!loaded.Engine || engineStarted) return undefined
    // Never mount when a FOREIGN native engine is present: it owns compaction.
    // A marked engine at the root is a lingering orphan from a previous
    // instance of THIS plugin (pre-isolation builds); ignore it and mount our
    // own in the private scope below.
    try {
      const rs = getRootService('compaction')
      if (rs && rs.__crossChannelCompactionOwn !== true) return undefined
    } catch {}
    // Mount our engine in a PRIVATE 'compaction' scope (ctx.isolate). The
    // service name 'compaction' is app-wide; mounting at the root would (a)
    // collide with a native compaction engine provided by another plugin and
    // (b) after a hot reload collide with the engine an earlier instance of
    // this plugin left behind ("service compaction has been registered").
    // Isolating means our engine never shadows anyone else's and is never
    // shadowed by a lingering orphan; hasNativeCompaction() keeps standing
    // down when a FOREIGN native engine is present at the root.
    engineStarted = true
    try {
      const GuardedEngine = class CrossChannelGuardedCompactionEngine extends loaded.Engine {
        async summarize(input, agent, signal) {
          return summarizeForCurrentRoute(input, agent, signal)
        }
      }
      Object.defineProperty(GuardedEngine, 'name', { value: 'CrossChannelGuardedCompactionEngine' })
      const scope = typeof ctx.isolate === 'function' ? ctx.isolate('compaction') : ctx
      const fiber = scope.plugin(GuardedEngine, {
        thresholdRatio: cfg.realUsageThresholdRatio,
        headroomTokens: cfg.headroomTokens,
        maxTokens: cfg.maxTokens,
        retainRatio: cfg.retainRatio,
        compactionRetries: cfg.compactionRetries,
        maxOverflowRetries: cfg.maxOverflowRetries,
        summarizationProvider: cfg.summarizationProvider,
        summarizationModel: cfg.summarizationModel,
        // Driven only by the guard below; never self-triggers.
        auto: false,
      })
      await fiber.await()
      const mounted = fiber.ctx?.compaction
      if (!mounted) throw new Error('engine fiber started but did not provide ctx.compaction')
      engine = mounted
      // Mark the raw instance so every proxy handed out later can be recognised
      // as ours (Cordis creates a new proxy per ctx.get()).
      try { ownEngineToken = engine; engine.__crossChannelCompactionOwn = true } catch {}
      audit.write('engine', { ok: true, ctor: loaded.Engine.name, guarded: 'CrossChannelGuardedCompactionEngine', resolved: loaded.resolved })
      log('info', 'cross-channel-compaction: native engine mounted (auto:false, guarded, summaries pinned to current route)')
      return engine
    } catch (error) {
      audit.write('engine', { ok: false, error: errorMessage(error).slice(0, 800), resolved: loaded.resolved })
      log('warn', `cross-channel-compaction: could not mount native engine: ${errorMessage(error).slice(0, 300)}`)
      return undefined
    }
  }

  const hasActiveCompaction = (session) => {
    let openStart, closed
    const seq = session.seq ?? 0
    for (let s = seq - 1; s >= Math.max(0, seq - 500); s -= 1) {
      let ev
      try { ev = typeof session.eventAt === 'function' ? session.eventAt(s) : undefined } catch { break }
      if (!ev) continue
      if (ev.type === 'compaction/start' && openStart === undefined) openStart = s
      if (ev.type === 'compaction/end' && closed === undefined) closed = s
      if (openStart !== undefined && closed !== undefined) break
    }
    return openStart !== undefined && (closed === undefined || closed < openStart)
  }

  const runEngine = async (agent, target, signal) => {
    const eng = await getEngine()
    if (!eng || typeof eng.compactIfNeeded !== 'function') return { ok: false, reason: 'no-engine' }
    const session = agent.session
    summaryTargets.set(session, { provider: target.provider, model: target.model })
    const beforeGen = session.surface?.replaceGeneration ?? 0
    // One compaction transaction per session at a time. The engine itself also
    // refuses concurrent runs, but a check-then-act race between the pre-step
    // guard and the turn-stopping backstop would surface as a failed run.
    if (compacting.has(session)) return { ok: false, reason: 'already-compacting' }
    compacting.add(session)
    try {
      const result = await eng.compactIfNeeded(agent, 'context-overflow', signal || new AbortController().signal)
      const afterGen = session.surface?.replaceGeneration ?? 0
      if (afterGen !== beforeGen) {
        ledger.resetSamples(target.provider, target.model)
        return { ok: true, result, beforeGen, afterGen }
      }
      return { ok: false, reason: result ? 'result-no-gen-change' : 'engine-null', result }
    } catch (error) {
      return { ok: false, reason: 'compact-error', error }
    } finally {
      compacting.delete(session)
    }
  }

  /**
   * Best-effort partial compaction when the whole history cannot be summarized
   * inside the target window: pick the largest earlier balanced prefix that fits
   * the remaining input budget and compact just that span.
   *
   * One prefix is rarely enough when the surface is far past the window (e.g.
   * 1M tokens on a 100k model): the first replacement only shrinks it by the
   * shadowed prefix. So keep going — every round re-measures the surface and
   * picks the largest prefix that still leaves room for the summary request —
   * until the surface is back inside the window, no prefix fits, or a round
   * fails. Stops on abort, on any non-shrinking round, and after
   * `cfg.partialMaxRounds`.
   */
  const compactPartialPrefix = async (agent, target, info, signal) => {
    const eng = await getEngine()
    if (!eng || typeof eng.compactRegion !== 'function') return null
    const session = agent.session
    const meter = getService('tokenMeter')
    if (!meter) return null
    const win = effectiveWindow(target.provider, target.model, info?.context?.contextWindow, ledger.learnedWindow(target.provider, target.model), cfg.modelWindows)
    if (!win) return null
    const adapterCap = Number.isFinite(info?.defaultMaxTokens) && info.defaultMaxTokens > 0 ? info.defaultMaxTokens : cfg.maxTokens
    const summaryMax = Math.min(cfg.maxTokens, adapterCap)
    const maxInput = win - summaryMax - cfg.summarySafetyMarginTokens
    const balancedAfter = typeof loaded.toolPairingBalancedAfter === 'function' ? loaded.toolPairingBalancedAfter : null
    const balancedBefore = typeof loaded.toolPairingBalancedBefore === 'function' ? loaded.toolPairingBalancedBefore : null
    const beforeGen = session.surface?.replaceGeneration ?? 0
    if (compacting.has(session)) return null
    summaryTargets.set(session, { provider: target.provider, model: target.model })
    compacting.add(session)
    let result = null
    let last = null
    let shadowedTotal = 0
    let rounds = 0
    let shrunk = false
    try {
      while (rounds < cfg.partialMaxRounds) {
        if (signal && signal.aborted) break
        const measurement = meter.measure(session)
        const nodes = measurement.nodes || []
        const surface = session.surface?.nodes || []
        if (nodes.length === 0 || nodes.length !== surface.length) break
        const surfaceTokens = Number(measurement.surfaceTokens) || 0
        // Back inside the window: the next retry has a real chance.
        if (surfaceTokens > 0 && surfaceTokens <= win) break
        let firstIdx = 0
        try {
          const head = session.eventAt(surface[0])
          if (head && head.type === 'system/message') firstIdx = 1
        } catch {}
        if (firstIdx >= nodes.length - 1) break
        let used = firstIdx === 1 ? (Number(nodes[0].heuristicTokens) || 0) : 0
        let lastIdx = firstIdx - 1
        for (let i = firstIdx; i < nodes.length; i += 1) {
          const cost = Number(nodes[i].heuristicTokens) || 0
          if (used + cost > maxInput) break
          used += cost
          lastIdx = i
        }
        while (lastIdx > firstIdx) {
          let okAfter = true
          if (balancedAfter) { try { okAfter = balancedAfter(session, surface[lastIdx]) === true } catch { okAfter = false } }
          if (okAfter) break
          lastIdx -= 1
        }
        if (lastIdx <= firstIdx) break
        let startIdx = firstIdx
        if (balancedBefore) {
          while (startIdx < lastIdx) {
            let okBefore = false
            try { okBefore = balancedBefore(session, surface[startIdx]) === true } catch { okBefore = false }
            if (okBefore) break
            startIdx += 1
          }
        }
        if (startIdx >= lastIdx) break
        const roundBeforeGen = session.surface?.replaceGeneration ?? 0
        const rangeStart = surface[startIdx]
        const rangeEnd = surface[lastIdx]
        let round
        try {
          round = await eng.compactRegion(rangeStart, rangeEnd, agent, signal || new AbortController().signal)
        } catch (error) {
          audit.write('partial-compact-failed', { sid: session.id, provider: target.provider, model: target.model, round: rounds + 1, error: errorMessage(error).slice(0, 300) })
          break
        }
        const roundAfterGen = session.surface?.replaceGeneration ?? 0
        if (roundAfterGen === roundBeforeGen) break
        shrunk = true
        rounds += 1
        result = round
        last = { start: rangeStart, end: rangeEnd }
        shadowedTotal += Number(round?.shadowedTokenCount) || 0
      }
    } finally {
      compacting.delete(session)
    }
    const afterGen = session.surface?.replaceGeneration ?? 0
    if (!shrunk || afterGen === beforeGen) return null
    ledger.resetSamples(target.provider, target.model)
    return { result: result ?? {}, beforeGen, afterGen, start: last?.start, end: last?.end, rounds, shadowedTotal }
  }

  // ---- ownership: who is compressing this lane? ----
  // A pure P/L + slope fingerprint is NOT sufficient: live data showed an
  // unfolded WorkBuddy lane (deepseek-v4.1-flash-sg) reporting P/L ≈ 0.69 with
  // a flat slope, indistinguishable from a bili-folded lane. Treating that as
  // "folded" would silently disable native compaction exactly where it is
  // needed. bili also folds custom providers it intercepts (e.g. a Qianwen
  // OpenAI-compatible provider), so "official vs non-official" by name is wrong
  // too: ownership is "did bili actually handle this session, for this model".
  //
  // bili publishes its local origin in <home>/.local/state/billion-context/proxy-origin;
  // GET <origin>/__bili/plugin/status?conversationId=<sid> returns the model
  // bili last handled for this session and its own folded context size
  // (contextTokens / contextTokensAt). No lists involved: any session bili has
  // never seen answers 404, and any model bili did not handle differs.
  // Verdict:
  //   folded  - bili's recorded model equals the current route model and its
  //             folded context is far below the local surface estimate;
  //   open    - bili does not know this session, is not installed/running, or
  //             its recorded model differs from the current route model;
  //   unknown - bili handles this model but its folded size is not small (or
  //             the status could not be read): fall back to the behavioural
  //             fingerprint, which is conservative (never forces compaction).
  const biliStateDir = () => {
    if (typeof cfg.biliStateDir === 'string' && cfg.biliStateDir.length > 0) return [cfg.biliStateDir]
    const candidates = []
    if (typeof process.env.BILI_STATE_DIR === 'string' && process.env.BILI_STATE_DIR.length > 0) candidates.push(process.env.BILI_STATE_DIR)
    candidates.push(join(homedir(), '.local', 'state', 'billion-context'))
    return candidates
  }
  const readBiliOwnership = async (session, provider, model, localSurface) => {
    let base = null
    let statePresent = false
    for (const dir of biliStateDir()) {
      try {
        const raw = JSON.parse(readFileSync(join(dir, 'proxy-origin'), 'utf8'))
        statePresent = true
        if (raw && typeof raw.origin === 'string' && /^http:\/\/127\.0\.0\.1:\d+$/.test(raw.origin)) { base = raw.origin; break }
      } catch {}
    }
    if (!statePresent) return { state: 'open', reason: 'no-bili-state' }
    if (!base || typeof fetch !== 'function') return { state: 'unknown', reason: 'no-bili-origin' }
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 1200)
    let res
    try {
      res = await fetch(`${base}/__bili/plugin/status?conversationId=${encodeURIComponent(session.id)}`, { signal: ctrl.signal })
    } catch {
      return { state: 'unknown', reason: 'status-unreachable' }
    } finally { clearTimeout(timer) }
    if (res.status === 404) return { state: 'open', reason: 'bili-does-not-know-session' }
    if (!res.ok) return { state: 'unknown', reason: `status-http-${res.status}` }
    let st
    try { st = await res.json() } catch { return { state: 'unknown', reason: 'status-unparsable' } }
    if (!st || st.ok !== true) return { state: 'unknown', reason: 'status-not-ok' }
    const ctxTokens = Number(st.contextTokens)
    const ctxAt = Number(st.contextTokensAt)
    if (st.model !== model) {
      return { state: 'open', reason: 'bili-handled-other-model', biliModel: st.model ?? null, contextTokens: Number.isFinite(ctxTokens) ? ctxTokens : null, contextTokensAt: Number.isFinite(ctxAt) ? ctxAt : null }
    }
    // Is bili's record current? bili stamps contextTokensAt when it settles a
    // request it handled. If this session's latest assistant message settled
    // noticeably AFTER that stamp, the latest turn did NOT go through bili
    // (e.g. the same model name is now served by a relay) and a stale record
    // must not veto native compaction. With no settlement observed yet in this
    // process, a record for this very model is trusted: an old record still
    // means bili owns the lane, and the first turn settled elsewhere clears it.
    const latest = settledUsage.get(session)
    let handledLatest
    if (latest) {
      handledLatest = Number.isFinite(ctxAt) && ctxAt > 0 && ctxAt >= latest.at - cfg.biliSettleToleranceMs
    } else {
      handledLatest = Number.isFinite(ctxAt) && ctxAt > 0
    }
    if (!handledLatest) {
      return { state: 'open', reason: 'bili-status-stale', biliModel: st.model ?? null, contextTokens: Number.isFinite(ctxTokens) ? ctxTokens : null, contextTokensAt: Number.isFinite(ctxAt) ? ctxAt : null }
    }
    if (Number.isFinite(ctxTokens) && ctxTokens > 0 && Number.isFinite(ctxAt) && ctxAt > 0
        && localSurface > 0 && ctxTokens < localSurface * cfg.foldHardRatio) {
      return { state: 'folded', reason: 'bili-owns-session', model: st.model, contextTokens: ctxTokens, contextTokensAt: ctxAt }
    }
    return { state: 'unknown', reason: 'bili-handles-model-but-size-not-small', model: st.model ?? null, contextTokens: Number.isFinite(ctxTokens) ? ctxTokens : null, contextTokensAt: Number.isFinite(ctxAt) ? ctxAt : null }
  }

  // ---- the guard ----
  const maybeCompact = async (agent, signal, selection, evidence) => {
    if (signal && signal.aborted) return
    const session = agent && agent.session
    if (!session) return
    const header = typeof session.requestHeader === 'function' ? session.requestHeader() : undefined
    const headerRoute = header?.config
    const provider = selection?.provider ?? headerRoute?.provider ?? agent.options?.provider
    const model = selection?.model ?? headerRoute?.model ?? agent.options?.model
    if (provider === undefined || model === undefined || provider === null || model === null) return
    const route = `${provider}/${model}`
    const trace = (bail, extra = {}) => traceGuard(session, provider, model, bail, { seq: session.seq ?? 0, ...extra })

    if (isReserved(provider)) {
      if (!reservedLogged.has(session)) {
        reservedLogged.add(session)
        audit.write('reserved-lane-untouched', { sid: session.id, provider, model })
      }
      return
    }

    if (hasNativeCompaction(agent)) return trace('native-present', { route })

    const meter = getService('tokenMeter')
    if (!meter || typeof meter.contextPressure !== 'function') return trace('no-meter')
    let pressure
    try { pressure = meter.contextPressure(session) } catch (error) {
      return trace('pressure-error', { error: String(error && error.message || error).slice(0, 200) })
    }
    if (!pressure) return trace('no-pressure')

    let measurement
    try { measurement = meter.measure(session) } catch (error) {
      return trace('measure-error', { error: String(error && error.message || error).slice(0, 200) })
    }
    const localSurface = Number(measurement?.surfaceTokens) || 0
    const sameRoute = !!headerRoute && headerRoute.provider === provider && headerRoute.model === model

    // Prefer the settled usage record passed in from session/event; fall back
    // to tokenMeter pressure only for a request that matches the current route.
    let realPrompt = null
    let realTotal = null
    if (evidence && Number.isFinite(evidence.prompt) && evidence.prompt > 0) {
      realPrompt = evidence.prompt
      realTotal = Number.isFinite(evidence.total) ? evidence.total : evidence.prompt
    } else if (sameRoute && Number.isFinite(pressure.pressureTokens) && pressure.pressureTokens > 0) {
      realPrompt = pressure.pressureTokens
      realTotal = realPrompt
    }
    if (realPrompt !== null && localSurface > 0) {
      ledger.recordSample(provider, model, realPrompt, localSurface)
    }
    const samples = ledger.samples(provider, model)
    let verdict = evaluateFold(samples, cfg)
    // Who is compressing this lane? Ask bili (automatic discovery, no lists).
    let ownership
    try {
      const key = `${route}|${Math.floor((session.seq ?? 0) / 50)}`
      const cached = ownershipCache.get(session)
      if (cached && cached.key === key && Date.now() - cached.at < cfg.ownershipCacheMs) ownership = cached.value
      else {
        ownership = await readBiliOwnership(session, provider, model, localSurface)
        ownershipCache.set(session, { key, at: Date.now(), value: ownership })
      }
    } catch { ownership = { state: 'unknown', reason: 'ownership-error' } }
    if (ownership.state === 'folded') verdict = 'folded'
    else if (ownership.state === 'open' && samples.length >= cfg.foldMinSamples) verdict = 'open'
    // Cold start stays conservative: a route with fewer than foldMinSamples
    // real observations is not compacted even when bili says it is open.
    // ownership.state === 'unknown': keep the behavioural fingerprint verdict.
    // That fallback is conservative: low P/L + flat growth stays 'folded';
    // proportional growth stays 'open'.
    const info = await resolveInfo(provider, model, signal)
    const declared = info?.context?.contextWindow ?? pressure.contextWindow
    const learned = ledger.learnedWindow(provider, model)
    const win = effectiveWindow(provider, model, declared, learned, cfg.modelWindows)
    const ownershipInfo = ownership
      ? { state: ownership.state, reason: ownership.reason, ...(ownership.model ? { model: ownership.model } : {}), ...(ownership.biliModel ? { biliModel: ownership.biliModel } : {}) }
      : undefined
    if (!Number.isFinite(win) || win <= 0) return trace('no-window', { used: realPrompt, declared: declared ?? null, verdict, samples: samples.length, ownership: ownershipInfo })

    // Predict the prompt size of the next request.
    let used
    let source
    if (evidence && realTotal !== null) {
      // Settled usage plus surface movement since the sample was taken.
      const growth = Math.max(0, localSurface - (Number(evidence.localSurface) || localSurface))
      used = realTotal + growth
      source = 'settled-usage'
    } else if (measurement && measurement.baseline?.kind === 'usage' && sameRoute) {
      used = measurement.totalTokens
      source = 'usage-anchor'
    } else {
      const cal = ledger.calibration(provider, model) ?? cfg.defaultCalibration
      used = Math.round((Number(measurement?.totalTokens) || localSurface) * cal)
      source = 'estimated-calibrated'
    }
    if (!Number.isFinite(used) || used <= 0) return trace('no-usage', { win, verdict, samples: samples.length, ownership: ownershipInfo })

    const outputReserve = headerRoute?.maxTokens ?? info?.defaultMaxTokens ?? 0
    const threshold = computeThreshold(win, outputReserve, cfg)
    const ratio = used / win
    const base = {
      route, used, source, win, declared: declared ?? null, learned, threshold,
      ratio: Math.round(ratio * 1000) / 1000, localSurface, verdict, samples: samples.length,
      outputReserve,
      ownership: ownershipInfo,
    }

    if (verdict === 'folded') return trace('folding-guard', base)
    // Cold start stays conservative while there is headroom to spare. But when
    // the predicted prompt already fills the whole window, waiting for clean
    // samples guarantees an overflow on the very next request: try to compact
    // now. Only 'unknown' is forced — a 'folded' verdict already returned above.
    const overWindow = used >= win
    const forcedOverWindow = verdict !== 'open' && overWindow
    if (verdict !== 'open' && !forcedOverWindow) return trace('cold-start', base)

    const armedByRatio = used >= threshold
    const armedByAbsolute = cfg.absoluteTokenThreshold > 0 && used >= cfg.absoluteTokenThreshold
    if (!armedByRatio && !armedByAbsolute) return trace('not-armed', { ...base, armed: false })

    const armed = { ...base, armed: true, ...(forcedOverWindow ? { forced: 'over-window' } : {}) }
    let st = state.get(session)
    if (!st) { st = { triggeredSeq: 0 }; state.set(session, st) }
    const seq = session.seq ?? 0
    if (st.triggeredSeq > 0 && seq - st.triggeredSeq < cfg.minSeqGap) return trace('gap', { ...armed, triggeredSeq: st.triggeredSeq })
    if (compacting.has(session)) return trace('already-compacting', armed)
    if (hasActiveCompaction(session)) return trace('active-compaction', armed)

    const outcome = await runEngine(agent, { provider, model }, signal)
    if (!outcome.ok) {
      const extra = { ...armed, ...(outcome.error ? { error: errorMessage(outcome.error).slice(0, 400) } : {}) }
      if (outcome.reason === 'compact-error') {
        log('warn', `cross-channel-compaction: compaction on ${route} failed at ${(ratio * 100).toFixed(0)}%: ${errorMessage(outcome.error).slice(0, 300)}`)
      }
      return trace(outcome.reason, extra)
    }
    st.triggeredSeq = session.seq ?? 0
    trace('compacted', {
      ...armed, shadowed: outcome.result?.shadowedTokenCount ?? null,
      beforeGen: outcome.beforeGen, afterGen: outcome.afterGen, seqAfter: session.seq ?? 0,
    })
    log('info', `cross-channel-compaction: compacted ${route} at ${(ratio * 100).toFixed(0)}% predicted real usage (${source}, threshold ${threshold}, window ${win}) — shadowed ~${outcome.result?.shadowedTokenCount} tokens (gen ${outcome.beforeGen}→${outcome.afterGen})`)
  }

  // ---- hooks ----
  const offStep = ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    try {
      const s = payload?.agent?.session
      if (s && !seenPreStep.has(s)) {
        seenPreStep.add(s)
        audit.write('pre-step-seen', { sid: s.id, decision: decision?.kind ?? null })
      }
      if (decision && decision.kind !== 'reject') {
        const sel = payload?.modelSelection
        const settled = settledUsage.get(payload?.agent?.session)
        const evidence = settled && sel && settled.provider === sel.provider && settled.model === sel.model ? settled : undefined
        await maybeCompact(payload.agent, payload.signal, sel ? { provider: sel.provider, model: sel.model } : undefined, evidence)
      }
    } catch (error) {
      log('warn', `cross-channel-compaction: guard error: ${errorMessage(error).slice(0, 300)}`)
    }
    return decision
  })

  // Self-healing backstop: upstream confirmed context overflow. Learn the real
  // window, compact on the current non-reserved route, retry the step once.
  const recoveredSteps = new WeakMap()
  const offError = cfg.overflowRecovery === false ? () => {} : ctx.on('agent/request-error', async (payload, next) => {
    const { agent, failure, signal } = payload
    if (!failure || (signal && signal.aborted)) return next()
    const parsed = parseOverflowFailure(failure, loaded.isContextWindowExceededError)
    if (!parsed) return next()
    const session = agent && agent.session
    if (!session) return next()

    const header = typeof session.requestHeader === 'function' ? session.requestHeader() : undefined
    let selected
    try { selected = agent.model && typeof agent.model.current === 'function' ? agent.model.current() : undefined } catch {}
    const provider = payload.provider ?? selected?.provider ?? header?.config?.provider
    const model = selected?.model ?? header?.config?.model ?? agent.options?.model
    if (!provider || !model) return next()
    const route = `${provider}/${model}`
    audit.write('request-error', { sid: session.id, code: failure.code, step: payload.step ?? null, provider, model, parsed })

    if (isReserved(provider)) return next()

    // Learn the real window from the provider's own error wording.
    const learned = ledger.noteOverflow(provider, model, parsed)
    if (learned !== null) {
      audit.write('overflow-learned', { sid: session.id, route, learnedWindow: learned, parsed })
      log('info', `cross-channel-compaction: learned real window for ${route} from overflow: ${learned} tokens`)
    }

    const stepKey = `${payload.turn}:${payload.step}`
    if (recoveredSteps.get(session) === stepKey) return next()

    try {
      if (compacting.has(session) || hasActiveCompaction(session)) return next()
      const info = await resolveInfo(provider, model, signal)
      const target = { provider, model }
      let outcome = await runEngine(agent, target, signal)
      if (outcome.reason === 'already-compacting') return next()
      if (!outcome.ok) {
        // Whole-history summarization likely exceeded the target window: compact
        // earlier prefixes, one round at a time, until the surface fits again.
        const partial = await compactPartialPrefix(agent, target, info, signal)
        if (partial) outcome = { ok: true, result: { ...partial.result, shadowedTokenCount: partial.shadowedTotal }, beforeGen: partial.beforeGen, afterGen: partial.afterGen, partial: true, rounds: partial.rounds, shadowedTotal: partial.shadowedTotal }
      }
      if (!outcome.ok) {
        const extra = { sid: session.id, ok: false, provider, model, step: stepKey, reason: outcome.reason, ...(outcome.error ? { error: errorMessage(outcome.error).slice(0, 400) } : {}) }
        audit.write('overflow-recovery', extra)
        log('warn', `cross-channel-compaction: overflow recovery could not shrink ${route} (${outcome.reason})`)
        return next()
      }
      recoveredSteps.set(session, stepKey)
      const st = state.get(session)
      if (st) st.triggeredSeq = session.seq ?? 0
      audit.write('overflow-recovery', { sid: session.id, ok: true, provider, model, step: stepKey, shadowed: outcome.result?.shadowedTokenCount ?? null, partial: outcome.partial === true, ...(outcome.rounds ? { rounds: outcome.rounds, shadowedTotal: outcome.shadowedTotal } : {}) })
      log('info', `cross-channel-compaction: overflow recovery compacted ${route}${outcome.partial ? ` (partial prefix ×${outcome.rounds ?? 1})` : ''} — shadowed ~${outcome.result?.shadowedTokenCount} tokens, retrying step ${stepKey}`)
      return { kind: 'retry' }
    } catch (error) {
      audit.write('overflow-recovery', { sid: session.id, ok: false, provider, model, step: stepKey, error: errorMessage(error).slice(0, 400) })
      log('warn', `cross-channel-compaction: overflow recovery failed: ${errorMessage(error).slice(0, 300)}`)
      return next()
    }
  })

  // Channel-agnostic safety net: IM (QQ/Feishu) sessions drive agents through
  // the same ctx.agents, and their pre-step may not always reach this plugin's
  // scope. Watch committed assistant messages for real usage, then let the
  // SAME guard run at a host-awaited, turn-safe boundary.
  //
  // Why the backstop no longer compacts straight from a settlement (v1.2.0
  // incident, session "爸爸的插件小能手"):
  //  - `session/event` for the final assistant message of a turn is emitted
  //    BEFORE the loop appends `step/end` and `turn/end`. Compaction started
  //    there (even deferred with setTimeout 0) runs while the turn is closing:
  //    the native engine only checks for an open turn when it starts and does
  //    not lock the turn, so `turn/end` landed between `compaction/start` and
  //    `compaction/end`. The log then fails DSH's loader with
  //    "SessionFormatError: turn/end crosses an open compaction".
  //  - The safe places are ones the host awaits inside an open turn:
  //    `agent/pre-step` (already handled above) and `agent/turn-stopping`,
  //    which the loop serial-awaits right before it writes `turn/end`.
  //  - So the listener below only RECORDS numbers. The compaction itself is
  //    attempted in `offTurnStopping` (and again at the next `agent/pre-step`).
  //
  // Conflict rules:
  //  - The listener body never awaits or compacts inside the emit path.
  //  - Settlements produced while a compaction transaction (or our own summary
  //    call) is in flight are NOT conversation evidence: the engine's summary
  //    call is itself a model call whose usage lands here, and reacting to it
  //    made the backstop race the transaction ("session surface changed during
  //    summarization").
  //  - `compacting`, `hasActiveCompaction` and the `already-compacting` gate in
  //    maybeCompact still make double compaction impossible.
  //  - The record is stored per session (settledUsage) because tokenMeter's
  //    contextPressure is last-wins and may already describe another call.
  const settledUsage = new WeakMap()
  const offSessionEvent = ctx.on('session/event', (session, event) => {
    try {
      if (!event || event.type !== 'assistant/message') return
      if (!event.data || event.data.usage === undefined) return
      if (compacting.has(session) || summarizing.has(session)) return
      const u = event.data.usage
      const header = typeof session.requestHeader === 'function' ? session.requestHeader() : undefined
      const src = event.data.message && event.data.message.source
      const provider = src?.provider ?? header?.config?.provider
      const model = src?.model ?? header?.config?.model
      const prompt = usagePromptTokens(u)
      const total = usageTotalTokens(u)
      const agents = getService('agents')
      const agent = agents && typeof agents.get === 'function' ? agents.get(session.id) : undefined
      audit.write('assistant-usage', {
        sid: session.id, seq: session.seq ?? null, agent: !!agent,
        provider: provider ?? null, model: model ?? null,
        input: u.inputTokens ?? null, output: u.outputTokens ?? null,
        cacheRead: u.cacheReadTokens ?? null, cacheWrite: u.cacheWriteTokens ?? null,
        prompt, total,
      })
      if (provider && model && total > 0) {
        const invalidated = ledger.noteSuccess(provider, model, prompt, total, u.outputTokens ?? 0)
        if (invalidated !== null) {
          audit.write('cap-invalidated', { sid: session.id, provider, model, staleLimit: invalidated, successTotal: total })
          log('info', `cross-channel-compaction: ${provider}/${model} succeeded at ${total} tokens above learned cap ${invalidated}; dropping the stale cap`)
        }
        let localSurface = 0
        try { localSurface = Number(getService('tokenMeter')?.measure(session)?.surfaceTokens) || 0 } catch {}
        if (localSurface > 0) {
          settledUsage.set(session, { provider, model, prompt, total, localSurface, at: Date.now() })
        }
      }
      // No compaction here: this emit fires before the loop closes the step
      // and the turn. The recorded settlement is picked up by the awaited
      // turn-safe hooks below (`agent/turn-stopping`, then `agent/pre-step`).
    } catch (error) {
      log('warn', `cross-channel-compaction: session-event listener error: ${errorMessage(error).slice(0, 300)}`)
    }
  })

  // Turn-safe backstop: `agent/turn-stopping` is serial-awaited by the loop
  // right before it appends `turn/end`, with the turn still open. Compaction
  // awaited here finishes (compaction/start … compaction/end) before the turn
  // closes, so the durable log keeps a legal order. A failure is contained:
  // the turn still ends normally and the next pre-step tries again.
  const offTurnStopping = ctx.on('agent/turn-stopping', async (payload) => {
    try {
      const agent = payload && payload.agent
      const session = agent && agent.session
      if (!agent || !session || disposed) return
      const signal = payload.signal
      if (signal && signal.aborted) return
      const evidence = settledUsage.get(session)
      if (!evidence || !evidence.provider || !evidence.model) return
      const selection = { provider: evidence.provider, model: evidence.model }
      const beforeTriggered = state.get(session)?.triggeredSeq ?? 0
      await maybeCompact(agent, signal, selection, evidence)
      // If a compaction really ran, the settlement it used describes the
      // PRE-compaction surface: drop it so the next pre-step cannot act on
      // stale evidence (the next assistant reply will record fresh usage).
      if ((state.get(session)?.triggeredSeq ?? 0) !== beforeTriggered) settledUsage.delete(session)
    } catch (error) {
      log('warn', `cross-channel-compaction: turn-stopping backstop error: ${errorMessage(error).slice(0, 300)}`)
    }
  })

  ctx.effect(() => () => {
    disposed = true
    try { offStep() } catch {}
    try { offError() } catch {}
    try { offSessionEvent() } catch {}
    try { offTurnStopping() } catch {}
  }, 'cross-channel-compaction.cleanup')
  log('info', `cross-channel-compaction: armed — auto-detecting lanes (no provider/model lists); fold signature ${cfg.foldSignatureRatio}/hard ${cfg.foldHardRatio}/slope ${cfg.foldSlopeThreshold}; compact at ${(cfg.realUsageThresholdRatio * 100).toFixed(0)}% of effective window or ${cfg.absoluteTokenThreshold} tokens; audit → ${audit.file}`)
}

