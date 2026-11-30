import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  apiFetch,
  apiUrl,
  connectRuntime,
  disconnectRuntime,
  fetchCodexModels,
  fetchFirstRunEnvironmentProviders,
  fetchNativeLeaderModel,
  fetchOllamaModels,
  fetchOnboardingState,
  fetchRuntimes,
  getApiBase,
  healthcheckNativeKey,
  listAgents,
  resetControlClient,
  setApiBase,
  setNativeLeaderModel,
  setRequestHeaderProvider,
} from '../index'

function jsonResponse(body: unknown, init: { ok?: boolean; status?: number } = {}): Response {
  return {
    ok: init.ok ?? true,
    status: init.status ?? 200,
    json: async () => body,
  } as unknown as Response
}

function stubFetch(impl: (url: string, init?: RequestInit) => Promise<Response>) {
  const fn = vi.fn(impl)
  globalThis.fetch = fn as unknown as typeof fetch
  return fn
}

afterEach(() => {
  resetControlClient()
  vi.restoreAllMocks()
})

describe('config seam', () => {
  it('defaults to same-origin (empty base) so apiUrl is byte-identical to the path', () => {
    expect(getApiBase()).toBe('')
    expect(apiUrl('/api/runtimes')).toBe('/api/runtimes')
  })

  it('setApiBase prefixes the path and strips a trailing slash', () => {
    setApiBase('https://host.example.com/')
    expect(getApiBase()).toBe('https://host.example.com')
    expect(apiUrl('/api/agents')).toBe('https://host.example.com/api/agents')
  })

  it('apiFetch injects the header provider and resolves the base URL', async () => {
    const fetchFn = stubFetch(async () => jsonResponse({}))
    setApiBase('https://host.example.com')
    setRequestHeaderProvider(() => ({ Authorization: 'Bearer tok', 'X-Tenant': 't1' }))

    await apiFetch('/api/x', { headers: { 'Content-Type': 'application/json' } })

    const [url, init] = fetchFn.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('https://host.example.com/api/x')
    expect(init.headers).toMatchObject({
      Authorization: 'Bearer tok',
      'X-Tenant': 't1',
      // per-call header wins / coexists
      'Content-Type': 'application/json',
    })
  })

  it('resetControlClient restores the same-origin, no-header defaults', () => {
    setApiBase('https://x')
    setRequestHeaderProvider(() => ({ Authorization: 'nope' }))
    resetControlClient()
    expect(getApiBase()).toBe('')
    expect(apiUrl('/api/x')).toBe('/api/x')
  })
})

