// GET /api/onboarding/state — the aggregated first-run signals. Sandboxes $HOME +
// CLAWBOO_HOME + OPENCLAW_STATE_DIR so the sqlite db, the vault, and the OpenClaw
// state dir are throwaway (config/env files absent ⇒ `configured` is false
// regardless of whether the openclaw binary is on PATH).

import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { agents, teams } from '@clawboo/db'
import type { Request, Response } from 'express'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { getDb, resetDb } from '../../lib/db'
import { resetOperatorSettings } from '../../lib/operatorSettings'
import {
  NON_OPENCLAW_RUNTIME_IDS,
  getDescriptor,
  runtimeKeySlots,
} from '../../lib/runtimes/descriptor'
import { setRuntimeDisconnected, setRuntimeSecret } from '../../lib/secretsVault'
import { runtimesListGET } from '../runtimes'
import { onboardingStateGET } from '../onboardingState'

function mockRes(): { res: Response; status: () => number; body: () => unknown } {
  let code = 200
  let payload: unknown
  const res = {
    status(c: number) {
      code = c
      return this
    },
    json(b: unknown) {
      payload = b
      return this
    },
  } as unknown as Response
  return { res, status: () => code, body: () => payload }
}
const req = (over: Partial<Request> = {}): Request =>
  ({ params: {}, query: {}, body: {}, ...over }) as unknown as Request

interface StateBody {
  configured: boolean
  hasNative: boolean
  hasTeam: boolean
  hasConnectedRuntime: boolean
}

