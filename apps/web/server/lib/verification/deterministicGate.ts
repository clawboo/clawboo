// The deterministic gate — the STRONGEST verification signal (an exit code, not a
// judgement). Runs the task's configured verify command (build/test/lint) in its
// isolated worktree and returns a typed result. Evidence (the command + a scrubbed
// output tail) is appended to VERIFICATION.md. No regex-scraping of meaning: we
// read the exit code, period.
//
// The builder works in the same worktree the command is read from, so where the
// command came from is recorded with it (`commandSource`). A check the person set
// for the team is passed in and always wins. Without one, the worktree's command
// counts as clawboo's only while it matches the init.sh of the task's scaffold
// commit, read from the repository itself; anything else is the builder's own.
// This tells a cooperative builder's choice apart from clawboo's, and only a
// `configured` command is a guarantee: a reloaded worktree finds its scaffold
// commit by message (`findScaffoldCommit`), which the builder can also write,
// and an agent running as the same user can change any of these files.
//
// The command runs through a shell in clawboo's server, outside the builder's
// runtime. For a builder that runs any command it likes anyway, running its own
// check gives it nothing new. For one that may run a command only once a person
// approves it, it would, so the caller asks for `refuseAgentCommand` and an
// `agent` command is recorded but never run.

import path from 'node:path'

import { resolveClawbooDir } from '@clawboo/config'
import { scrubResultSummary } from '@clawboo/db'
import { setAwakeTimeout } from '@clawboo/executor'
import {
  deterministicResultSchema,
  parseVerifyCommand,
  parseVerifyCommandFromVerificationMd,
  type DeterministicResult,
  type VerifyCommandSource,
} from '@clawboo/governance'
import {
  appendTaskFile,
  execGit,
  readTaskFile,
  SOR_FILES,
  TASK_FILE_MAX_BYTES,
} from '@clawboo/worktrees'

import { agentAppendFile, agentReadFile } from '../agentUser/agentFs'
import { isAgentUserMode } from '../agentUser/config'
import { buildChildEnv } from '../runtimes/childEnv'
import { isWindows } from '../platform'
import { killProcessTree } from '../runtimes/killTree'
import { spawnAgentProcess } from '../runtimes/spawner'
import { realPathOf, workDirSpellings } from '../workDir'
import { stayingRoots } from '../workDirJournal'

const DEFAULT_TIMEOUT_MS = 10 * 60_000
const TAIL_CHARS = 4_000

/** Why the gate refuses an `agent` command (`refuseAgentCommand`). */
export const AGENT_COMMAND_REFUSED =
  'The agent wrote it in its own worktree, and this agent may run a command only once a ' +
  'person approves it, so running it here would skip that approval.'

export interface DeterministicGateInput {
  worktreePath: string
  /** A trusted check (the team's verify command). Wins over the worktree's
   *  files; else the command is parsed from init.sh, then VERIFICATION.md. */
  verifyCommand?: string | null
  /** The task's scaffold commit (`Worktree.baseCommit`), whose init.sh is the
   *  one clawboo wrote. Absent, a worktree command is attributed to the agent. */
  scaffoldCommit?: string | null
  /** The task's repository. The scaffold commit is read from here rather than
   *  through the worktree, whose `.git` pointer the builder can edit. */
  repoPath?: string | null
  timeoutMs?: number
  /** Append the run to VERIFICATION.md in the checkout. Default true; false for a
   *  team folder, whose files are the team's and not a task's record. */
  evidence?: boolean
  /**
   * Run nothing the builder chose. True for work by an agent that may run a
   * command only once a person approves it (see `agentMayChooseVerifyCommand`):
   * the gate runs its command through a shell, outside the runtime, so running
   * one that agent wrote would run a command nobody approved. An `agent` command
   * is then recorded, not run, and the gate fails saying why.
   */
  refuseAgentCommand?: boolean
  /**
   * Injectable env (tests); defaults to a SCRUBBED child env (`buildChildEnv()` —
   * clawboo's own server secrets removed). The verify command is model/worktree-
   * authored (parsed from init.sh), so it is a semi-trusted spawn and must get the
   * same secret-scrub every other runtime child gets — never the raw process.env.
   */
  env?: NodeJS.ProcessEnv
}

