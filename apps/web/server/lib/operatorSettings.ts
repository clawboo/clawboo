// Settings an administrator pins for everyone who uses this install.
//
// Admins who deploy Clawboo for a team can pin settings in one file, or in the
// environment variable that matches each key. A pinned setting wins over a
// value saved in the dashboard, which shows it as set by the administrator and
// offers no way to change it.
//
// PRECEDENCE, highest first:
//
//   1. The code's own safety floor. A pin can only make Clawboo more careful. It
//      never unlocks something the code refuses: an in-app update of an install
//      this user cannot write stays refused whatever is pinned.
//   2. The key's environment variable.
//   3. The operator file: `CLAWBOO_OPERATOR_SETTINGS`, else
//      `<CLAWBOO_HOME>/operator.json`.
//   4. A value saved in the dashboard, for the keys it offers. There is one
//      value per install, not per person: anyone using the dashboard changes
//      it for everyone.
//   5. The default.
//
// FAIL-CLOSED. A file that cannot be read or parsed, an unknown key, a value of
// the wrong type, a key that looks like a credential, a world-writable file, or
// a `CLAWBOO_OPERATOR_SETTINGS` naming a file that is not there: every one stops
// the server at startup with a message naming the problem. Starting anyway
// would quietly drop the pins an administrator relies on, such as a disabled
// self-update.
//
// READ-ONLY. Nothing here writes the file. Values saved in the dashboard go to
// the install's database, never back into the administrator's file.
//
// NO SECRETS. The file is meant to be readable by whoever manages the machine,
// and the dashboard shows what it pins. A key that looks like a credential is
// refused, and so is a URL that carries one.
//
// ADDING A KEY: one entry in OPERATOR_KEYS, its row in
// docs/reference/environment-variables.md, and a label in the dashboard's
// DeploymentSettings. Nothing else here changes.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { resolveClawbooDir } from '@clawboo/config'
import { getSetting, setSetting, type ClawbooDb } from '@clawboo/db'

import { getDb } from './db'

/** The variable that points at the operator file, overriding the default location. */
export const OPERATOR_SETTINGS_ENV = 'CLAWBOO_OPERATOR_SETTINGS'
export const OPERATOR_SETTINGS_FILENAME = 'operator.json'

/** Big enough for any real file, small enough that a wrong path cannot stall boot. */
const MAX_FILE_BYTES = 64 * 1024

// ─── The keys ────────────────────────────────────────────────────────────────

interface KindValue {
  /** Env spelling: `1`/`true` or `0`/`false`. File spelling: a JSON boolean. */
  flag: boolean
  /** An http or https URL with no credentials in it. */
  url: string | null
  /** One of the key's `choices`, as the word itself in the file and the env. */
  choice: string
  /** Text: one line, or a block such as a PEM key for a `multiline` key. */
  text: string | null
  /** A whole number of seconds from the key's `min` to its `max`. File: a JSON number. */
  seconds: number
  /** An absolute path, written plainly: no `.` or `..` part, no doubled or trailing slash. */
  path: string | null
  /** A whole number from the key's `min` to its `max`. File: a JSON number. */
  count: number | null
}
type Kind = keyof KindValue

interface KeySpec {
  kind: Kind
  env: string
  /** Whether the dashboard offers a value of its own for this key. */
  userEditable: boolean
  /** The words a `choice` key takes. */
  choices?: readonly string[]
  /** The range of a `seconds` or `count` key. */
  min?: number
  max?: number
  /** A `text` key that may span lines. */
  multiline?: boolean
}