describe('runtimes client', () => {
  it('fetchRuntimes returns the list on ok', async () => {
    stubFetch(async () => jsonResponse({ runtimes: [{ id: 'clawboo-native' }] }))
    const list = await fetchRuntimes()
    expect(list).toEqual([{ id: 'clawboo-native' }])
  })

  it('fetchRuntimes falls back to [] on a non-ok response', async () => {
    stubFetch(async () => jsonResponse({}, { ok: false, status: 500 }))
    expect(await fetchRuntimes()).toEqual([])
  })

  it('fetchRuntimes falls back to [] and never throws when fetch rejects', async () => {
    stubFetch(async () => {
      throw new Error('network down')
    })
    expect(await fetchRuntimes()).toEqual([])
  })

  it('fetchCodexModels reads the live subscription list from its route', async () => {
    const fetchFn = stubFetch(async () =>
      jsonResponse({
        models: [{ id: 'gpt-6-sol', label: 'GPT-6-Sol' }],
        defaultModel: 'gpt-6-sol',
        updateRequired: false,
        cliVersion: '0.163.0',
      }),
    )
    expect(await fetchCodexModels()).toEqual({
      models: [{ id: 'gpt-6-sol', label: 'GPT-6-Sol' }],
      defaultModel: 'gpt-6-sol',
      updateRequired: false,
    })
    expect(fetchFn.mock.calls[0]?.[0]).toBe('/api/runtimes/codex/models')
  })

  it('fetchCodexModels is empty (never throws) on a failure or a malformed body', async () => {
    const empty = { models: [], defaultModel: null, updateRequired: false }
    stubFetch(async () => jsonResponse({}, { ok: false, status: 500 }))
    expect(await fetchCodexModels()).toEqual(empty)
    stubFetch(async () => jsonResponse({ models: 'x', defaultModel: 3, updateRequired: 'yes' }))
    expect(await fetchCodexModels()).toEqual(empty)
    stubFetch(async () => {
      throw new Error('network down')
    })
    expect(await fetchCodexModels()).toEqual(empty)
  })

  it('connectRuntime POSTs to the runtime connect path and returns ok', async () => {
    const fetchFn = stubFetch(async () => jsonResponse({ ok: true, connectionState: 'ready' }))
    const res = await connectRuntime('hermes', 'sk-abc', 'openrouter')
    const [url, init] = fetchFn.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/runtimes/hermes/connect')
    expect(init.method).toBe('POST')
    expect(JSON.parse(String(init.body))).toEqual({ apiKey: 'sk-abc', provider: 'openrouter' })
    expect(res).toEqual({ ok: true, connectionState: 'ready' })
  })

  it('connectRuntime never throws on a network error', async () => {
    stubFetch(async () => {
      throw new Error('boom')
    })
    const res = await connectRuntime('codex', 'k')
    expect(res.ok).toBe(false)
    expect(res.error).toBe('boom')
  })

  // Every connect surface now gates on this wrapper, so its failure polarity is
  // load-bearing: unlike connectRuntime (`body.ok !== false`, absent ok = success)
  // healthcheck demands `body.ok === true`. A credential check must fail closed.
  it('healthcheckNativeKey POSTs provider + key to the native healthcheck path', async () => {
    const fetchFn = stubFetch(async () => jsonResponse({ ok: true }))
    const res = await healthcheckNativeKey('openrouter', 'sk-or-abc')
    const [url, init] = fetchFn.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/runtimes/clawboo-native/healthcheck')
    expect(init.method).toBe('POST')
    expect(JSON.parse(String(init.body))).toEqual({ provider: 'openrouter', apiKey: 'sk-or-abc' })
    expect(res).toEqual({ ok: true, error: undefined })
  })

  it('healthcheckNativeKey sends an empty apiKey verbatim (the stored-key probe)', async () => {
    // Deliberately NOT connectRuntime's conditional spread: the server reads an
    // absent/blank key as "probe the key already in the vault".
    const fetchFn = stubFetch(async () => jsonResponse({ ok: true }))
    await healthcheckNativeKey('openrouter', '')
    const [, init] = fetchFn.mock.calls[0] as [string, RequestInit]
    expect(JSON.parse(String(init.body))).toEqual({ provider: 'openrouter', apiKey: '' })
  })

  it('healthcheckNativeKey fails closed when ok is absent, false, or the response is non-ok', async () => {
    stubFetch(async () => jsonResponse({}))
    expect((await healthcheckNativeKey('anthropic', 'k')).ok).toBe(false) // absent ≠ success

    stubFetch(async () => jsonResponse({ ok: false, error: 'Invalid API key.' }))
    expect(await healthcheckNativeKey('anthropic', 'k')).toEqual({
      ok: false,
      error: 'Invalid API key.',
    })

    // A 400 with a body still reports the server's reason, not a generic failure.
    stubFetch(async () =>
      jsonResponse({ ok: false, error: 'apiKey is required' }, { ok: false, status: 400 }),
    )
    expect(await healthcheckNativeKey('anthropic', '')).toEqual({
      ok: false,
      error: 'apiKey is required',
    })
  })

  it('healthcheckNativeKey sends a model only when given one, and passes missingModel back', async () => {
    const fetchFn = stubFetch(async () =>
      jsonResponse({ ok: false, error: 'not pulled', missingModel: 'llama3.2' }),
    )
    expect(await healthcheckNativeKey('ollama', '', 'llama3.2')).toEqual({
      ok: false,
      error: 'not pulled',
      missingModel: 'llama3.2',
    })
    const [, init] = fetchFn.mock.calls[0] as [string, RequestInit]
    expect(JSON.parse(String(init.body))).toEqual({
      provider: 'ollama',
      apiKey: '',
      model: 'llama3.2',
    })
  })

  it('healthcheckNativeKey never throws on a network error', async () => {
    stubFetch(async () => {
      throw new Error('offline')
    })
    expect(await healthcheckNativeKey('anthropic', 'k')).toEqual({ ok: false, error: 'offline' })
  })

  it('disconnectRuntime sends no body for a full disconnect, { provider } for the scoped one', async () => {
    const fetchFn = stubFetch(async () => jsonResponse({ ok: true }))
    await disconnectRuntime('clawboo-native')
    const [url, full] = fetchFn.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/runtimes/clawboo-native/disconnect')
    expect(full.method).toBe('POST')
    expect(full.body).toBeUndefined()

    // The scoped form removes only the local-Ollama choice server-side.
    expect(await disconnectRuntime('clawboo-native', 'ollama')).toEqual({ ok: true })
    const [, scoped] = fetchFn.mock.calls[1] as [string, RequestInit]
    expect(scoped.method).toBe('POST')
    expect(JSON.parse(String(scoped.body))).toEqual({ provider: 'ollama' })
  })
})