// The checkout's files are read and appended to without following a link: the
// builder owns the folder and can put one at either name, to the vault key or
// the database (see `readTaskFile` / `appendTaskFile`). A refused file reads as
// a missing one.
//
// With agents on their own OS user the checkout belongs to that user, and the
// server never opens a file in it as itself: the agent host reads and appends,
// so a link or hard link there reaches only what the agent could reach already.
// The host still refuses a link at the name, and a file over the task file cap
// is refused here as it is locally.
async function readCheckoutFile(dir: string, name: string): Promise<string> {
  if (!isAgentUserMode()) return readTaskFile(dir, name)
  const buf = await agentReadFile(path.join(dir, name), { maxBytes: TASK_FILE_MAX_BYTES + 1 })
  if (buf === null) {
    throw Object.assign(new Error(`${name}: no such file`), { code: 'ENOENT' })
  }
  if (buf.length > TASK_FILE_MAX_BYTES) {
    throw new Error(`refused ${name}: it is larger than ${TASK_FILE_MAX_BYTES} bytes`)
  }
  return buf.toString('utf8')
}

async function appendCheckoutFile(dir: string, name: string, content: string): Promise<void> {
  if (!isAgentUserMode()) return appendTaskFile(dir, name, content)
  await agentAppendFile(path.join(dir, name), content)
}

async function worktreeVerifyCommand(worktreePath: string): Promise<string | null> {
  try {
    const fromInit = parseVerifyCommand(await readCheckoutFile(worktreePath, SOR_FILES.init))
    if (fromInit) return fromInit
  } catch {
    /* no init.sh, or refused */
  }
  try {
    return parseVerifyCommandFromVerificationMd(
      await readCheckoutFile(worktreePath, SOR_FILES.verification),
    )
  } catch {
    return null
  }
}

/** The VERIFY_CMD in init.sh as committed at `commit`, or null (none, the
 *  placeholder, or an unreadable commit). `--no-replace-objects` keeps a
 *  `refs/replace/<commit>` the builder created from standing in for it. */
export async function scaffoldVerifyCommand(
  gitDir: string,
  commit: string,
): Promise<string | null> {
  // A commit id only: anything else must never reach git's argv.
  if (!/^[0-9a-f]{7,64}$/i.test(commit)) return null
  try {
    return parseVerifyCommand(
      await execGit(gitDir, ['--no-replace-objects', 'show', `${commit}:${SOR_FILES.init}`]),
    )
  } catch {
    return null
  }
}

export async function resolveVerifyCommand(
  worktreePath: string,
  trusted?: string | null,
  scaffoldCommit?: string | null,
  repoPath?: string | null,
): Promise<{ command: string | null; source: VerifyCommandSource }> {
  if (trusted && trusted.trim()) return { command: trusted.trim(), source: 'configured' }
  const command = await worktreeVerifyCommand(worktreePath)
  if (!command) return { command: null, source: 'none' }
  const scaffolded = scaffoldCommit
    ? await scaffoldVerifyCommand(repoPath ?? worktreePath, scaffoldCommit)
    : null
  return { command, source: scaffolded !== null && scaffolded === command ? 'scaffold' : 'agent' }
}

async function appendEvidence(
  worktreePath: string,
  det: DeterministicResult,
  at: number,
): Promise<void> {
  const block = [
    '',
    `### Gate run — ${new Date(at).toISOString()}`,
    '',
    `- Command: \`${det.command}\`${det.commandSource ? ` (source: ${det.commandSource})` : ''}`,
    `- Result: ${det.passed ? 'PASS' : det.timedOut ? 'TIMED OUT' : 'FAIL'} (exit ${det.exitCode ?? 'null'}, ${det.durationMs}ms)`,
    '',
    '```text',
    (det.stdoutTail + (det.stderrTail ? `\n${det.stderrTail}` : '')).slice(0, TAIL_CHARS),
    '```',
    '',
  ].join('\n')
  try {
    await appendCheckoutFile(worktreePath, SOR_FILES.verification, block)
  } catch {
    /* evidence is best-effort; the typed verdict on the task is the source of truth */
  }
}