export const OPERATOR_KEYS = {
  /** No update chip, no in-app update, no registry check. */
  disableSelfUpdate: { kind: 'flag', env: 'CLAWBOO_DISABLE_SELF_UPDATE', userEditable: false },
  /** Do not start the browser connectors on an install that has never had one. */
  disableBrowserAutostart: {
    kind: 'flag',
    env: 'CLAWBOO_DISABLE_BROWSER_AUTOSTART',
    userEditable: true,
  },
  /** Where the marketplace catalog index comes from. */
  catalogIndexUrl: { kind: 'url', env: 'CLAWBOO_CATALOG_INDEX_URL', userEditable: false },
  // The identity lane for a sign-in proxy in front of Clawboo (lib/proxyIdentity).
  // Only an administrator sets these: an agent that could change them could
  // name its own key and sign in as anyone.
  /** Verify the signed identity token a sign-in proxy sends: off, on or required. */
  proxyIdentity: {
    kind: 'choice',
    env: 'CLAWBOO_PROXY_IDENTITY',
    userEditable: false,
    choices: ['off', 'on', 'required'],
  },
  /** The request header that carries the token. */
  proxyIdentityHeader: { kind: 'text', env: 'CLAWBOO_PROXY_IDENTITY_HEADER', userEditable: false },
  /** Where the proxy publishes its public keys (a JWKS). */
  proxyIdentityJwksUrl: {
    kind: 'url',
    env: 'CLAWBOO_PROXY_IDENTITY_JWKS_URL',
    userEditable: false,
  },
  /** The proxy's public key itself: a PEM public key, a JWK or a JWKS. */
  proxyIdentityPublicKey: {
    kind: 'text',
    env: 'CLAWBOO_PROXY_IDENTITY_PUBLIC_KEY',
    userEditable: false,
    multiline: true,
  },
  /** The `iss` every token must carry. */
  proxyIdentityIssuer: { kind: 'text', env: 'CLAWBOO_PROXY_IDENTITY_ISSUER', userEditable: false },
  /** The `aud` every token must carry. */
  proxyIdentityAudience: {
    kind: 'text',
    env: 'CLAWBOO_PROXY_IDENTITY_AUDIENCE',
    userEditable: false,
  },
  /** `request`: one short-lived token per request, bound to its method and path.
   *  `session`: the proxy's own sign-in token, good until it expires. */
  proxyIdentityBinding: {
    kind: 'choice',
    env: 'CLAWBOO_PROXY_IDENTITY_BINDING',
    userEditable: false,
    choices: ['request', 'session'],
  },
  /** The longest lifetime a request-bound token may have. */
  proxyIdentityMaxLifetime: {
    kind: 'seconds',
    env: 'CLAWBOO_PROXY_IDENTITY_MAX_LIFETIME',
    userEditable: false,
    min: 1,
    max: 300,
  },
  /** The claim that holds the person's name. */
  proxyIdentityNameClaim: {
    kind: 'text',
    env: 'CLAWBOO_PROXY_IDENTITY_NAME_CLAIM',
    userEditable: false,
  },
  /** The claim that holds the person's role. */
  proxyIdentityRoleClaim: {
    kind: 'text',
    env: 'CLAWBOO_PROXY_IDENTITY_ROLE_CLAIM',
    userEditable: false,
  },
  /** Whether the role a token carries decides what the person may do: `off`
   *  (the role is only recorded) or `enforce` (lib/roles). */
  proxyIdentityRoles: {
    kind: 'choice',
    env: 'CLAWBOO_PROXY_IDENTITY_ROLES',
    userEditable: false,
    choices: ['off', 'enforce'],
  },
  /** Whether taking over an agent's screen needs the proxy's say-so: `off`, or
   *  `required` (a `control` claim naming the agent, on the take over and every
   *  batch of input; lib/auth.ts `controlClaimFor`). */
  proxyIdentityControlClaim: {
    kind: 'choice',
    env: 'CLAWBOO_PROXY_IDENTITY_CONTROL_CLAIM',
    userEditable: false,
    choices: ['off', 'required'],
  },
  /** The public key of a program running beside the server that makes its own
   *  background reads (lib/proxyIdentity/readerRoutes.ts): a PEM public key, a
   *  JWK or a JWKS. Its tokens never name a person. */
  proxyIdentityReaderPublicKey: {
    kind: 'text',
    env: 'CLAWBOO_PROXY_IDENTITY_READER_PUBLIC_KEY',
    userEditable: false,
    multiline: true,
  },
  /** Who may act as the person (lib/personCheck.ts): `page`, the dashboard's own
   *  page or a verified person, or `verified`, a verified person only. */
  personCheck: {
    kind: 'choice',
    env: 'CLAWBOO_PERSON_CHECK',
    userEditable: false,
    choices: ['page', 'verified'],
  },
  // Where Clawboo Native sends each provider's requests, its key check and its
  // model list, for model traffic that goes through a gateway or company proxy
  // (lib/providerBaseUrls). Only an administrator sets these: a base URL
  // receives the provider's API key with every request.
  anthropicBaseUrl: { kind: 'url', env: 'ANTHROPIC_BASE_URL', userEditable: false },
  openaiBaseUrl: { kind: 'url', env: 'OPENAI_BASE_URL', userEditable: false },
  openrouterBaseUrl: { kind: 'url', env: 'OPENROUTER_BASE_URL', userEditable: false },
  googleBaseUrl: { kind: 'url', env: 'GEMINI_BASE_URL', userEditable: false },
  xaiBaseUrl: { kind: 'url', env: 'XAI_BASE_URL', userEditable: false },
  groqBaseUrl: { kind: 'url', env: 'GROQ_BASE_URL', userEditable: false },
  mistralBaseUrl: { kind: 'url', env: 'MISTRAL_BASE_URL', userEditable: false },
  togetherBaseUrl: { kind: 'url', env: 'TOGETHER_BASE_URL', userEditable: false },
  cerebrasBaseUrl: { kind: 'url', env: 'CEREBRAS_BASE_URL', userEditable: false },
  moonshotBaseUrl: { kind: 'url', env: 'MOONSHOT_BASE_URL', userEditable: false },
  /** First run takes a provider key set in the server's environment as connected,
   *  with no key typed and nothing stored (lib/firstRunEnvironmentKeys). Only an
   *  administrator sets this: it decides whether a fresh install can finish
   *  onboarding on a key nobody typed. */
  firstRunEnvironmentKeys: {
    kind: 'flag',
    env: 'CLAWBOO_FIRST_RUN_ENVIRONMENT_KEYS',
    userEditable: false,
  },
  // Agents' screens on Linux (lib/desktop/screenSettings). Only an
  // administrator sets these: they decide who outside the dashboard can watch
  // or drive an agent's screen, and which programs run as the agents.
  /** Links to an agent's screen: `on` (view and control), `view` (view only) or `off`. */
  computerLinks: {
    kind: 'choice',
    env: 'CLAWBOO_COMPUTER_LINKS',
    userEditable: false,
    choices: ['on', 'view', 'off'],
  },
  /** The Xvnc agents' displays run on, instead of one Clawboo finds or installs. */
  xvncPath: { kind: 'path', env: 'CLAWBOO_XVNC_PATH', userEditable: false },
  /** The Cua Driver agents use, instead of the one Clawboo installs. */
  cuaDriverPath: { kind: 'path', env: 'CLAWBOO_CUA_DRIVER_PATH', userEditable: false },
  /** No download of the desktop tools from the dashboard. */
  disableDesktopToolsInstall: {
    kind: 'flag',
    env: 'CLAWBOO_DISABLE_DESKTOP_TOOLS_INSTALL',
    userEditable: false,
  },
  /** How many agent displays may run at once. Unset: as many as agent browsers. */
  maxAgentDisplays: {
    kind: 'count',
    env: 'CLAWBOO_MAX_AGENT_DISPLAYS',
    userEditable: false,
    min: 1,
    max: 64,
  },
} as const satisfies Record<string, KeySpec>

