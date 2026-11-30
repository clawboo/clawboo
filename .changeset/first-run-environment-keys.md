---
'clawboo': minor
---

An administrator can now let first run use a provider key from the server's environment, with no key typed and nothing saved.

- Turn on `firstRunEnvironmentKeys` in the operator settings file, or set `CLAWBOO_FIRST_RUN_ENVIRONMENT_KEYS=1`. It is off by default, and with it off nothing changes: first run asks for a key and saves it, so a key someone exported in their shell still cannot skip the setup.
- With it on, **Connect your AI provider** shows each provider whose key the environment holds as **Set by the environment**, with no key field. **Continue** checks that key with the provider, at its base URL when one is set, then goes on to the model and the team. Nothing is saved in the vault, so no unused copy of the key is left on disk.
- The checks that decide whether first run is done count that key too: `hasConnectedRuntime` in `GET /api/onboarding/state`, and the new `firstRunEnvironmentCredential` on each runtime in `GET /api/runtimes`. `GET /api/providers` says whether the setting is on, as `firstRunEnvironmentKeys`.
- **Settings > System > Deployment** shows whether it is on.
