// Native runtime setup: pick a provider, paste a key (or use a local Ollama
// model), then continue to pick a real team. Continue VERIFIES the credential
// before it stores anything — the same healthcheck the optional "Test connection"
// button runs — so a typo'd key, a revoked key, an unreachable provider, or a
// stopped Ollama surfaces HERE, while the key is still on screen, instead of in
// the user's first chat message. A failure is inline and offers "Continue anyway"
// so a genuinely offline user is never hard-blocked. The key is written to the encrypted
// vault via the runtime connect route — never directly. This step no longer
// creates a team: real team selection + deployment is the NEXT step (the user
// picks a template from the marketplace and deploys it).
//
// A key from the server's environment: while the administrator's
// `firstRunEnvironmentKeys` setting is on, each provider whose key the
// environment supplies reads "Set by the environment", with no key field and no
// ChatGPT sign-in to pick instead. Continue checks that key (at the provider's
// base URL, like a typed one) and connects with nothing stored, through the
// connect route's keyless reuse. With the setting off this step is unchanged.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronDown,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  Loader2,
  X,
} from 'lucide-react'

import { NATIVE_STEPS } from '../StepIndicator'
import { OnboardingGhost, OnboardingPrimary, OnboardingScreen } from '../OnboardingScreen'
import { ProviderIcon } from '../ProviderIcon'
import { FormattedAlert } from '@/features/shared/FormattedAlert'
import { CommandStream, useCommandLog } from '@/features/shared/CommandStream'
import { ChatGptConnected, ChatGptSignIn } from '@/features/runtimes/ChatGptSignIn'
import { InstalledAck } from '@/features/runtimes/InstalledAck'
import {
  connectRuntime,
  fetchFirstRunEnvironmentProviders,
  fetchProviderModels,
  fetchProviderModelsWithKey,
  fetchRuntimes,
  healthcheckNativeKey,
  installRuntime,
  setNativeLeaderModel,
} from '@clawboo/control-client'
import { getKeyUrl, RUNTIME_CATALOG } from '@/features/runtimes/runtimeCatalog'
import {
  findNativeModelLabel,
  nativeLeaderModelFor,
  nativeModelGroupsFor,
  OLLAMA_FALLBACK_MODEL,
} from '@/lib/nativeModelCatalog'
import { NATIVE_MORE_PROVIDERS, nativeMoreProvider } from '@/lib/nativeProviders'
import { useOllamaModels } from '@/lib/useOllamaModels'
import { useOpenRouterModels } from '@/lib/useOpenRouterModels'
import { Select } from '@/features/shared/Select'
import { withTerminalName } from '@/features/runtimes/useTerminalCommand'

const muted = (o: number) => `rgb(var(--foreground-rgb) / ${o})`

type Provider = 'anthropic' | 'openai' | 'openrouter' | 'ollama'

const PROVIDERS: { id: Exclude<Provider, 'ollama'>; name: string; placeholder: string }[] = [
  { id: 'anthropic', name: 'Anthropic', placeholder: 'sk-ant-…' },
  { id: 'openai', name: 'OpenAI', placeholder: 'sk-…' },
  { id: 'openrouter', name: 'OpenRouter', placeholder: 'sk-or-…' },
]

/** The provider grid — the three key-based providers plus local Ollama. OpenAI
 *  leads (the most common choice + the ChatGPT-subscription path). */
const PROVIDER_CARDS: { id: Provider; name: string; desc: string }[] = [
  { id: 'openai', name: 'OpenAI', desc: 'GPT models' },
  { id: 'anthropic', name: 'Anthropic', desc: 'Claude models' },
  { id: 'openrouter', name: 'OpenRouter', desc: 'Any model, one key' },
  { id: 'ollama', name: 'Ollama', desc: 'Local · no key needed' },
]

/**
 * What the key ACTUALLY unlocks, per the runtime descriptors — do not overstate it.
 * Clawboo Native accepts any of its ten providers (its `altEnvVars` span them all).
 * OpenClaw reuses the key via auto-configure. Hermes and Claude Code are reused only
 * where their own env-var matches (Claude Code is `ANTHROPIC_API_KEY`-only; Hermes
 * takes OpenRouter/Anthropic/OpenAI), hence "when they run on the same provider".
 * Codex is deliberately ABSENT: it is `authKind: 'oauth'` with `envVar: null`, so no
 * API key ever powers it. The previous copy claimed "every runtime on that provider
 * (Claude Code, Hermes, and more)", which read as a blanket promise and was wrong for
 * e.g. an OpenRouter key. Don't restore it.
 */
const CONNECT_SUBTITLE =
  'Start with one provider. You can connect as many as you like, now or later. ' +
  "A key powers Clawboo Native, your team's built-in runtime, and is reused by " +
  'OpenClaw, Hermes and Claude Code when they run on the same provider. ' +
  "Next, you'll pick and deploy your first team."

/** The key-based providers this step offers, in the order it shows them: the
 *  primary cards, then "More providers". The first one the environment supplies
 *  is picked for the person when first run takes keys from the environment. */
const KEYED_PROVIDER_ORDER: string[] = [
  ...PROVIDER_CARDS.filter((p) => p.id !== 'ollama').map((p) => p.id),
  ...NATIVE_MORE_PROVIDERS.map((p) => p.id),
]

type TestState = { phase: 'idle' | 'testing' | 'ok' | 'fail'; message?: string }

/** Continue runs two awaits back to back — verify the credential, then store it.
 *  Naming the phase lets the CTA say which one is in flight. */