export type OperatorKey = keyof typeof OPERATOR_KEYS
export type OperatorValue<K extends OperatorKey> = KindValue[(typeof OPERATOR_KEYS)[K]['kind']]

const DEFAULTS: { [K in OperatorKey]: OperatorValue<K> } = {
  disableSelfUpdate: false,
  disableBrowserAutostart: false,
  catalogIndexUrl: null,
  proxyIdentity: 'off',
  proxyIdentityHeader: 'clawboo-identity',
  proxyIdentityJwksUrl: null,
  proxyIdentityPublicKey: null,
  proxyIdentityIssuer: null,
  proxyIdentityAudience: null,
  proxyIdentityBinding: 'request',
  proxyIdentityMaxLifetime: 60,
  proxyIdentityNameClaim: 'name',
  proxyIdentityRoleClaim: 'role',
  proxyIdentityRoles: 'off',
  proxyIdentityControlClaim: 'off',
  proxyIdentityReaderPublicKey: null,
  personCheck: 'page',
  anthropicBaseUrl: null,
  openaiBaseUrl: null,
  openrouterBaseUrl: null,
  googleBaseUrl: null,
  xaiBaseUrl: null,
  groqBaseUrl: null,
  mistralBaseUrl: null,
  togetherBaseUrl: null,
  cerebrasBaseUrl: null,
  moonshotBaseUrl: null,
  firstRunEnvironmentKeys: false,
  computerLinks: 'on',
  xvncPath: null,
  cuaDriverPath: null,
  disableDesktopToolsInstall: false,
  maxAgentDisplays: null,
}