/**
 * The verify command as a program and its arguments: exactly what Node's own
 * `shell: true` runs, written out because the spawn seam takes no shell option.
 * On Windows that is cmd.exe with the whole command quoted once and passed
 * verbatim (`/d` skips AutoRun, `/s` strips just those outer quotes).
 */
export function verifyShellArgv(command: string): {
  command: string
  args: string[]
  windowsVerbatimArguments?: true
} {
  if (!isWindows) return { command: '/bin/sh', args: ['-c', command] }
  const shell = process.env['ComSpec'] || 'cmd.exe'
  // Node passes `/d /s /c` only to cmd.exe; any other ComSpec gets `-c`.
  if (!/^(?:.*\\)?cmd(?:\.exe)?$/i.test(shell)) return { command: shell, args: ['-c', command] }
  return {
    command: shell,
    args: ['/d', '/s', '/c', `"${command}"`],
    windowsVerbatimArguments: true,
  }
}

/**
 * Run the task's verify command in its worktree. A missing/placeholder command is
 * a structured FAIL ("configure VERIFY_CMD") — `done` requires real evidence, not
 * the absence of a check. Run through a shell because the command is a free-form
 * shell string (`verifyShellArgv`), and through the spawn seam, so with agents on
 * their own OS user it runs as that user; `windowsHide` suppresses the console
 * popup on win32 (repo convention).
 * The env defaults to `buildChildEnv()` (clawboo's own secrets scrubbed) so a
 * model-authored VERIFY_CMD can't exfiltrate the gateway/access/master-key secrets
 * — the same guarantee the runtime drivers already enforce.
 */