type SubmitPhase = 'idle' | 'verifying' | 'connecting'

const NO_MODELS: { id: string; label: string }[] = []

/** Where to get Ollama when the local daemon isn't answering. */
const OLLAMA_DOWNLOAD_URL = 'https://ollama.com/download'

/** A copy-able terminal command line (the RuntimeConnectionCard login-command idiom). */
function CommandRow({
  command,
  copied,
  onCopy,
}: {
  command: string
  copied?: boolean
  onCopy?: () => void
}) {
  return (
    <div
      className="flex items-center justify-between gap-2 rounded-lg border border-border px-3 py-2"
      style={{ background: 'var(--code-block-bg)' }}
    >
      <code className="font-mono text-[12.5px]" style={{ color: 'var(--foreground)' }}>
        {command}
      </code>
      {onCopy ? (
        <button
          type="button"
          aria-label="Copy command"
          onClick={onCopy}
          className="rounded-md p-1 text-foreground/40 transition-colors hover:text-foreground/70"
          style={{ background: 'transparent', border: 'none', cursor: 'pointer' }}
        >
          {copied ? <Check size={14} /> : <Copy size={14} />}
        </button>
      ) : null}
    </div>
  )
}

/** A provider card's line when the server's environment supplies its key. */
function SetByEnvironment({ testId, size }: { testId: string; size: number }) {
  return (
    <span
      className="flex items-center gap-1 truncate font-medium"
      style={{ color: 'var(--mint)', fontSize: size }}
      data-testid={testId}
    >
      <Check size={size} strokeWidth={2.5} /> Set by the environment
    </span>
  )
}

export interface ConfigureNativeStepProps {
  /** Fired with the connected provider + chosen model once the key is stored in
   *  the vault. The wizard then advances to real team selection. */
  onConnected: (provider: string, model: string) => void
  /** Back to the welcome step. */
  onBack: () => void
}