/** TypeScript resolves DEFAULTS to a plain object, so `DEFAULTS[K]` loses its tie to K. */
function defaultOf<K extends OperatorKey>(key: K): OperatorValue<K> {
  return DEFAULTS[key] as unknown as OperatorValue<K>
}

const KEY_NAMES = Object.keys(OPERATOR_KEYS) as OperatorKey[]

function isOperatorKey(key: string): key is OperatorKey {
  return Object.prototype.hasOwnProperty.call(OPERATOR_KEYS, key)
}

// ─── Parsing ─────────────────────────────────────────────────────────────────

export class OperatorSettingsError extends Error {
  override name = 'OperatorSettingsError'
}

/** Key names that would mean someone is storing a secret in the file. */
const CREDENTIAL_KEY = /token|secret|passw(or)?d|api[-_]?key|credential|private[-_]?key|auth/i
/**
 * Query parameter names that carry a credential in a URL: `token`, `api_key`,
 * `access_key` and any other `*_key`, `auth`, signed-URL signatures.
 */
const CREDENTIAL_PARAM =
  /token|secret|passw(or)?d|api[-_]?key|credential|auth|signature|(^|[-_])key$|^sig$/i

function parseUrl(raw: string, where: string): string {
  const value = raw.trim()
  let url: URL
  try {
    url = new URL(value)
  } catch {
    // Not echoed: a malformed URL can still carry a token.
    throw new OperatorSettingsError(`${where} is not a valid URL. Use an http or https URL.`)
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new OperatorSettingsError(`${where} must be an http or https URL, got "${url.protocol}".`)
  }
  // Checked by NAME, never echoed: the message must not repeat the secret.
  if (url.username || url.password) {
    throw new OperatorSettingsError(
      `${where} must not carry credentials. Remove the user name and password from the URL.`,
    )
  }
  // The parameter is not named: a bare `?<token>` makes the token the name.
  for (const name of url.searchParams.keys()) {
    if (CREDENTIAL_PARAM.test(name)) {
      throw new OperatorSettingsError(
        `${where} must not carry credentials. Remove the credential from the URL's query string.`,
      )
    }
  }
  return value
}

/** ` (line L, column C)` from a JSON.parse error, or nothing it can trust. */
function jsonErrorPlace(err: unknown): string {
  const message = err instanceof SyntaxError ? err.message : ''
  const m = /line (\d+) column (\d+)/.exec(message)
  return m ? ` (line ${m[1]}, column ${m[2]})` : ''
}

type PinValue = boolean | string | number

function parseChoice(spec: KeySpec, raw: string, where: string): string {
  const value = raw.trim().toLowerCase()
  const choices = spec.choices ?? []
  if (!choices.includes(value)) {
    throw new OperatorSettingsError(`${where} must be one of: ${choices.join(', ')}.`)
  }
  return value
}

/** Bigger than any real public key or JWKS, small enough to read at a glance. */
const MAX_TEXT_CHARS = 16 * 1024
const MAX_LINE_CHARS = 512

function parseText(spec: KeySpec, raw: string, where: string): string {
  const value = raw.trim()
  // Not echoed: text this long, or broken over lines, is not a name or a header.
  if (spec.multiline) {
    if (value.length > MAX_TEXT_CHARS) {
      throw new OperatorSettingsError(`${where} is longer than ${MAX_TEXT_CHARS} characters.`)
    }
    return value
  }
  // eslint-disable-next-line no-control-regex
  if (value.length > MAX_LINE_CHARS || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new OperatorSettingsError(
      `${where} must be one line of at most ${MAX_LINE_CHARS} characters.`,
    )
  }
  return value
}

function parseSeconds(spec: KeySpec, raw: number, where: string): number {
  const min = spec.min ?? 0
  const max = spec.max ?? Number.MAX_SAFE_INTEGER
  if (!Number.isInteger(raw) || raw < min || raw > max) {
    throw new OperatorSettingsError(
      `${where} must be a whole number of seconds from ${min} to ${max}.`,
    )
  }
  return raw
}

