// GET and PUT /api/system/operator-settings: what the dashboard is told, and
// that a pinned setting cannot be changed from it.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import type { Request, Response } from 'express'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { getDb, resetDb } from '../../lib/db'
import { OPERATOR_KEYS, resetOperatorSettings } from '../../lib/operatorSettings'
import { operatorSettingsGET, operatorSettingsPUT } from '../operatorSettings'

function call(
  handler: (req: Request, res: Response) => void,
  req: { params?: Record<string, string>; body?: unknown },
): { status: number; body: Record<string, unknown> } {
  const out = { status: 200, body: {} as Record<string, unknown> }
  const res = {
    status(code: number) {
      out.status = code
      return res
    },
    json(body: Record<string, unknown>) {
      out.body = body
      return res
    },
  } as unknown as Response
  handler({ params: req.params ?? {}, body: req.body } as unknown as Request, res)
  return out
}

describe('/api/system/operator-settings', () => {
  let home: string

  beforeEach(() => {
    home = mkdtempSync(path.join(os.tmpdir(), 'clawboo-operator-api-'))
    vi.stubEnv('CLAWBOO_HOME', home)
    // A shell can carry one of these (Claude Code sets ANTHROPIC_BASE_URL), and
    // a pinned variable would change every answer below.
    for (const spec of Object.values(OPERATOR_KEYS)) vi.stubEnv(spec.env, '')
    resetOperatorSettings()
    resetDb()
    getDb()
  })
  afterEach(() => {
    resetDb()
    resetOperatorSettings()
    vi.unstubAllEnvs()
    rmSync(home, { recursive: true, force: true })
  })

  it('lists every key with its value, where it came from and whether it is pinned', () => {
    writeFileSync(path.join(home, 'operator.json'), '{ "disableSelfUpdate": true }')
    const { status, body } = call(operatorSettingsGET, {})
    expect(status).toBe(200)
    expect(body['settings']).toEqual([
      {
        key: 'disableSelfUpdate',
        value: true,
        source: 'file',
        pinned: true,
        userEditable: false,
        env: 'CLAWBOO_DISABLE_SELF_UPDATE',
      },
      {
        key: 'disableBrowserAutostart',
        value: false,
        source: 'default',
        pinned: false,
        userEditable: true,
        env: 'CLAWBOO_DISABLE_BROWSER_AUTOSTART',
      },
      {
        key: 'catalogIndexUrl',
        value: null,
        source: 'default',
        pinned: false,
        userEditable: false,
        env: 'CLAWBOO_CATALOG_INDEX_URL',
      },
      ...(
        [
          ['proxyIdentity', 'off', 'CLAWBOO_PROXY_IDENTITY'],
          ['proxyIdentityHeader', 'clawboo-identity', 'CLAWBOO_PROXY_IDENTITY_HEADER'],
          ['proxyIdentityJwksUrl', null, 'CLAWBOO_PROXY_IDENTITY_JWKS_URL'],
          ['proxyIdentityPublicKey', null, 'CLAWBOO_PROXY_IDENTITY_PUBLIC_KEY'],
          ['proxyIdentityIssuer', null, 'CLAWBOO_PROXY_IDENTITY_ISSUER'],
          ['proxyIdentityAudience', null, 'CLAWBOO_PROXY_IDENTITY_AUDIENCE'],
          ['proxyIdentityBinding', 'request', 'CLAWBOO_PROXY_IDENTITY_BINDING'],
          ['proxyIdentityMaxLifetime', 60, 'CLAWBOO_PROXY_IDENTITY_MAX_LIFETIME'],
          ['proxyIdentityNameClaim', 'name', 'CLAWBOO_PROXY_IDENTITY_NAME_CLAIM'],
          ['proxyIdentityRoleClaim', 'role', 'CLAWBOO_PROXY_IDENTITY_ROLE_CLAIM'],
          ['proxyIdentityRoles', 'off', 'CLAWBOO_PROXY_IDENTITY_ROLES'],
          ['proxyIdentityControlClaim', 'off', 'CLAWBOO_PROXY_IDENTITY_CONTROL_CLAIM'],
          ['proxyIdentityReaderPublicKey', null, 'CLAWBOO_PROXY_IDENTITY_READER_PUBLIC_KEY'],
          ['personCheck', 'page', 'CLAWBOO_PERSON_CHECK'],
          ['anthropicBaseUrl', null, 'ANTHROPIC_BASE_URL'],
          ['openaiBaseUrl', null, 'OPENAI_BASE_URL'],
          ['openrouterBaseUrl', null, 'OPENROUTER_BASE_URL'],
          ['googleBaseUrl', null, 'GEMINI_BASE_URL'],
          ['xaiBaseUrl', null, 'XAI_BASE_URL'],
          ['groqBaseUrl', null, 'GROQ_BASE_URL'],
          ['mistralBaseUrl', null, 'MISTRAL_BASE_URL'],
          ['togetherBaseUrl', null, 'TOGETHER_BASE_URL'],
          ['cerebrasBaseUrl', null, 'CEREBRAS_BASE_URL'],
          ['moonshotBaseUrl', null, 'MOONSHOT_BASE_URL'],
          ['firstRunEnvironmentKeys', false, 'CLAWBOO_FIRST_RUN_ENVIRONMENT_KEYS'],
          ['computerLinks', 'on', 'CLAWBOO_COMPUTER_LINKS'],
          ['xvncPath', null, 'CLAWBOO_XVNC_PATH'],
          ['cuaDriverPath', null, 'CLAWBOO_CUA_DRIVER_PATH'],
          ['disableDesktopToolsInstall', false, 'CLAWBOO_DISABLE_DESKTOP_TOOLS_INSTALL'],
          ['maxAgentDisplays', null, 'CLAWBOO_MAX_AGENT_DISPLAYS'],
        ] as const
      ).map(([key, value, env]) => ({
        key,
        value,
        source: 'default',
        pinned: false,
        // An agent could flip a switch the dashboard offered, so none is offered.
        userEditable: false,
        env,
      })),
    ])
  })

  it('refuses a person value for a proxy identity key', () => {
    const { status } = call(operatorSettingsPUT, {
      params: { key: 'proxyIdentity' },
      body: { value: false },
    })
    expect(status).toBe(403)
  })

  it("saves a person's own value", () => {
    const { status, body } = call(operatorSettingsPUT, {
      params: { key: 'disableBrowserAutostart' },
      body: { value: true },
    })
    expect(status).toBe(200)
    expect(body['setting']).toMatchObject({ value: true, source: 'user', pinned: false })
  })

  it('refuses a pinned setting with 409, and reports the pinned value', () => {
    vi.stubEnv('CLAWBOO_DISABLE_BROWSER_AUTOSTART', '1')
    const { status, body } = call(operatorSettingsPUT, {
      params: { key: 'disableBrowserAutostart' },
      body: { value: false },
    })
    expect(status).toBe(409)
    expect(body['error']).toMatch(/administrator/)
    expect(body['setting']).toMatchObject({ value: true, source: 'environment', pinned: true })
  })

  it('refuses a key only an administrator sets with 403', () => {
    const { status } = call(operatorSettingsPUT, {
      params: { key: 'disableSelfUpdate' },
      body: { value: true },
    })
    expect(status).toBe(403)
  })

  it('refuses an unknown key with 404 and a non-boolean value with 400', () => {
    expect(
      call(operatorSettingsPUT, { params: { key: 'nope' }, body: { value: true } }).status,
    ).toBe(404)
    expect(
      call(operatorSettingsPUT, {
        params: { key: 'disableBrowserAutostart' },
        body: { value: 'yes' },
      }).status,
    ).toBe(400)
  })
})