export async function runDeterministicGate(
  input: DeterministicGateInput,
): Promise<DeterministicResult> {
  // Every task and review checkout clawboo provisions lives under the work
  // folder's `worktrees/` or `reviews/`, and every team folder under its
  // `teams/`; older versions made them inside the state directory, and the work
  // folder move can keep one at its old place (the journal names those). The
  // verify command is worktree-authored and runs through a shell, so the
  // directory it runs in, reads its command from, and appends evidence to is
  // confirmed to be in one of those first: a path that resolves anywhere else
  // is a broken record, not a place to run commands. The rest of the work
  // folder (the folder itself, its README) does not count.
  //
  // The check is written out here rather than shared from a helper on purpose.
  // A helper that validates and then RETURNS the path hands the caller a value
  // that reads as unchecked, both to a reviewer skimming the call site and to
  // static analysis; keeping the test and the use in one place means the thing
  // being spawned into is visibly the thing that was just tested.
  //
  // Containment is a prefix test: the resolved path has to start with one of
  // the roots plus a trailing separator. The separator is what stops a sibling
  // that merely shares a root's spelling (`~/.clawboo-old` against
  // `~/.clawboo`) from reading as something inside it. A root itself does not
  // pass either, which is right: every checkout clawboo provisions lands below
  // one (`worktrees/<repo-hash>/<task-id>`), so a path arriving equal to a root
  // is the same broken record as one pointing outside, and earns the same
  // answer. The work folder counts in each of its spellings, so a checkout
  // recorded by the real path of a linked work folder passes too.
  //
  // The spelling is not the whole answer: a checkout folder that is a link to a
  // repository elsewhere passes that test, and the command would then run, and
  // the evidence land, in that repository. So when the folder exists, its real
  // path (every link resolved) has to be inside a root's real path too, and the
  // real path is what everything below uses. A missing folder keeps its
  // spelling, so the spawn fails and the attempt is recorded as a failure, as
  // it always was.
  const roots = [
    path.resolve(resolveClawbooDir()),
    ...workDirSpellings().flatMap((dir) => [
      path.join(dir, 'worktrees'),
      path.join(dir, 'reviews'),
      path.join(dir, 'teams'),
    ]),
    ...stayingRoots(),
  ]
  const asPrefix = (root: string): string => (root.endsWith(path.sep) ? root : root + path.sep)
  const recordedPath = path.resolve(input.worktreePath)
  if (!roots.some((root) => recordedPath.startsWith(asPrefix(root)))) {
    throw new Error(
      `worktree path is outside the clawboo state directory and work folder: ${recordedPath}`,
    )
  }
  const realPath = realPathOf(recordedPath)
  if (realPath !== null) {
    const realRoots = roots.map(realPathOf).filter((root): root is string => root !== null)
    if (!realRoots.some((root) => realPath.startsWith(asPrefix(root)))) {
      throw new Error(
        `worktree path resolves outside the clawboo state directory and work folder: ${recordedPath} is ${realPath}`,
      )
    }
  }
  const worktreePath = realPath ?? recordedPath
  const { command, source: commandSource } = await resolveVerifyCommand(
    worktreePath,
    input.verifyCommand,
    input.scaffoldCommit,
    input.repoPath,
  )
  if (!command) {
    return deterministicResultSchema.parse({
      command: '(none configured)',
      commandSource,
      exitCode: null,
      passed: false,
      stdoutTail: '',
      stderrTail:
        'No verify command configured (set the team\'s verify command, or VERIFY_CMD in init.sh). Cannot certify "done".',
      durationMs: 0,
      timedOut: false,
    })
  }
  if (commandSource === 'agent' && input.refuseAgentCommand) {
    return deterministicResultSchema.parse({
      command,
      commandSource,
      refused: AGENT_COMMAND_REFUSED,
      exitCode: null,
      passed: false,
      stdoutTail: '',
      stderrTail: `Clawboo did not run this command. ${AGENT_COMMAND_REFUSED} Set the team's work check to the command that proves the work; the next check runs that instead.`,
      durationMs: 0,
      timedOut: false,
    })
  }

  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const startedAt = Date.now()
  const run = await new Promise<{
    exitCode: number | null
    stdout: string
    stderr: string
    timedOut: boolean
  }>((resolve) => {
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const shell = verifyShellArgv(command)
    const child = spawnAgentProcess({
      kind: 'verify',
      command: shell.command,
      args: shell.args,
      cwd: worktreePath,
      env: input.env ?? buildChildEnv(),
      windowsHide: isWindows,
      ...(shell.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      // POSIX: process-group leader so a timeout kills the whole subtree (the
      // shell spawns the real test runner — killing only /bin/sh would orphan it).
      detached: !isWindows,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    // Awake time: a sleep with the verify running is not the verify hanging, and a
    // plain timer would kill it on wake, fail the verdict and spend a fix attempt.
    const timer = setAwakeTimeout(() => {
      timedOut = true
      // Kill the whole tree (SIGTERM → SIGKILL), not just the shell wrapper.
      killProcessTree(child)
    }, timeoutMs)
    child.stdout?.on('data', (d) => {
      stdout += String(d)
    })
    child.stderr?.on('data', (d) => {
      stderr += String(d)
    })
    child.on('error', (err) => {
      timer.clear()
      resolve({ exitCode: null, stdout, stderr: `${stderr}\n${String(err)}`, timedOut })
    })
    child.on('close', (code) => {
      timer.clear()
      resolve({ exitCode: code, stdout, stderr, timedOut })
    })
  })

  const det = deterministicResultSchema.parse({
    command,
    commandSource,
    exitCode: run.exitCode,
    passed: run.exitCode === 0 && !run.timedOut,
    stdoutTail: scrubResultSummary(run.stdout, TAIL_CHARS),
    stderrTail: scrubResultSummary(run.stderr, TAIL_CHARS),
    durationMs: Date.now() - startedAt,
    timedOut: run.timedOut,
  })
  if (input.evidence !== false) await appendEvidence(worktreePath, det, startedAt)
  return det
}
