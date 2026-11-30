// GET /api/onboarding/state — the aggregated first-run signals in ONE call, so a
// thin client (desktop/mobile/npm) decides wizard-vs-dashboard without re-running
// the browser's multi-call dance (system status + teams + agents + runtimes) that
// feeds `decideOnboardingView`.
//
// Read-only aggregator. Each field REUSES the exact detection the individual
// routes use (no divergent re-implementation):
//   configured          — the OpenClaw check `systemStatusGET` runs (installed +
//                          config + env files present).
//   hasNative           — ≥1 clawboo-native agent row.
//   hasTeam             — ≥1 team row.
//   hasConnectedRuntime — ≥1 connectable runtime has a stored vault credential
//                          (the `hasVaultCredential` signal `runtimesListGET` exposes),
//                          or a key from the server's environment while the
//                          `firstRunEnvironmentKeys` operator setting is on
//                          (`firstRunEnvironmentCredential`).

import fs from 'node:fs'
import path from 'node:path'

import { resolveStateDir } from '@clawboo/config'
import { agents, teams } from '@clawboo/db'
import type { Request, Response } from 'express'
import { eq, or } from 'drizzle-orm'

import { getDb } from '../lib/db'
import { runtimeHasFirstRunEnvironmentKey } from '../lib/firstRunEnvironmentKeys'
import { detectOpenClaw } from '../lib/openclawDetect'
import { enabledRuntimeIds } from '../lib/runtimes'
import { isCodexLoggedIn } from '../lib/runtimes/codexAuth'
import { isAgentHermesCodexAuthPresent, isHermesCodexAuthPresent } from '../lib/runtimes/hermesAuth'
import { getDescriptor } from '../lib/runtimes/descriptor'
import { getRuntimeSecret } from '../lib/secretsVault'

export async function onboardingStateGET(_req: Request, res: Response): Promise<void> {
  try {
    const oc = await detectOpenClaw()
    const stateDir = resolveStateDir()
    const configExists = fs.existsSync(path.join(stateDir, 'openclaw.json'))
    const envExists = fs.existsSync(path.join(stateDir, '.env'))
    const configured = oc.installed && configExists && envExists

    const db = getDb()
    const hasTeam = db.select({ id: teams.id }).from(teams).limit(1).all().length > 0
    const hasNative =
      db
        .select({ id: agents.id })
        .from(agents)
        .where(or(eq(agents.sourceId, 'clawboo-native'), eq(agents.runtime, 'clawboo-native')))
        .limit(1)
        .all().length > 0

    // Any connectable (non-OpenClaw) runtime with a stored key — mirrors the
    // `/api/runtimes` `hasVaultCredential` signal over the same descriptor env-vars.
    // Codex is the oauth exception: it has NO env-var/vault slot at all (`envVar:
    // null`), so its deliberate on-disk credential is the `codex login` the user ran
    // (probed exactly like `runtimesListGET` does). Without it, a ChatGPT-
    // subscription-only user reads hasConnectedRuntime=false and the reload
    // decision re-traps them in a fresh wizard.
    const hasVaultKey = enabledRuntimeIds().some((id) => {
      const d = getDescriptor(id)
      return [d.envVar, ...(d.altEnvVars ?? [])]
        .filter((v): v is string => Boolean(v))
        .some((v) => Boolean(getRuntimeSecret(v)))
    })
    // Hermes's ChatGPT-subscription login (~/.hermes/auth.json) is the same class
    // of deliberate on-disk credential — without it, a hermes-login-only user is
    // re-trapped in the wizard on every reload.
    // A key the server's environment supplies counts only while the administrator's
    // `firstRunEnvironmentKeys` setting is on (lib/firstRunEnvironmentKeys).
    const hasEnvironmentKey = enabledRuntimeIds().some((id) => runtimeHasFirstRunEnvironmentKey(id))
    const hasConnectedRuntime =
      hasVaultKey ||
      hasEnvironmentKey ||
      (await isCodexLoggedIn()) ||
      isHermesCodexAuthPresent() ||
      (await isAgentHermesCodexAuthPresent())

    res.json({ configured, hasNative, hasTeam, hasConnectedRuntime })
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) })
  }
}
