// Shared test bootstrap: resolve the installed DSH host modules without
// hardcoding any machine-specific path. Override with DSH_TEST_ANCHOR (path to
// the host's package.json or its directory) or DSH_INSTALL_DIR / DSH_PROFILE_DIR.
import { createRequire } from 'node:module'
import { existsSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'

export function hostRequire() {
  const anchors = []
  const pushAnchor = (p) => {
    if (typeof p !== 'string' || p.length === 0) return
    try {
      const abs = p.replace(/^file:\/\//, '')
      const real = existsSync(abs) ? realpathSync(abs) : abs
      anchors.push(real.endsWith('package.json') ? real : join(real, 'package.json'))
    } catch {}
  }
  pushAnchor(process.env.DSH_TEST_ANCHOR)
  pushAnchor(process.env.DSH_INSTALL_DIR)
  pushAnchor(process.env.DSH_PROFILE_DIR)
  // Candidate install trees: DSH_INSTALL_DIR / DSH_PROFILE_DIR point into a
  // DSH install (…/resources/app.asar/dsh[/node_modules/@deepseek-ai/dsh]);
  // the bare resources path and the running executable are tried too.
  for (const key of ['DSH_INSTALL_DIR', 'DSH_PROFILE_DIR']) {
    const v = process.env[key]
    if (!v) continue
    for (const suffix of ['..', '../..', '../../..']) pushAnchor(join(v, suffix))
  }
  for (const key of ['DSH_APP_ROOT', 'DSH_RESOURCES_DIR']) pushAnchor(process.env[key])
  if (process.resourcesPath) pushAnchor(join(process.resourcesPath, 'app.asar', 'dsh'))
  if (process.execPath) {
    const exeDir = dirname(process.execPath)
    for (const rel of ['resources/app.asar/dsh', 'resources/app/dsh', '../resources/app.asar/dsh', '../../resources/app.asar/dsh']) pushAnchor(join(exeDir, rel))
  }
  const seen = new Set()
  for (const anchor of anchors) {
    if (seen.has(anchor)) continue
    seen.add(anchor)
    try {
      const req = createRequire(anchor)
      // Confirm the anchor really resolves host packages before returning it.
      req.resolve('@deepseek-ai/cordis')
      return req
    } catch {}
  }
  throw new Error(
    'Cannot locate the installed DSH host modules. Run these tests with the DSH executable in Node mode ' +
    '(ELECTRON_RUN_AS_NODE=1 "<DSH install>/DeepSeek Harness.exe" --test test/<file>.test.mjs) ' +
    'or set DSH_TEST_ANCHOR to the host package.json / @deepseek-ai/dsh directory.'
  )
}

export const req = hostRequire()