describe('GET /api/onboarding/state', () => {
  let home: string
  let prevHome: string | undefined
  let prevStateDir: string | undefined

  beforeEach(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), 'clawboo-onboarding-state-'))
    await mkdir(path.join(home, '.clawboo'), { recursive: true })
    await mkdir(path.join(home, '.openclaw'), { recursive: true })
    prevHome = process.env['HOME']
    prevStateDir = process.env['OPENCLAW_STATE_DIR']
    process.env['HOME'] = home
    process.env['CLAWBOO_HOME'] = path.join(home, '.clawboo')
    process.env['OPENCLAW_STATE_DIR'] = path.join(home, '.openclaw')
    // Keep the hermes ChatGPT-login probe sandboxed (userHermesHome honours
    // HERMES_HOME first, else ~/.hermes under the sandboxed HOME).
    delete process.env['HERMES_HOME']
  })
  afterEach(async () => {
    // Close BEFORE removing the dir: Windows refuses to remove a directory
    // that still holds an open file. (#140)
    resetDb()
    if (prevHome === undefined) delete process.env['HOME']
    else process.env['HOME'] = prevHome
    if (prevStateDir === undefined) delete process.env['OPENCLAW_STATE_DIR']
    else process.env['OPENCLAW_STATE_DIR'] = prevStateDir
    delete process.env['CLAWBOO_HOME']
    await rm(home, { recursive: true, force: true }).catch(() => {})
  })

  it('reports the fresh-install shape (all false)', async () => {
    // Touch the db so it exists (empty). No teams / native agents / vault keys.
    getDb()
    const r = mockRes()
    await onboardingStateGET(req(), r.res)
    expect(r.status()).toBe(200)
    const body = r.body() as StateBody
    expect(body).toEqual({
      configured: false, // openclaw config/env files absent in the sandbox
      hasNative: false,
      hasTeam: false,
      hasConnectedRuntime: false,
    })
  })

  it('flips hasTeam + hasNative once a native team is seeded', async () => {
    const db = getDb()
    const now = Date.now()
    db.insert(teams)
      .values({
        id: 't1',
        name: 'My First Team',
        icon: '👻',
        color: '#fff',
        createdAt: now,
        updatedAt: now,
      })
      .run()
    db.insert(agents)
      .values({
        id: 'native-leader-abc',
        name: 'Team Lead',
        gatewayId: 'native-leader-abc',
        sourceId: 'clawboo-native',
        sourceAgentId: 'native-leader-abc',
        runtime: 'clawboo-native',
        status: 'idle',
        teamId: 't1',
        createdAt: now,
        updatedAt: now,
      })
      .run()

    const r = mockRes()
    await onboardingStateGET(req(), r.res)
    const body = r.body() as StateBody
    expect(body.hasTeam).toBe(true)
    expect(body.hasNative).toBe(true)
    expect(body.configured).toBe(false)
    expect(body.hasConnectedRuntime).toBe(false)
  })

  it('flips hasConnectedRuntime when a runtime key is stored in the vault', async () => {
    getDb()
    setRuntimeSecret('ANTHROPIC_API_KEY', 'sk-vault-test')
    const r = mockRes()
    await onboardingStateGET(req(), r.res)
    const body = r.body() as StateBody
    expect(body.hasConnectedRuntime).toBe(true)
  })

  it('flips hasConnectedRuntime on a hermes ChatGPT login (no vault key at all)', async () => {
    const { writeFile } = await import('node:fs/promises')
    await mkdir(path.join(home, '.hermes'), { recursive: true })
    await writeFile(
      path.join(home, '.hermes', 'auth.json'),
      JSON.stringify({
        providers: { 'openai-codex': { tokens: { access_token: 'at', refresh_token: 'rt' } } },
      }),
    )
    const m = mockRes()
    await onboardingStateGET(req(), m.res)
    // Without this signal a hermes-login-only user reads hasConnectedRuntime=false
    // and the reload decision re-traps them in a fresh wizard.
    expect((m.body() as StateBody).hasConnectedRuntime).toBe(true)
  })

  // A fresh install whose only key is in the server's environment. First run
  // counts it only while the administrator's `firstRunEnvironmentKeys` setting is
  // on: a bare exported shell key must not mark onboarding done.
  describe('a key from the server environment', () => {
    const SETTING = 'CLAWBOO_FIRST_RUN_ENVIRONMENT_KEYS'
    const slots = [
      ...new Set(NON_OPENCLAW_RUNTIME_IDS.flatMap((id) => runtimeKeySlots(getDescriptor(id)))),
    ]
    const saved: Record<string, string | undefined> = {}

    beforeEach(() => {
      for (const v of [...slots, SETTING]) {
        saved[v] = process.env[v]
        delete process.env[v]
      }
      resetOperatorSettings()
    })
    afterEach(() => {
      for (const [v, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[v]
        else process.env[v] = value
      }
      resetOperatorSettings()
    })

    async function state(): Promise<StateBody> {
      getDb()
      const r = mockRes()
      await onboardingStateGET(req(), r.res)
      return r.body() as StateBody
    }

    async function nativeRuntime(): Promise<Record<string, unknown>> {
      const r = mockRes()
      await runtimesListGET(req(), r.res)
      const { runtimes } = r.body() as { runtimes: Array<Record<string, unknown>> }
      return runtimes.find((rt) => rt['id'] === 'clawboo-native')!
    }

    it('does not count it with the setting off', async () => {
      process.env['ANTHROPIC_API_KEY'] = 'sk-env-test'
      expect((await state()).hasConnectedRuntime).toBe(false)
      const native = await nativeRuntime()
      expect(native['hasCredential']).toBe(true)
      expect(native['hasVaultCredential']).toBe(false)
      expect(native['firstRunEnvironmentCredential']).toBe(false)
    })

    it('counts it with the setting on, with nothing in the vault', async () => {
      process.env[SETTING] = '1'
      process.env['ANTHROPIC_API_KEY'] = 'sk-env-test'
      expect((await state()).hasConnectedRuntime).toBe(true)
      const native = await nativeRuntime()
      expect(native['hasVaultCredential']).toBe(false)
      expect(native['firstRunEnvironmentCredential']).toBe(true)
    })

    it('counts nothing with the setting on and no key in the environment', async () => {
      process.env[SETTING] = '1'
      expect((await state()).hasConnectedRuntime).toBe(false)
      expect((await nativeRuntime())['firstRunEnvironmentCredential']).toBe(false)
    })

    it('does not count it for a runtime someone disconnected', async () => {
      process.env[SETTING] = '1'
      process.env['ANTHROPIC_API_KEY'] = 'sk-env-test'
      for (const id of NON_OPENCLAW_RUNTIME_IDS) setRuntimeDisconnected(id, true)
      expect((await state()).hasConnectedRuntime).toBe(false)
      expect((await nativeRuntime())['firstRunEnvironmentCredential']).toBe(false)
    })
  })
})
