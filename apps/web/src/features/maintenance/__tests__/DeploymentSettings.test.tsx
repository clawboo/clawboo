// The Deployment card in Settings > System: a setting an administrator pinned
// reads "Set by your administrator" and cannot be changed, and one they did not
// pin can be.

import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { DeploymentSettings, type EffectiveSetting } from '../DeploymentSettings'

const apiFetch = vi.hoisted(() => vi.fn())
vi.mock('@clawboo/control-client', () => ({ apiFetch }))

const json = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status }))

function settings(overrides: Partial<Record<string, Partial<EffectiveSetting>>> = {}) {
  const base: EffectiveSetting[] = [
    {
      key: 'disableSelfUpdate',
      value: false,
      source: 'default',
      pinned: false,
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
    {
      key: 'proxyIdentity',
      value: 'off',
      source: 'default',
      pinned: false,
      userEditable: false,
      env: 'CLAWBOO_PROXY_IDENTITY',
    },
  ]
  return { settings: base.map((s) => ({ ...s, ...overrides[s.key] })) }
}

afterEach(() => {
  cleanup()
  apiFetch.mockReset()
})

describe('DeploymentSettings', () => {
  it('shows a pinned setting as set by the administrator, with no way to change it', async () => {
    apiFetch.mockImplementation(() =>
      json(
        settings({
          disableBrowserAutostart: { value: true, source: 'environment', pinned: true },
          disableSelfUpdate: { value: true, source: 'file', pinned: true },
          catalogIndexUrl: {
            value: 'https://mirror.example.com/i.json',
            source: 'file',
            pinned: true,
          },
        }),
      ),
    )
    render(<DeploymentSettings />)

    const toggle = await screen.findByRole('switch', {
      name: 'Start the browsers on a new install',
    })
    expect(toggle).toBeDisabled()
    expect(toggle).toHaveAttribute('aria-checked', 'false')
    expect(screen.getByTestId('pinned-disableBrowserAutostart')).toHaveTextContent(
      'Set by your administrator',
    )
    expect(screen.getByTestId('pinned-disableSelfUpdate')).toBeInTheDocument()
    expect(screen.getByTestId('deployment-disableSelfUpdate')).toHaveTextContent('Off')
    expect(screen.getByTestId('deployment-catalogIndexUrl')).toHaveTextContent(
      'https://mirror.example.com/i.json',
    )
  })

  it('shows the sign-in proxy lane as the administrator set it, read-only', async () => {
    apiFetch.mockImplementation(() =>
      json(settings({ proxyIdentity: { value: 'required', source: 'environment', pinned: true } })),
    )
    render(<DeploymentSettings />)
    const row = await screen.findByTestId('deployment-proxyIdentity')
    expect(row).toHaveTextContent('Sign-in proxy')
    expect(row).toHaveTextContent('Required')
    expect(screen.getByTestId('pinned-proxyIdentity')).toHaveTextContent(
      'Set by your administrator',
    )
    expect(row.querySelector('[role="switch"]')).toBeNull()
  })

  it('shows whether first run takes provider keys from the environment, read-only', async () => {
    const firstRun = (value: boolean): EffectiveSetting => ({
      key: 'firstRunEnvironmentKeys',
      value,
      source: value ? 'file' : 'default',
      pinned: value,
      userEditable: false,
      env: 'CLAWBOO_FIRST_RUN_ENVIRONMENT_KEYS',
    })
    apiFetch.mockImplementation(() => json({ settings: [...settings().settings, firstRun(false)] }))
    render(<DeploymentSettings />)
    const off = await screen.findByTestId('deployment-firstRunEnvironmentKeys')
    expect(off).toHaveTextContent('Off')
    expect(off).not.toHaveTextContent('Set by your administrator')
    cleanup()

    apiFetch.mockImplementation(() => json({ settings: [...settings().settings, firstRun(true)] }))
    render(<DeploymentSettings />)
    const on = await screen.findByTestId('deployment-firstRunEnvironmentKeys')
    expect(on).toHaveTextContent('On')
    expect(screen.getByTestId('pinned-firstRunEnvironmentKeys')).toHaveTextContent(
      'Set by your administrator',
    )
    expect(on.querySelector('[role="switch"]')).toBeNull()
  })

  it("lists the model providers an administrator pointed elsewhere, else each one's own", async () => {
    const extra = (key: string, value: string | null, env: string): EffectiveSetting =>
      ({
        key,
        value,
        source: value ? 'environment' : 'default',
        pinned: value !== null,
        userEditable: false,
        env,
      }) as EffectiveSetting
    const none = settings()
    apiFetch.mockImplementation(() =>
      json({ settings: [...none.settings, extra('groqBaseUrl', null, 'GROQ_BASE_URL')] }),
    )
    render(<DeploymentSettings />)
    const plain = await screen.findByTestId('deployment-providerBaseUrls')
    expect(plain).toHaveTextContent("Each provider's own")
    expect(plain).not.toHaveTextContent('Set by your administrator')
    cleanup()

    apiFetch.mockImplementation(() =>
      json({
        settings: [
          ...none.settings,
          extra('openrouterBaseUrl', 'https://gw.example.com/openrouter/v1', 'OPENROUTER_BASE_URL'),
          extra('groqBaseUrl', 'https://gw.example.com/groq/v1', 'GROQ_BASE_URL'),
        ],
      }),
    )
    render(<DeploymentSettings />)
    const row = await screen.findByTestId('deployment-providerBaseUrls')
    expect(row).toHaveTextContent('OpenRouter: https://gw.example.com/openrouter/v1')
    expect(row).toHaveTextContent('Groq: https://gw.example.com/groq/v1')
    expect(row).toHaveTextContent('Set by your administrator')
    expect(row.querySelector('[role="switch"]')).toBeNull()
  })

  it('lets a person change a setting nobody pinned, and shows what the server saved', async () => {
    apiFetch.mockImplementation((url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        expect(url).toBe('/api/system/operator-settings/disableBrowserAutostart')
        expect(JSON.parse(String(init.body))).toEqual({ value: true })
        return json({
          setting: {
            ...settings().settings[1],
            value: true,
            source: 'user',
          },
        })
      }
      return json(settings())
    })
    render(<DeploymentSettings />)

    const toggle = await screen.findByRole('switch', {
      name: 'Start the browsers on a new install',
    })
    expect(toggle).toBeEnabled()
    expect(toggle).toHaveAttribute('aria-checked', 'true')
    expect(screen.queryByText('Set by your administrator')).toBeNull()

    await userEvent.click(toggle)
    await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'false'))
  })

  it('renders nothing when the server does not offer these settings', async () => {
    apiFetch.mockImplementation(() => json({ error: 'not found' }, 404))
    const { container } = render(<DeploymentSettings />)
    await waitFor(() => expect(apiFetch).toHaveBeenCalled())
    expect(container).toBeEmptyDOMElement()
  })

  it.each([
    ['answers 500', () => json({ error: 'boom' }, 500)],
    ['cannot be reached', () => Promise.reject(new TypeError('Failed to fetch'))],
  ])('says the settings could not be loaded when the server %s', async (_, answer) => {
    apiFetch.mockImplementation(answer)
    render(<DeploymentSettings />)
    expect(await screen.findByRole('status')).toHaveTextContent(
      'These settings could not be loaded.',
    )
  })
})
