// The bootstrap's "did this person connect a runtime" check, which keeps a
// returning coding-agent user out of a fresh wizard. A key the server's
// environment supplies counts only when the server says the administrator's
// `firstRunEnvironmentKeys` setting is on for it (`firstRunEnvironmentCredential`):
// a bare exported shell key plus a stale `onboarded` flag must not skip the wizard.

import { http, HttpResponse } from 'msw'
import { describe, expect, it } from 'vitest'

import { server } from '@/__vitest__/mswServer'

import { hasConnectedRuntime } from '../GatewayBootstrap'

function runtimes(native: Record<string, unknown>): void {
  server.use(
    http.get('/api/runtimes', () =>
      HttpResponse.json({
        runtimes: [{ id: 'clawboo-native', authKind: 'api-key', loggedIn: false, ...native }],
      }),
    ),
  )
}

describe('hasConnectedRuntime', () => {
  it('a key only in the environment does not count with the setting off', async () => {
    runtimes({
      hasCredential: true,
      hasVaultCredential: false,
      firstRunEnvironmentCredential: false,
    })
    expect(await hasConnectedRuntime()).toBe(false)
  })

  it('a key only in the environment counts with the setting on', async () => {
    runtimes({
      hasCredential: true,
      hasVaultCredential: false,
      firstRunEnvironmentCredential: true,
    })
    expect(await hasConnectedRuntime()).toBe(true)
  })

  it('a stored key counts, as before, and a server that predates the field reads as off', async () => {
    runtimes({ hasCredential: true, hasVaultCredential: true })
    expect(await hasConnectedRuntime()).toBe(true)
    runtimes({ hasCredential: true, hasVaultCredential: false })
    expect(await hasConnectedRuntime()).toBe(false)
  })
})
