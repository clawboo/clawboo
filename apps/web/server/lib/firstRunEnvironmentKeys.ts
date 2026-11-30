// Whether first run counts a provider key set in the server's environment.
//
// A key in the environment Clawboo was started with already runs every agent
// (resolveRuntimeKey reads it first). First run still asks for a typed key by
// default, and only a key stored in the vault marks it done: a bare exported
// shell key plus a stale `onboarded` flag must not skip the wizard on a fresh
// machine.
//
// An administrator who supplies keys through the environment on purpose (a
// secret manager, a credential proxy at the provider base URLs) turns on the
// `firstRunEnvironmentKeys` operator setting. Then the provider step offers each
// provider whose key the environment supplies, checks it and goes on with
// nothing stored, and the checks that decide whether first run is done count
// that key the way they count a stored one.

import { effectiveSetting } from './operatorSettings'
import { getDescriptor, runtimeKeySlots } from './runtimes/descriptor'
import type { NonOpenClawRuntimeId } from './runtimes/descriptor'
import { isRuntimeDisconnected } from './secretsVault'

/** The operator setting: off unless an administrator pins it on. */
export function firstRunEnvironmentKeysOn(): boolean {
  return effectiveSetting('firstRunEnvironmentKeys').value === true
}

/** Whether the server's environment holds a value for this variable. */
export function environmentHasKey(envVar: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return (env[envVar]?.trim() ?? '') !== ''
}

/**
 * Whether first run counts a key from the environment for this runtime: the
 * setting is on, the environment holds a key the runtime reads, and nobody
 * disconnected the runtime (which stops it using any key but a stored one).
 */
export function runtimeHasFirstRunEnvironmentKey(
  id: NonOpenClawRuntimeId,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!firstRunEnvironmentKeysOn()) return false
  if (isRuntimeDisconnected(id)) return false
  return runtimeKeySlots(getDescriptor(id)).some((v) => environmentHasKey(v, env))
}