describe('providers client', () => {
  it('fetchOllamaModels reads the pulled list, reachability and the recommended model', async () => {
    const fetchFn = stubFetch(async () =>
      jsonResponse({
        models: [{ id: 'qwen2.5:7b', label: 'qwen2.5:7b' }],
        reachable: true,
        recommendedModel: 'qwen2.5:7b',
      }),
    )
    expect(await fetchOllamaModels()).toEqual({
      reachable: true,
      models: [{ id: 'qwen2.5:7b', label: 'qwen2.5:7b' }],
      recommendedModel: 'qwen2.5:7b',
    })
    expect(fetchFn.mock.calls[0]?.[0]).toBe('/api/providers/ollama/models')
  })

  it('fetchOllamaModels says "unknown" (reachable null) when the request itself fails', async () => {
    const unknown = { reachable: null, models: [], recommendedModel: null }
    stubFetch(async () => {
      throw new Error('offline')
    })
    expect(await fetchOllamaModels()).toEqual(unknown)
    stubFetch(async () => jsonResponse({}, { ok: false, status: 500 }))
    expect(await fetchOllamaModels()).toEqual(unknown)
    // An older server without the Ollama branch answers `{ models: [] }`.
    stubFetch(async () => jsonResponse({ models: [] }))
    expect(await fetchOllamaModels()).toEqual(unknown)
  })
})

describe('agents client', () => {
  it('listAgents throws on a non-ok response (jsonOrThrow)', async () => {
    stubFetch(async () => jsonResponse({ error: 'nope' }, { ok: false, status: 503 }))
    await expect(listAgents()).rejects.toThrow(/List agents failed \(503\): nope/)
  })
})

describe('onboarding client', () => {
  it('fetchNativeLeaderModel reads the per-tier defaults, dropping a malformed block', async () => {
    const resolved = {
      leader: { provider: 'openai', model: 'gpt-4o' },
      specialist: { provider: 'openai', model: 'gpt-4o-mini' },
    }
    stubFetch(async () => jsonResponse({ provider: 'openai', model: 'gpt-4o', resolved }))
    expect(await fetchNativeLeaderModel()).toEqual({
      provider: 'openai',
      model: 'gpt-4o',
      resolved,
    })

    // Half a block is no block: a label built from it would name a model for one
    // tier and silently guess the other.
    stubFetch(async () =>
      jsonResponse({
        provider: 'openai',
        model: 'gpt-4o',
        resolved: { leader: resolved.leader, specialist: { provider: 'openai' } },
      }),
    )
    expect((await fetchNativeLeaderModel()).resolved).toBeNull()

    stubFetch(async () => {
      throw new Error('down')
    })
    expect(await fetchNativeLeaderModel()).toEqual({ provider: null, model: null, resolved: null })
  })

  it('setNativeLeaderModel posts provider+model and returns ok; never throws', async () => {
    let body: unknown = null
    stubFetch(async (_url, init) => {
      body = init?.body ? JSON.parse(String(init.body)) : null
      return jsonResponse({ ok: true })
    })
    expect(await setNativeLeaderModel('anthropic', 'claude-sonnet-5')).toBe(true)
    expect(body).toEqual({ provider: 'anthropic', model: 'claude-sonnet-5' })

    stubFetch(async () => {
      throw new Error('down')
    })
    expect(await setNativeLeaderModel('openai', 'gpt-5.4')).toBe(false)
  })

  it('fetchOnboardingState maps the four booleans', async () => {
    stubFetch(async () =>
      jsonResponse({
        configured: false,
        hasNative: true,
        hasTeam: true,
        hasConnectedRuntime: false,
      }),
    )
    expect(await fetchOnboardingState()).toEqual({
      configured: false,
      hasNative: true,
      hasTeam: true,
      hasConnectedRuntime: false,
    })
  })

  it('fetchOnboardingState reports the fresh-install shape on error', async () => {
    stubFetch(async () => jsonResponse({}, { ok: false, status: 500 }))
    expect(await fetchOnboardingState()).toEqual({
      configured: false,
      hasNative: false,
      hasTeam: false,
      hasConnectedRuntime: false,
    })
  })

  describe('fetchFirstRunEnvironmentProviders', () => {
    const providers = [
      {
        id: 'anthropic',
        connected: true,
        saved: false,
        fromEnvironment: true,
        poweredRuntimes: [],
      },
      { id: 'openai', connected: true, saved: true, fromEnvironment: false, poweredRuntimes: [] },
      { id: 'groq', connected: false, saved: false, fromEnvironment: false, poweredRuntimes: [] },
    ]

    it('lists the providers the environment supplies while the setting is on', async () => {
      const fetchMock = stubFetch(async () =>
        jsonResponse({ providers, firstRunEnvironmentKeys: true }),
      )
      const got = await fetchFirstRunEnvironmentProviders()
      expect(got.map((p) => p.id)).toEqual(['anthropic'])
      expect(fetchMock.mock.calls[0]![0]).toBe('/api/providers')
    })

    it('lists none with the setting off, from an older server, or on error', async () => {
      stubFetch(async () => jsonResponse({ providers, firstRunEnvironmentKeys: false }))
      expect(await fetchFirstRunEnvironmentProviders()).toEqual([])
      stubFetch(async () => jsonResponse({ providers }))
      expect(await fetchFirstRunEnvironmentProviders()).toEqual([])
      stubFetch(async () => jsonResponse({}, { ok: false, status: 500 }))
      expect(await fetchFirstRunEnvironmentProviders()).toEqual([])
    })
  })
})