/** Longer than any real program's path, short enough to read in a message. */
const MAX_PATH_CHARS = 1024

/**
 * An absolute path, written the one plain way: `path.posix.normalize` leaves it
 * as it is and it ends in no slash. So a value names the file it reads as, and
 * no `..` part or doubled slash can make it name another. POSIX rules on every
 * system: these settings name Linux programs, and the host's own rules would
 * turn `/opt/x` into `\opt\x` on Windows and refuse to start over a setting
 * that system never uses. Not echoed back: a path is not a secret, but the rule
 * is the same for every refusal here.
 */
function parsePath(raw: string, where: string): string {
  const value = raw.trim()
  if (
    value.length > MAX_PATH_CHARS ||
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u001f\u007f]/.test(value) ||
    !path.posix.isAbsolute(value) ||
    path.posix.normalize(value) !== value ||
    (value.length > 1 && value.endsWith('/'))
  ) {
    throw new OperatorSettingsError(
      `${where} must be an absolute path with no "." or ".." part and no doubled or trailing slash.`,
    )
  }
  return value
}

function parseCount(spec: KeySpec, raw: number, where: string): number {
  const min = spec.min ?? 0
  const max = spec.max ?? Number.MAX_SAFE_INTEGER
  if (!Number.isInteger(raw) || raw < min || raw > max) {
    throw new OperatorSettingsError(`${where} must be a whole number from ${min} to ${max}.`)
  }
  return raw
}

function parseFileValue(spec: KeySpec, raw: unknown, where: string): PinValue {
  if (spec.kind === 'path') {
    if (typeof raw !== 'string' || raw.trim() === '') {
      throw new OperatorSettingsError(`${where} must be an absolute path.`)
    }
    return parsePath(raw, where)
  }
  if (spec.kind === 'count') {
    if (typeof raw !== 'number') {
      throw new OperatorSettingsError(`${where} must be a whole number.`)
    }
    return parseCount(spec, raw, where)
  }
  if (spec.kind === 'flag') {
    if (typeof raw !== 'boolean') {
      throw new OperatorSettingsError(`${where} must be true or false.`)
    }
    return raw
  }
  if (spec.kind === 'seconds') {
    if (typeof raw !== 'number') {
      throw new OperatorSettingsError(`${where} must be a number of seconds.`)
    }
    return parseSeconds(spec, raw, where)
  }
  if (spec.kind === 'choice') {
    if (typeof raw !== 'string') {
      throw new OperatorSettingsError(
        `${where} must be one of: ${(spec.choices ?? []).join(', ')}.`,
      )
    }
    return parseChoice(spec, raw, where)
  }
  if (spec.kind === 'text') {
    if (typeof raw !== 'string' || raw.trim() === '') {
      throw new OperatorSettingsError(`${where} must be a non-empty string.`)
    }
    return parseText(spec, raw, where)
  }
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new OperatorSettingsError(`${where} must be an http or https URL.`)
  }
  return parseUrl(raw, where)
}

/** Unset or empty means "not pinned here", so `VAR=` never pins a value. */
function parseEnvValue(spec: KeySpec, raw: string | undefined, name: string): PinValue | null {
  const value = raw?.trim() ?? ''
  if (value === '') return null
  if (spec.kind === 'path') return parsePath(value, name)
  if (spec.kind === 'count') {
    if (!/^\d+$/.test(value)) {
      throw new OperatorSettingsError(`${name} must be a whole number.`)
    }
    return parseCount(spec, Number(value), name)
  }
  if (spec.kind === 'flag') {
    const lower = value.toLowerCase()
    if (lower === '1' || lower === 'true') return true
    if (lower === '0' || lower === 'false') return false
    throw new OperatorSettingsError(`${name} must be 1 or 0 (or true or false), got "${value}".`)
  }
  if (spec.kind === 'seconds') {
    if (!/^\d+$/.test(value)) {
      throw new OperatorSettingsError(`${name} must be a whole number of seconds.`)
    }
    return parseSeconds(spec, Number(value), name)
  }
  if (spec.kind === 'choice') return parseChoice(spec, value, name)
  if (spec.kind === 'text') return parseText(spec, value, name)
  return parseUrl(value, name)
}

// ─── Loading ─────────────────────────────────────────────────────────────────

export type PinSource = 'environment' | 'file'