export function ConfigureNativeStep({ onConnected, onBack }: ConfigureNativeStepProps) {
  // How `codex` is typed in a terminal: the full path when Clawboo installed it.
  // Taken from the Codex status this step already reads (refreshCodex).
  const [codexCommand, setCodexCommand] = useState('codex')
  // A non-ollama provider id — one of the primary cards OR an extra ("more") provider.
  const [provider, setProvider] = useState<string>('openai')
  const [useOllama, setUseOllama] = useState(false)
  // The providers whose key the server's environment supplies, by id, with the
  // variable that holds it (a name, never the value). Empty unless the
  // administrator's `firstRunEnvironmentKeys` setting is on.
  const [envProviders, setEnvProviders] = useState<ReadonlyMap<string, string>>(() => new Map())
  const fromEnv = !useOllama && envProviders.has(provider)
  const [showMore, setShowMore] = useState(false)
  const [apiKey, setApiKey] = useState('')
  const [showKey, setShowKey] = useState(false)
  const [test, setTest] = useState<TestState>({ phase: 'idle' })
  const [submitPhase, setSubmitPhase] = useState<SubmitPhase>('idle')
  const submitting = submitPhase !== 'idle'
  const [error, setError] = useState<string | null>(null)
  // A FAILED pre-advance verification: the reason, kept separate from `error`
  // (which is a hard connect failure). Only this one offers "Continue anyway" —
  // a connect failure stored nothing, so there is nothing to continue past.
  const [verifyFail, setVerifyFail] = useState<string | null>(null)
  // Set with `verifyFail` when Ollama answered but hasn't pulled the chosen model:
  // the fix is a pull, not a restart.
  const [missingModel, setMissingModel] = useState<string | null>(null)
  // This step is taller than a laptop viewport, and the failure lands at the very
  // bottom — on a fresh 1280x900 the override sat ~18px under the fold, so the
  // refusal could read as "the button did nothing". Bring it into view.
  const verifyFailRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    if (verifyFail) verifyFailRef.current?.scrollIntoView?.({ block: 'nearest' })
  }, [verifyFail])
  // The OpenAI card offers TWO auth methods: Sign in with ChatGPT (Recommended —
  // uses the subscription via the Codex runtime, no API key) and an API key. The
  // ChatGPT method is the default: it's the economical path, and OpenAI is the one
  // provider where "I pay for ChatGPT" ≠ "I have an API key". Codex login is
  // TERMINAL-only (`codex login`) — clawboo never automates the OAuth exchange; the
  // panel shows the command and probes `connectionState` until it reads `ready`.
  const [authMethod, setAuthMethod] = useState<'chatgpt' | 'api-key'>('chatgpt')
  const [codexPhase, setCodexPhase] = useState<
    'checking' | 'not-installed' | 'needs-login' | 'ready'
  >('checking')
  // Track the live phase so a re-probe can read the last SETTLED answer without
  // re-subscribing the callback (the onLoggedInRef precedent).
  const codexPhaseRef = useRef(codexPhase)
  codexPhaseRef.current = codexPhase
  // A key the environment supplies is the OpenAI method: there is no other to pick.
  const chatgptActive = !useOllama && provider === 'openai' && authMethod === 'chatgpt' && !fromEnv

  const refreshCodex = useCallback(async () => {
    // Only flash the spinner on a COLD probe; a re-probe (e.g. toggling the
    // auth method back to ChatGPT) keeps the current settled state visible until
    // the fresh answer lands — no flicker, and no dropped confirmation.
    if (codexPhaseRef.current === 'checking') setCodexPhase('checking')
    const statuses = await fetchRuntimes() // defensive: [] on ANY failure
    const codex = statuses.find((s) => s.id === 'codex')
    if (statuses.length === 0 || !codex) {
      // `/api/runtimes` ALWAYS includes codex when it succeeds, so an empty list
      // / missing entry means the probe FAILED — never proof codex is missing.
      // Don't collapse "couldn't check" into the alarming "install codex" state:
      // keep a known-good answer, else fall to the sign-in state (Re-check there).
      setCodexPhase((prev) => (prev === 'ready' || prev === 'not-installed' ? prev : 'needs-login'))
      return
    }
    if (codex.terminalCommand) setCodexCommand(codex.terminalCommand)
    setCodexPhase(
      codex.installed === false
        ? 'not-installed'
        : codex.connectionState === 'ready'
          ? 'ready'
          : 'needs-login',
    )
  }, [])

  // Install-if-missing chaining: a real button-driven install (the same SSE the
  // Runtimes card uses), auto-advancing to the sign-in state on completion.
  const [installingCodex, setInstallingCodex] = useState(false)
  const [justInstalledCodex, setJustInstalledCodex] = useState(false)
  const [installError, setInstallError] = useState<string | null>(null)
  const installLog = useCommandLog()
  const installCodex = useCallback(async () => {
    setInstallingCodex(true)
    setInstallError(null)
    installLog.clear()
    installRuntime('codex', {
      onProgress: (e) => installLog.append(typeof e.message === 'string' ? e.message : undefined),
      onOutput: (e) => installLog.append(typeof e.line === 'string' ? e.line : undefined),
      onComplete: () => {
        setInstallingCodex(false)
        setJustInstalledCodex(true) // acknowledge the install before the sign-in
        void refreshCodex() // installed → needs-login → the sign-in button
      },
      onError: (e) => {
        setInstallingCodex(false)
        setInstallError(typeof e.message === 'string' ? e.message : 'Install failed.')
      },
    })
  }, [installLog, refreshCodex])

  // Probe the Codex login whenever the ChatGPT method becomes active.
  useEffect(() => {
    if (chatgptActive) void refreshCodex()
  }, [chatgptActive, refreshCodex])
  // The chosen leader model (native-format id). Defaults to the provider's strongest
  // curated pick; the seed uses it for the starter leader AND the universal Boo Zero.
  const [model, setModel] = useState<string>(() => nativeLeaderModelFor('anthropic'))

  const effectiveProvider: string = useOllama ? 'ollama' : provider
  // OpenRouter's model list is fetched live from its public catalog; every OTHER
  // keyed provider (Anthropic, OpenAI, Google, xAI, Groq, …) is fetched live using
  // the JUST-TYPED key (never stored — the same one-shot-fetch precedent as "Test
  // connection"), so the picker shows the real, current model list. Ollama lists
  // the models the local daemon has actually pulled.
  const openrouter = useOpenRouterModels()
  const ollama = useOllamaModels(useOllama)
  // Each list is kept with the provider it lists, so right after a switch the
  // step neither shows nor picks from the previous provider's models while the
  // new provider's list loads (or when it comes back empty).
  const [live, setLive] = useState<{ provider: string; models: { id: string; label: string }[] }>({
    provider: '',
    models: NO_MODELS,
  })
  const liveModels = live.provider === provider ? live.models : NO_MODELS

  useEffect(() => {
    // Ollama is local (no list to fetch); OpenRouter has its own keyless public
    // list. Every other provider enumerates its models with the typed key.
    if (useOllama || provider === 'openrouter') {
      setLive({ provider, models: NO_MODELS })
      return
    }
    // A key from the environment: the server lists the models with it, so the
    // browser never holds it.
    if (fromEnv) {
      let cancelled = false
      void fetchProviderModels(provider).then((models) => {
        if (!cancelled) setLive({ provider, models })
      })
      return () => {
        cancelled = true
      }
    }
    const key = apiKey.trim()
    if (key.length < 20) {
      // Wait for a plausibly-complete key before sending it.
      setLive({ provider, models: NO_MODELS })
      return
    }
    let cancelled = false
    const timer = setTimeout(() => {
      void fetchProviderModelsWithKey(provider, key).then((models) => {
        if (!cancelled) setLive({ provider, models })
      })
    }, 700)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [provider, apiKey, useOllama, fromEnv])

  // Once a live list loads, ensure a REAL model is selected — the static
  // recommended default for an extra provider may not be a current model id.
  // Self-stabilizing: once `model` is a live id the condition is false, so
  // including `model` in the deps can't loop; a user pick is always in the list.
  useEffect(() => {
    if (liveModels.length > 0 && !liveModels.some((m) => m.id === model)) {
      setModel(liveModels[0]!.id)
    }
  }, [liveModels, model])

  // The same rule for Ollama's pulled models, except the pick is the one the
  // server would give a new agent (llama3.2 when pulled, else the newest model
  // that can use tools), never just the first row.
  const ollamaModels = useOllama ? ollama.models : NO_MODELS
  const ollamaRecommended = ollama.recommendedModel
  useEffect(() => {
    if (ollamaModels.length > 0 && !ollamaModels.some((m) => m.id === model)) {
      setModel(ollamaRecommended ?? ollamaModels[0]!.id)
    }
  }, [ollamaModels, ollamaRecommended, model])
  // Ollama answered with no chat model at all: nothing in the list could run.
  // A failed Continue that named the missing model says the same thing more
  // precisely, so it takes the notice's place rather than repeating it.
  const ollamaHasNoChatModel =
    useOllama && ollama.reachable === true && ollamaModels.length === 0 && !missingModel

  const modelOptions =
    effectiveProvider === 'openrouter'
      ? openrouter.models
      : ollamaModels.length > 0
        ? ollamaModels
        : liveModels.length > 0
          ? liveModels
          : (nativeModelGroupsFor(effectiveProvider)[0]?.models ?? [])
  const modelSelectOptions = useMemo(() => {
    const base = modelOptions.map((m) => ({ value: m.id, label: m.label }))
    // Guarantee the current selection is present so the trigger shows it (the
    // default id can briefly precede the live list, or be a custom id).
    if (model && !base.some((o) => o.value === model)) {
      base.unshift({ value: model, label: findNativeModelLabel(model) ?? model })
    }
    return base
  }, [modelOptions, model])
  const moreProvider = nativeMoreProvider(provider)
  const placeholder =
    moreProvider?.placeholder ?? PROVIDERS.find((p) => p.id === provider)?.placeholder ?? 'sk-…'
  const keyUrl = moreProvider?.keyUrl ?? getKeyUrl(provider)
  const canSubmit =
    useOllama || fromEnv || (chatgptActive ? codexPhase === 'ready' : apiKey.trim().length > 0)

  // Editing the key invalidates BOTH the verdict and the failure it produced —
  // that's what makes `test.phase === 'ok'` a sound "this exact key verified".
  // The count goes up with every such change, so a Test still in flight for the
  // old key cannot mark the new one verified when its answer lands.
  const credentialRef = useRef(0)
  const resetTest = useCallback(() => {
    credentialRef.current += 1
    setTest({ phase: 'idle' })
    setVerifyFail(null)
    setMissingModel(null)
  }, [])

  // Set once the person picks a provider, so the environment's answer, which
  // arrives after the first paint, never takes their choice away.
  const userPickedRef = useRef(false)
  const chooseProvider = useCallback(
    (id: string) => {
      if (id === 'ollama') {
        setUseOllama(true)
      } else {
        setUseOllama(false)
        setProvider(id)
      }
      setModel(nativeLeaderModelFor(id)) // switch to the new provider's recommended model
      resetTest()
      setError(null)
    },
    [resetTest],
  )
  const selectProvider = useCallback(
    (id: string) => {
      userPickedRef.current = true
      chooseProvider(id)
    },
    [chooseProvider],
  )

  // Which providers the environment supplies, while first run takes keys from it.
  // The first one in the step's own order is picked, unless the person already
  // picked one, and "More providers" opens when it is there.
  useEffect(() => {
    let cancelled = false
    void fetchFirstRunEnvironmentProviders().then((list) => {
      if (cancelled) return
      const offered = new Map(
        list
          .filter((p) => KEYED_PROVIDER_ORDER.includes(p.id))
          .map((p) => [p.id, p.envVar ?? ''] as const),
      )
      if (offered.size === 0) return
      setEnvProviders(offered)
      if (userPickedRef.current) return
      const first = KEYED_PROVIDER_ORDER.find((id) => offered.has(id))
      if (!first) return
      if (nativeMoreProvider(first)) setShowMore(true)
      chooseProvider(first)
    })
    return () => {
      cancelled = true
    }
  }, [chooseProvider])

  // The environment's answer can turn the selected provider's key into the
  // server's after someone already tested a typed one. That verdict was about
  // the typed key, so it goes, and Continue checks the environment's key first.
  useEffect(() => {
    resetTest()
  }, [fromEnv, resetTest])

  // For Ollama the check covers the model too, so a different pick needs a new
  // one. A key provider's verdict is about the key alone and stands.
  const selectModel = useCallback(
    (id: string) => {
      setModel(id)
      if (!useOllama) return
      resetTest()
    },
    [useOllama, resetTest],
  )

  const handleTest = useCallback(async () => {
    const credential = credentialRef.current
    setTest({ phase: 'testing' })
    setError(null)
    const r = await healthcheckNativeKey(effectiveProvider, apiKey.trim())
    // The key changed while this one was being checked: this answer is not about it.
    if (credentialRef.current !== credential) return
    setTest(
      r.ok ? { phase: 'ok' } : { phase: 'fail', message: r.error ?? 'Could not verify the key.' },
    )
  }, [effectiveProvider, apiKey])

  const handleSubmit = useCallback(
    async (opts?: { skipVerify?: boolean }) => {
      if (!canSubmit || submitting) return
      // The ChatGPT method: Codex is ALREADY connected (the user's own `codex login`,
      // verified via the status probe) — there is no key to store and no native leader
      // model to record (Codex runs the ChatGPT account default). Just advance with
      // 'codex' as the primary so the team deploy defaults every agent to it.
      if (chatgptActive) {
        onConnected('codex', '')
        return
      }
      setError(null)
      setVerifyFail(null)
      setMissingModel(null)
      // 0. Verify the credential BEFORE storing it — one models-list GET, the key
      //    never persisted by that route. Skipped when "Test connection" already
      //    verified THIS key (resetTest/selectProvider clear `ok`, so it can only
      //    describe the current provider + key), and when the user overrode a
      //    failure with "Continue anyway".
      if (!opts?.skipVerify && test.phase !== 'ok') {
        setSubmitPhase('verifying')
        // Ollama also checks the chosen model is pulled; a key provider ignores it.
        // A key from the environment sends none: the server checks the key it holds.
        const h = await healthcheckNativeKey(
          effectiveProvider,
          fromEnv ? '' : apiKey.trim(),
          useOllama ? model : undefined,
        )
        if (!h.ok) {
          const message = h.error ?? 'Could not verify the key.'
          setSubmitPhase('idle')
          setTest({ phase: 'fail', message })
          setVerifyFail(message)
          setMissingModel(h.missingModel ?? null)
          return
        }
        // Record the verdict so a retry after a failed connect doesn't re-probe.
        setTest({ phase: 'ok' })
      }
      setSubmitPhase('connecting')
      // 1. Store the key in the encrypted vault (the multi-provider native slot).
      //    A key from the environment sends none, which connects on the key the
      //    server already holds and stores nothing (the connect route's keyless reuse).
      const c = await connectRuntime(
        'clawboo-native',
        fromEnv ? '' : apiKey.trim(),
        effectiveProvider,
      )
      if (!c.ok) {
        setSubmitPhase('idle')
        setError(c.error ?? 'Failed to save the key')
        return
      }
      // 2. Record the chosen leader model so the universal Boo Zero runs on it
      //    (best-effort — a failure just falls back to the per-provider default).
      if (model) void setNativeLeaderModel(effectiveProvider, model)
      setSubmitPhase('idle')
      // 3. Advance to real team selection (the next step deploys a real team).
      onConnected(effectiveProvider, model)
    },
    [
      canSubmit,
      submitting,
      chatgptActive,
      apiKey,
      effectiveProvider,
      fromEnv,
      useOllama,
      model,
      onConnected,
      test.phase,
    ],
  )

  // The server's ollama failure is almost always the generic "Could not reach
  // ollama.", which the panel's own copy already says (and says better, since it
  // also says what to do). Surface the raw reason only when it carries something
  // we aren't already saying — never swallow an unexpected one.
  const ollamaDetail = verifyFail && !/could not reach/i.test(verifyFail) ? verifyFail : null

  return (
    <OnboardingScreen
      testId="configure-native-step"
      step="connect"
      steps={NATIVE_STEPS}
      eyebrow="Connect a provider"
      title="Connect your AI provider"
      subtitle={CONNECT_SUBTITLE}
      footer={
        <div className="flex items-center justify-between">
          <OnboardingGhost testId="native-back" onClick={onBack} disabled={submitting}>
            <ArrowLeft size={15} /> Back
          </OnboardingGhost>
          <OnboardingPrimary
            testId="native-continue"
            onClick={() => void handleSubmit()}
            disabled={!canSubmit || submitting}
          >
            {submitting ? <Loader2 size={16} className="animate-spin" /> : null}
            {submitPhase === 'verifying'
              ? 'Verifying…'
              : submitPhase === 'connecting'
                ? 'Connecting…'
                : 'Continue'}
            {!submitting && <ArrowRight size={16} />}
          </OnboardingPrimary>
        </div>
      }
    >
      {/* Provider cards */}
      <div className="grid grid-cols-2 gap-3" role="radiogroup" aria-label="Provider">
        {PROVIDER_CARDS.map((p) => {
          const active = p.id === 'ollama' ? useOllama : !useOllama && provider === p.id
          return (
            <button
              key={p.id}
              type="button"
              role="radio"
              aria-checked={active}
              data-testid={`native-provider-${p.id}`}
              onClick={() => selectProvider(p.id)}
              disabled={submitting}
              className={[
                'group flex items-center gap-3 rounded-2xl border p-4 text-left',
                'transition-[transform,border-color,box-shadow,background-color] duration-150',
                'disabled:pointer-events-none disabled:opacity-60',
                active
                  ? ''
                  : 'border-border bg-surface hover:-translate-y-px hover:border-foreground/20',
              ].join(' ')}
              style={{
                cursor: submitting ? 'not-allowed' : 'pointer',
                ...(active
                  ? {
                      borderColor: 'var(--primary)',
                      background: 'rgb(var(--primary-rgb) / 0.05)',
                      boxShadow: '0 0 0 1px var(--primary)',
                    }
                  : { boxShadow: 'var(--shadow-raised)' }),
              }}
            >
              <ProviderIcon id={p.id} size={38} />
              <span className="min-w-0">
                <span
                  className="block truncate text-[14px] font-semibold"
                  style={{ color: 'var(--foreground)' }}
                >
                  {p.name}
                </span>
                {envProviders.has(p.id) ? (
                  <SetByEnvironment testId={`native-provider-${p.id}-env`} size={12} />
                ) : (
                  <span className="block truncate text-[12px]" style={{ color: muted(0.5) }}>
                    {p.desc}
                  </span>
                )}
              </span>
            </button>
          )
        })}
      </div>

      {/* More providers — the extra OpenAI-compatible providers native supports,
          each with its own direct key. Collapsed by default to keep the primary
          choices front-and-center. */}
      <div className="mt-3">
        <button
          type="button"
          data-testid="native-more-providers-toggle"
          aria-expanded={showMore}
          onClick={() => setShowMore((v) => !v)}
          disabled={submitting}
          className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-dashed border-border py-2.5 text-[13px] font-medium transition-colors hover:border-foreground/25 disabled:pointer-events-none disabled:opacity-60"
          style={{ color: muted(0.6), cursor: submitting ? 'not-allowed' : 'pointer' }}
        >
          More providers
          <ChevronDown
            size={15}
            style={{
              transform: showMore ? 'rotate(180deg)' : 'none',
              transition: 'transform 150ms',
            }}
          />
        </button>
        {showMore ? (
          <div
            className="mt-3 grid grid-cols-2 gap-2.5"
            role="radiogroup"
            aria-label="More providers"
          >
            {NATIVE_MORE_PROVIDERS.map((p) => {
              const active = !useOllama && provider === p.id
              return (
                <button
                  key={p.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  data-testid={`native-provider-${p.id}`}
                  onClick={() => selectProvider(p.id)}
                  disabled={submitting}
                  className={[
                    'group flex items-center gap-2.5 rounded-xl border p-3 text-left',
                    'transition-[transform,border-color,box-shadow,background-color] duration-150',
                    'disabled:pointer-events-none disabled:opacity-60',
                    active
                      ? ''
                      : 'border-border bg-surface hover:-translate-y-px hover:border-foreground/20',
                  ].join(' ')}
                  style={{
                    cursor: submitting ? 'not-allowed' : 'pointer',
                    ...(active
                      ? {
                          borderColor: 'var(--primary)',
                          background: 'rgb(var(--primary-rgb) / 0.05)',
                          boxShadow: '0 0 0 1px var(--primary)',
                        }
                      : { boxShadow: 'var(--shadow-raised)' }),
                  }}
                >
                  <ProviderIcon id={p.id} size={30} />
                  <span className="min-w-0">
                    <span
                      className="block truncate text-[13px] font-semibold"
                      style={{ color: 'var(--foreground)' }}
                    >
                      {p.name}
                    </span>
                    {envProviders.has(p.id) ? (
                      <SetByEnvironment testId={`native-provider-${p.id}-env`} size={11.5} />
                    ) : (
                      <span className="block truncate text-[11.5px]" style={{ color: muted(0.5) }}>
                        {p.desc}
                      </span>
                    )}
                  </span>
                </button>
              )
            })}
          </div>
        ) : null}
      </div>

      {/* OpenAI auth method — API key vs Sign in with ChatGPT (Recommended: the
          economical path; a ChatGPT subscription is NOT an API key). The ChatGPT
          method connects the CODEX runtime via the user's own terminal `codex
          login` — clawboo never automates the OAuth exchange. */}
      {!useOllama && provider === 'openai' && !fromEnv ? (
        <div
          className="mt-5 grid grid-cols-2 gap-3"
          role="radiogroup"
          aria-label="OpenAI auth method"
        >
          {[
            {
              id: 'chatgpt' as const,
              title: 'Sign in with ChatGPT',
              sub: 'Uses your ChatGPT subscription · no API key needed',
              recommended: true,
            },
            {
              id: 'api-key' as const,
              title: 'API key',
              sub: 'OpenAI Platform billing',
              recommended: false,
            },
          ].map((m) => {
            const active = authMethod === m.id
            return (
              <button
                key={m.id}
                type="button"
                role="radio"
                aria-checked={active}
                data-testid={`native-auth-${m.id}`}
                onClick={() => setAuthMethod(m.id)}
                disabled={submitting}
                className={[
                  'flex flex-col items-start gap-1 rounded-2xl border p-4 text-left',
                  'transition-[transform,border-color,box-shadow,background-color] duration-150',
                  'disabled:pointer-events-none disabled:opacity-60',
                  active
                    ? ''
                    : 'border-border bg-surface hover:-translate-y-px hover:border-foreground/20',
                ].join(' ')}
                style={{
                  cursor: submitting ? 'not-allowed' : 'pointer',
                  ...(active
                    ? {
                        borderColor: 'var(--primary)',
                        background: 'rgb(var(--primary-rgb) / 0.05)',
                        boxShadow: '0 0 0 1px var(--primary)',
                      }
                    : {}),
                }}
              >
                <span className="flex items-center gap-2">
                  <span
                    className="text-[13px] font-semibold"
                    style={{ color: 'var(--foreground)' }}
                  >
                    {m.title}
                  </span>
                  {m.recommended ? (
                    <span
                      className="rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide"
                      style={{ background: 'rgb(var(--mint-rgb) / 0.14)', color: 'var(--mint)' }}
                    >
                      Recommended
                    </span>
                  ) : null}
                </span>
                <span className="text-[11.5px] leading-snug" style={{ color: muted(0.5) }}>
                  {m.sub}
                </span>
              </button>
            )
          })}
        </div>
      ) : null}

      {/* Sign in with ChatGPT — the Codex login panel. Terminal-login + Re-check
          (the exact oauth pattern RuntimeConnectionCard ships in Settings). */}
      {chatgptActive ? (
        <div className="mt-5 flex flex-col gap-2.5" data-testid="native-chatgpt-panel">
          {codexPhase === 'checking' ? (
            <p className="flex items-center gap-2 text-[13px]" style={{ color: muted(0.55) }}>
              <Loader2 size={13} className="animate-spin" /> Checking your Codex sign-in…
            </p>
          ) : codexPhase === 'ready' ? (
            <ChatGptConnected
              testId="native-chatgpt-ready"
              detail="Your team will run on your ChatGPT subscription. No API key needed."
            />
          ) : codexPhase === 'not-installed' ? (
            <>
              <FormattedAlert tone="info">
                Install the Codex CLI first, then sign in with your ChatGPT account.
              </FormattedAlert>
              {installingCodex ? (
                <>
                  <p
                    className="flex items-center gap-2 text-[12.5px]"
                    style={{ color: muted(0.55) }}
                  >
                    <Loader2 size={13} className="animate-spin" /> Installing Codex…
                  </p>
                  <CommandStream
                    log={installLog}
                    placeholder="Starting install…"
                    maxHeight={140}
                    testId="native-codex-install-log"
                  />
                </>
              ) : (
                <div className="flex items-center gap-2">
                  <OnboardingPrimary
                    testId="native-codex-install"
                    onClick={() => void installCodex()}
                  >
                    Install Codex
                  </OnboardingPrimary>
                </div>
              )}
              {installError ? <FormattedAlert tone="error">{installError}</FormattedAlert> : null}
              <CommandRow
                command={RUNTIME_CATALOG.codex.installCommand ?? 'npm install -g @openai/codex@0'}
              />
            </>
          ) : (
            <>
              {justInstalledCodex && (
                <InstalledAck name="Codex" testId="native-codex-installed-ack" />
              )}
              {/* One-click sign-in: the local server runs `codex login` (the CLI
                  opens the browser itself); success re-probes automatically. The
                  manual command surfaces inside the flow's failure states. */}
              <ChatGptSignIn
                tool="codex"
                loginCommand={withTerminalName(
                  RUNTIME_CATALOG.codex.loginCommand ?? 'codex login',
                  'codex',
                  codexCommand,
                )}
                onLoggedIn={() => void refreshCodex()}
              />
              <div>
                <button
                  type="button"
                  data-testid="native-chatgpt-recheck"
                  onClick={() => void refreshCodex()}
                  className="inline-flex items-center gap-1.5 text-[12px] font-medium underline-offset-4 transition-colors hover:underline"
                  style={{
                    color: muted(0.5),
                    background: 'transparent',
                    border: 'none',
                    cursor: 'pointer',
                  }}
                >
                  Already signed in? Re-check
                </button>
              </div>
            </>
          )}
        </div>
      ) : null}

      {/* API key (hidden when using Ollama or the ChatGPT sign-in method). A key
          from the environment has nothing to type, and nothing to store over it. */}
      {fromEnv ? (
        <div
          className="surface-raised-tier mt-5 flex items-start gap-3 rounded-xl px-3.5 py-3"
          data-testid="native-env-key"
        >
          <span
            className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full"
            style={{ background: 'var(--mint)', color: 'var(--background)' }}
          >
            <Check size={12} strokeWidth={3} />
          </span>
          <span className="min-w-0">
            <span
              className="block text-[13px] font-semibold"
              style={{ color: 'var(--foreground)' }}
            >
              Set by the environment
            </span>
            <span className="block text-[12.5px] leading-snug" style={{ color: muted(0.55) }}>
              This server supplies the key
              {envProviders.get(provider) ? (
                <>
                  {' '}
                  in <code className="font-mono">{envProviders.get(provider)}</code>
                </>
              ) : null}
              , so there is nothing to type here. Continue checks that it works.
            </span>
          </span>
        </div>
      ) : !useOllama && !chatgptActive ? (
        <div className="mt-5 flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <label
              htmlFor="native-api-key-input"
              className="font-mono text-[11px] uppercase tracking-[0.14em]"
              style={{ color: muted(0.5) }}
            >
              API Key
            </label>
            {keyUrl ? (
              <a
                href={keyUrl}
                target="_blank"
                rel="noreferrer noopener"
                data-testid="native-get-key"
                className="inline-flex items-center gap-1 text-[12px] font-medium underline-offset-2 hover:underline"
                style={{ color: 'var(--primary)' }}
              >
                Get a key <ExternalLink size={11} />
              </a>
            ) : null}
          </div>
          <div className="relative">
            <input
              id="native-api-key-input"
              data-testid="native-api-key"
              type={showKey ? 'text' : 'password'}
              value={apiKey}
              onChange={(e) => {
                setApiKey(e.target.value)
                resetTest()
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && canSubmit) void handleSubmit()
              }}
              placeholder={placeholder}
              spellCheck={false}
              autoComplete="off"
              disabled={submitting}
              aria-label="Native provider API key"
              className="w-full rounded-xl border border-border bg-field px-4 py-3.5 pr-11 font-mono text-[14px] text-foreground outline-none transition focus:border-primary focus:ring-4 focus:ring-primary/15 disabled:opacity-50 placeholder:text-foreground/30"
            />
            <button
              type="button"
              tabIndex={-1}
              aria-label={showKey ? 'Hide API key' : 'Show API key'}
              onClick={() => setShowKey((s) => !s)}
              className="absolute right-3 top-1/2 -translate-y-1/2 rounded-md p-1 text-foreground/40 transition-colors hover:text-foreground/70"
              style={{ background: 'transparent', border: 'none', cursor: 'pointer' }}
            >
              {showKey ? <EyeOff size={16} /> : <Eye size={16} />}
            </button>
          </div>

          {/* Test connection */}
          <div className="mt-1 flex items-center gap-3">
            <button
              type="button"
              data-testid="native-test-connection"
              disabled={!apiKey.trim() || test.phase === 'testing' || submitting}
              onClick={() => void handleTest()}
              className="inline-flex items-center gap-1.5 text-[13px] font-medium underline-offset-4 transition-colors hover:underline disabled:no-underline disabled:opacity-40"
              style={{
                color: muted(0.55),
                background: 'transparent',
                border: 'none',
                cursor: 'pointer',
              }}
            >
              {test.phase === 'testing' ? <Loader2 size={13} className="animate-spin" /> : null}
              Test connection
            </button>
            {test.phase === 'ok' ? (
              <span
                className="flex items-center gap-1 text-[13px]"
                style={{ color: 'var(--mint)' }}
              >
                <Check size={14} /> Key works
              </span>
            ) : null}
            {test.phase === 'fail' ? (
              <span
                className="flex items-center gap-1 text-[13px]"
                style={{ color: 'var(--primary)' }}
              >
                <X size={14} /> {test.message}
              </span>
            ) : null}
          </div>
        </div>
      ) : useOllama ? (
        <div className="mt-5 flex flex-col gap-2">
          <p className="text-[13px] leading-relaxed" style={{ color: muted(0.55) }}>
            No key needed. Clawboo will run your agents on a model you have pulled into Ollama. Make
            sure Ollama is running before you continue.
          </p>
          {ollamaHasNoChatModel ? (
            <div className="flex flex-col gap-2" data-testid="native-ollama-no-models">
              <FormattedAlert tone="warning">
                <span className="font-semibold">Ollama is running, but has no chat model yet.</span>{' '}
                Embedding models can&rsquo;t run agents. Pull one, then check again.
              </FormattedAlert>
              <CommandRow command={`ollama pull ${OLLAMA_FALLBACK_MODEL}`} />
              <div>
                <OnboardingGhost
                  testId="native-ollama-check-again"
                  onClick={() => void ollama.refresh()}
                  disabled={ollama.checking || submitting}
                >
                  {ollama.checking ? <Loader2 size={14} className="animate-spin" /> : null}
                  Check again
                </OnboardingGhost>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Model — the leader model for this provider (used for the starter team + Boo
          Zero). Hidden for the ChatGPT method: Codex runs the account default, and
          showing a picker whose choice can't take effect would mislead. */}
      {modelOptions.length > 0 && !chatgptActive ? (
        <div className="mt-5 flex flex-col gap-2">
          <span
            className="font-mono text-[11px] uppercase tracking-[0.14em]"
            style={{ color: muted(0.5) }}
          >
            Model
          </span>
          <Select
            data-testid="native-model-select"
            value={model}
            onChange={selectModel}
            options={modelSelectOptions}
            disabled={submitting}
            searchable={modelSelectOptions.length > 10}
            searchPlaceholder="Search models…"
          />
          <p
            className="text-[12px] leading-relaxed"
            style={{ color: muted(0.45) }}
            data-testid="native-model-hint"
          >
            {/* Ollama specialists stay on this model rather than a cheaper one:
                it is one the machine has pulled, and local runs cost nothing. */}
            {useOllama
              ? 'Sets the model for every agent you add, the lead and the specialists alike. '
              : 'Sets the model for your coordinating lead. The specialists you add default to a faster, cheaper model. '}
            You can change any agent&rsquo;s model later, and connect more providers anytime in
            Settings &rarr; Providers.
          </p>
        </div>
      ) : null}

      {/* Failed pre-advance verification — the reason, plus the two ways out:
          fix the credential (the field is right there) or override deliberately.
          Never a hard block: a user whose machine simply can't reach the provider
          right now must still be able to finish onboarding. */}
      {verifyFail ? (
        <div
          ref={verifyFailRef}
          className="mt-5 flex flex-col gap-2"
          data-testid="native-verify-failed"
        >
          <FormattedAlert tone="error">
            {useOllama && missingModel ? (
              <>
                <span className="font-semibold">Ollama doesn&rsquo;t have {missingModel} yet.</span>{' '}
                Your agents can only run on a model Ollama has pulled. Pull it, then continue.
              </>
            ) : useOllama ? (
              <>
                <span className="font-semibold">Ollama isn&rsquo;t answering.</span> Start it and
                try again. Clawboo runs your agents on your own machine, so Ollama has to be
                running. {ollamaDetail}
              </>
            ) : fromEnv ? (
              <>
                <span className="font-semibold">
                  The key from the environment didn&rsquo;t verify. Continue anyway, or ask whoever
                  runs this server to check it.
                </span>{' '}
                {verifyFail}
              </>
            ) : (
              <>
                <span className="font-semibold">
                  Key didn&rsquo;t verify &mdash; fix it or continue anyway.
                </span>{' '}
                {verifyFail}
              </>
            )}
          </FormattedAlert>
          {useOllama && missingModel ? (
            <CommandRow command={`ollama pull ${missingModel}`} />
          ) : useOllama ? (
            <>
              <CommandRow command="ollama serve" />
              <a
                href={OLLAMA_DOWNLOAD_URL}
                target="_blank"
                rel="noreferrer noopener"
                data-testid="native-get-ollama"
                className="inline-flex items-center gap-1 self-start text-[12px] font-medium underline-offset-2 hover:underline"
                style={{ color: 'var(--primary)' }}
              >
                Don&rsquo;t have Ollama? Install it <ExternalLink size={11} />
              </a>
            </>
          ) : null}
          <div className="flex flex-wrap items-center gap-2">
            {useOllama && missingModel ? (
              // After a pull: re-read what Ollama has, and drop the stale failure.
              <OnboardingGhost
                testId="native-ollama-recheck"
                onClick={() => {
                  resetTest()
                  void ollama.refresh()
                }}
                disabled={submitting || ollama.checking}
              >
                {ollama.checking ? <Loader2 size={14} className="animate-spin" /> : null}
                Check again
              </OnboardingGhost>
            ) : null}
            <OnboardingGhost
              testId="native-continue-anyway"
              onClick={() => void handleSubmit({ skipVerify: true })}
              disabled={submitting}
            >
              Continue anyway <ArrowRight size={14} />
            </OnboardingGhost>
          </div>
        </div>
      ) : null}

      {error ? (
        <div className="mt-5">
          <FormattedAlert tone="error">{error}</FormattedAlert>
        </div>
      ) : null}
    </OnboardingScreen>
  )
}