export interface Pin<K extends OperatorKey = OperatorKey> {
  value: OperatorValue<K>
  source: PinSource
}

export type OperatorPins = { [K in OperatorKey]?: Pin<K> }

export interface OperatorFile {
  /** The file that was read, or null when there is none at the default location. */
  path: string | null
  pins: OperatorPins
}

function expandHome(p: string): string {
  return p.startsWith('~') ? p.replace(/^~(?=$|[/\\])/, os.homedir()) : p
}

/** Where the operator file is looked for, and whether someone named it explicitly. */
export function operatorFileLocation(env: NodeJS.ProcessEnv = process.env): {
  path: string
  explicit: boolean
} {
  const named = env[OPERATOR_SETTINGS_ENV]?.trim()
  if (named) return { path: path.resolve(expandHome(named)), explicit: true }
  return { path: path.join(resolveClawbooDir(env), OPERATOR_SETTINGS_FILENAME), explicit: false }
}

/**
 * Read and validate the operator file. Throws {@link OperatorSettingsError} on
 * anything it cannot trust; returns no pins when there is no file at the
 * default location.
 */
export function readOperatorFile(env: NodeJS.ProcessEnv = process.env): OperatorFile {
  const { path: file, explicit } = operatorFileLocation(env)
  const label = `Operator settings file ${file}`

  let stat: fs.Stats
  try {
    stat = fs.statSync(file)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT' && !explicit) return { path: null, pins: {} }
    if (code === 'ENOENT') {
      throw new OperatorSettingsError(
        `${OPERATOR_SETTINGS_ENV} names ${file}, which does not exist. Fix the path, or unset ${OPERATOR_SETTINGS_ENV}.`,
      )
    }
    throw new OperatorSettingsError(`${label} cannot be read (${code ?? String(err)}).`)
  }
  if (!stat.isFile()) throw new OperatorSettingsError(`${label} is not a file.`)
  if (stat.size > MAX_FILE_BYTES) {
    throw new OperatorSettingsError(`${label} is larger than ${MAX_FILE_BYTES} bytes.`)
  }
  // Anyone on the machine could pin settings through a world-writable file.
  if (process.platform !== 'win32' && (stat.mode & 0o002) !== 0) {
    throw new OperatorSettingsError(
      `${label} can be changed by any user on this machine. Remove write access for others (chmod o-w).`,
    )
  }

  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    throw new OperatorSettingsError(`${label} cannot be read (${code ?? 'unknown error'}).`)
  }
  let doc: unknown
  try {
    doc = JSON.parse(text)
  } catch (err) {
    // Only where, never the parser's own message: it quotes the text around
    // the error, which can be a secret someone pasted in.
    throw new OperatorSettingsError(`${label} is not valid JSON${jsonErrorPlace(err)}.`)
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new OperatorSettingsError(`${label} must hold a JSON object.`)
  }

  const pins: Partial<Record<OperatorKey, Pin>> = {}
  for (const [key, raw] of Object.entries(doc as Record<string, unknown>)) {
    if (CREDENTIAL_KEY.test(key)) {
      throw new OperatorSettingsError(
        `${label} must not hold secrets. Remove "${key}" and keep credentials in the vault or the environment.`,
      )
    }
    if (!isOperatorKey(key)) {
      throw new OperatorSettingsError(
        `${label} has an unknown key "${key}". Supported keys: ${KEY_NAMES.join(', ')}.`,
      )
    }
    pins[key] = {
      value: parseFileValue(OPERATOR_KEYS[key], raw, `"${key}" in ${file}`),
      source: 'file',
    }
  }
  return { path: file, pins: pins as OperatorPins }
}

/** The pins the environment sets. Throws on a value it cannot read. */
export function readOperatorEnv(env: NodeJS.ProcessEnv = process.env): OperatorPins {
  const pins: Partial<Record<OperatorKey, Pin>> = {}
  for (const key of KEY_NAMES) {
    const spec = OPERATOR_KEYS[key]
    const value = parseEnvValue(spec, env[spec.env], spec.env)
    if (value !== null) pins[key] = { value, source: 'environment' }
  }
  return pins as OperatorPins
}

// The file is read once per location, the way the rest of the server's
// configuration is read once. The environment is read on every lookup: it does
// not change while the server runs, and reading it live keeps a test that stubs
// one variable honest.
let fileCache: { location: string; file: OperatorFile } | null = null

function cachedFile(env: NodeJS.ProcessEnv = process.env): OperatorFile {
  const location = operatorFileLocation(env).path
  if (fileCache?.location !== location) fileCache = { location, file: readOperatorFile(env) }
  return fileCache.file
}

/**
 * Validate everything at startup. Throws {@link OperatorSettingsError}; the
 * server turns that into a refusal to start.
 */
export function initOperatorSettings(env: NodeJS.ProcessEnv = process.env): {
  file: string | null
  pins: OperatorPins
} {
  const envPins = readOperatorEnv(env)
  fileCache = null
  const file = cachedFile(env)
  return { file: file.path, pins: { ...file.pins, ...envPins } }
}

/** Forget the file read at startup, so the next lookup reads it again. Tests. */
export function resetOperatorSettings(): void {
  fileCache = null
}

/** The pin for one key, if the environment or the file sets one. */
export function operatorPin<K extends OperatorKey>(key: K): Pin<K> | undefined {
  return readOperatorEnv()[key] ?? cachedFile().pins[key]
}

// ─── A value saved in the dashboard ──────────────────────────────────────────

const userSettingKey = (key: OperatorKey): string => `user-setting:${key}`

export class PinnedSettingError extends Error {
  override name = 'PinnedSettingError'
}

function readUserValue<K extends OperatorKey>(db: ClawbooDb, key: K): OperatorValue<K> | undefined {
  const raw = getSetting(db, userSettingKey(key))
  if (raw === null) return undefined
  try {
    const parsed = JSON.parse(raw) as unknown
    const kind: Kind = OPERATOR_KEYS[key].kind
    if (kind === 'flag' && typeof parsed === 'boolean') return parsed as OperatorValue<K>
    if ((kind === 'seconds' || kind === 'count') && typeof parsed === 'number') {
      return parsed as OperatorValue<K>
    }
    if (kind !== 'flag' && kind !== 'seconds' && kind !== 'count' && typeof parsed === 'string') {
      return parsed as OperatorValue<K>
    }
  } catch {
    // A value this build cannot read is no choice at all.
  }
  return undefined
}

/**
 * Save a value from the dashboard, for the whole install. Refused for a key the
 * dashboard does not offer, and for one an administrator has pinned: the value
 * would never apply, and saving it would look like it had.
 */
export function saveUserSetting<K extends OperatorKey>(
  key: K,
  value: OperatorValue<K>,
  db: ClawbooDb = getDb(),
): void {
  if (!OPERATOR_KEYS[key].userEditable) {
    throw new PinnedSettingError(`${key} can only be set by an administrator.`)
  }
  if (operatorPin(key)) {
    throw new PinnedSettingError(`${key} is set by your administrator.`)
  }
  setSetting(db, userSettingKey(key), JSON.stringify(value))
}

// ─── The effective value ─────────────────────────────────────────────────────

export interface EffectiveSetting<K extends OperatorKey = OperatorKey> {
  key: K
  value: OperatorValue<K>
  source: PinSource | 'user' | 'default'
  /** Set by an administrator, so the dashboard cannot change it. */
  pinned: boolean
  userEditable: boolean
  env: string
}

/**
 * The value a key takes right now, below the code's own safety floor, which the
 * caller applies (see the header).
 */
export function effectiveSetting<K extends OperatorKey>(
  key: K,
  db?: ClawbooDb,
): EffectiveSetting<K> {
  const spec = OPERATOR_KEYS[key]
  const base = { key, userEditable: spec.userEditable, env: spec.env }
  const pin = operatorPin(key)
  if (pin) return { ...base, value: pin.value, source: pin.source, pinned: true }
  if (spec.userEditable) {
    const own = readUserValue(db ?? getDb(), key)
    if (own !== undefined) return { ...base, value: own, source: 'user', pinned: false }
  }
  return { ...base, value: defaultOf(key), source: 'default', pinned: false }
}

/** Every key, for the dashboard. */
export function listEffectiveSettings(db?: ClawbooDb): EffectiveSetting[] {
  return KEY_NAMES.map((key) => effectiveSetting(key, db))
}

export function parseOperatorKey(key: string): OperatorKey | null {
  return isOperatorKey(key) ? key : null
}
