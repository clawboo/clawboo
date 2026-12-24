// Server-side executor runner — the integration glue that drives a non-OpenClaw
// runtime through a single board task. It is the un-flagged graduation of the
// "a teammate is a RuntimeAdapter" idea: claim the task atomically (a lost claim
// is a 409 and is NEVER retried), open an execution row, acquire an isolated
// worktree (reusing an existing one for a cross-runtime continuation), assemble
// the prompt via @clawboo/executor/tiers (injecting the worktree handoff as the
// cold-resume context), drive the adapter's normalized event stream, then write
// the report-up summary + drive task status + clock-out an AGENT_HANDOFF.json.
//
// The runner talks ONLY through the RuntimeAdapter trait + an injected
// driver-backed adapter factory — it never assumes "a runtime == a spawned
// process", so a future non-subprocess participant (a human, UI-driven) slots in
// behind the same seam.

import { agedTaskPriority, PAUSED_RUN_CLASS } from '@clawboo/board-core'
import {
  addComment,
  giveBackJobRun,
  jobRunRefused,
  appendAudit,
  claimTask,
  completeExecutionProcess,
  createExecutionProcess,
  getAncestors,
  spawnDepth,
  getTask,
  getTaskVerification,
  classifyAttempts,
  getWorkspaceForTask,
  listExecutions,
  listUndeliveredInbox,
  INBOX_BUDGET_CHARS,
  packInboxRows,
  markInboxDelivered,
  recordExecutionUsage,
  recordRotation,
  recordSpend,
  releaseTask,
  scrubResultSummary,
  setTaskRunnerInputs,
  startReviewHeartbeat,
  startTaskHeartbeat,
  updateStatus,
  startRefusedBy,
  teamExists,
  type ClawbooDb,
  type DbExecutionProcess,
  type RunCostSource,
} from '@clawboo/db'

import { BUDGET_REFUSED_CLASS } from '@clawboo/board-core'
import { compactToolResultMarkdown } from '@clawboo/compaction'
import {
  DEFAULT_ROTATION,
  DEFAULT_RUN_SILENT_TIMEOUT_MS,
  resolveRuntimeIntegration,
  rotateSession,
  shouldRotate,
  withIdleTimeout,
  type Capabilities,
  type RunHandle,
  type RuntimeAdapter,
  type RuntimeEvent,
} from '@clawboo/executor'
import { assembleTiers } from '@clawboo/executor/tiers'
import type { PersonRef } from '@clawboo/protocol'
import {
  checkCostCap,
  createBreakerState,
  DEFAULT_MAX_DEPTH,
  isPolicyDenialCode,
  stepBreaker,
  toolSignature,
  usdToCents,
  usdToFractionalCents,
  type BreakerConfig,
  type BreakerTrip,
} from '@clawboo/governance'
import { classifyError, isHarnessBug, type RuntimeErrorClass } from '@clawboo/obs'
import { buildTurnEnvelope } from '@clawboo/team-orchestration'
import {
  isolationForTask,
  KeyedMutex,
  reconstructState,
  type AgentHandoffInput,
  type ResumeState,
} from '@clawboo/worktrees'

import { agentMkdir } from './agentUser/agentFs'
import { reserveRunBudget, type RunBudgetHold } from './budgetHold'
import { budgetPreflight, budgetRefusalText, reviewerBudgetRefusal } from './budgetPreflight'
import { getMcpAttachSecret } from './mcpAttachSecret'
import { buildResumeNote } from './resumeNote'
import { RunQueueAbortedError, withRunSlot } from './runSlots'
import { registerRunStop, type RunStopHandle } from './runStops'
import { registerRunSteer, type RunSteerHandle } from './runSteers'
import { verifyMaxAttempts } from './verification'
import { asksBeforeEveryCommand } from './verification/agentVerifyCommand'
import { DEFAULTS } from './defaults'
import { describeDegradations, planDegradations } from './degradation'
import { buildMemoryGuidance } from './memoryGuidance'
import { buildMemoryInjection } from './memoryInjection'
import {
  alertHarnessBug,
  emitEvent,
  logStructured,
  recordToolSpan,
  spanIdFor,
  withTaskSpan,
  type SpanCtx,
} from './obs'
import { markToolCallLogged } from './agentSource/loggedToolCalls'
import { isLocalModel } from './costUtils'
import { recordRunTokens } from './runTokenLog'
import type { RuntimeRunContext } from './runtimes'
import {
  estimateRunCostUsd,
  estimateRunCostUsdFromUsage,
  estimateTokensFromChars,
} from './runtimes/estimateCost'
import { runtimeIdentityHomePath } from './runtimes/identityHome'
import { loadAgentConfig } from './runtimes/native/agentConfigStore'
import { startFolderRun, type FolderRun } from './runtimes/teamFolderActivity'
import { ensureTeamWorkdir, taskRunFolderFor, TASK_FOLDER_NOTE } from './runtimes/teamWorkdir'
import { buildPersonaBlock } from './runtimes/personaBlock'
import { openRunRef, runPersonOf } from './runPerson'
import { notifyBlockedByAgent } from './teamChat/inboxNotices'
import {
  actOnTaskWorkspace,
  getTaskWorkspace,
  provisionTaskWorkspace,
  recordedCheckoutState,
  resumeTaskWorkspace,
  writeTaskHandoff,
} from './worktrees'

/**
 * The DEEPEST legal task depth (a root is depth 0), shared with the creation-side
 * caps via `@clawboo/governance` so the two can never drift to different numbers.
 *
 * Creation and dispatch read the same constant but compare it differently, and the
 * difference is deliberate: a create is refused when the PARENT is already at the
 * max (`parentDepth >= max`, so the child would be `max + 1`), while a dispatch is
 * refused only when the task ITSELF is past it (`depth > max`). They used to both
 * use `>=`, which meant the orchestrator happily created depth-2 tasks that this
 * runner then refused forever as `too_deep` — a card that looked workable and could
 * never run. The invariant now is: anything that can be created can be dispatched.
 */
export const MAX_SPAWN_DEPTH = DEFAULT_MAX_DEPTH

// Serializes dispatch per PERSISTENT identity home (keyed on the home path). Two
// concurrent runs of the same (runtime, agent) would otherwise spawn two
// processes against one native state.db — the board's atomic claim only dedupes
// a single TASK, not the per-home writer. The second concurrent run WAITS its
// turn; it is never dropped (no work lost). Ephemeral/connected runtimes don't
// share a state.db, so they're never keyed (run unserialized). Exported so the
// team-chat exchange serializes a persistent-home chat turn against an executor
// run for the SAME (runtime, agent) through this ONE shared instance, not a fork.
export const homeDispatchMutex = new KeyedMutex()

/** Bound on WAITING for an agent's home-dispatch mutex. The holder is bounded by
 *  the drain idle guard, so a healthy queue always advances; a waiter that still
 *  can't acquire within this window is stuck behind a wedged holder — reject with
 *  a typed error (surfaced as a run-start failure → the delegator is told)
 *  instead of freezing this agent's chat/1:1/routines forever. */
/** How long a run whose cost report just crossed a hard cap has to reach its
 *  terminal. Claude Code and Codex send their one cost report right beside their
 *  `done`, so a run that has finished lands inside this window and keeps its
 *  result; one that keeps working is stopped at its next event, and one that goes
 *  quiet is aborted when the window closes. */
export const BUDGET_STOP_GRACE_MS = 5_000

/** The budget a run can be stopped by: a budget scope, or its own per-node ceiling. */
type BudgetStopScope = 'agent' | 'mission' | 'team' | 'node'

/** Whether an event means the run is still working rather than ending. A fatal
 *  error is a run ending; a non-fatal one (a policy denial) is a run carrying on. */
function isMoreWork(ev: RuntimeEvent): boolean {
  switch (ev.kind) {
    case 'done':
      return false
    case 'error':
      return !ev.fatal
    case 'status':
      return ev.phase === 'thinking' || ev.phase === 'running'
    default:
      return true
  }
}

export const HOME_MUTEX_ACQUIRE_MS =
  Number(process.env['CLAWBOO_HOME_MUTEX_ACQUIRE_MS']) || 10 * 60_000

export interface RunTaskInput {
  db: ClawbooDb
  /** Build the adapter for this run, given the resolved run context. */
  makeAdapter: (ctx: RuntimeRunContext) => RuntimeAdapter
  taskId: string
  assigneeAgentId: string
  /** The verified person whose click started this run (a Retry is the retrier's).
   *  Absent: the run's person is its task's requester (see runPerson.ts). */
  startedBy?: PersonRef | null
  /** Set by `runTaskOnRuntime` for the run's life: the run's reference, which its
   *  Tools URL carries so a tool can act for the run's person. Never a caller's. */
  runRef?: string
  /** Git repo to branch the worktree from (file-mutating tasks). */
  repoPath?: string | null
  /** Task kind → isolation (research/review = none, code = worktree). */
  kind?: string
  /** Base URL of the running clawboo server (for the runtime's MCP attach). */
  mcpBaseUrl?: string | null
  model?: string | null
  apiKeyEnv?: Record<string, string>
  /** Pause-for-handoff: keep the worktree + release the task (another runtime resumes). */
  keepForResume?: boolean
  /** Compact the report-up summary (defaults to flag-gated compaction). */
  compact?: (text: string) => string
  maxSpawnDepth?: number
  /** Per-node (this run's) cost ceiling in cents — a hard cap independent of any
   *  budget row. Enforced inside the cost loop. */
  maxNodeCents?: number
  /** Override BUDGET_STOP_GRACE_MS (tests). */
  budgetStopGraceMs?: number
  /** Override how long a run's check may take (tests). */
  checkDeadlineMs?: number
  /** Tool-loop circuit-breaker overrides. Falls back to
   *  BREAKER_DEFAULTS. The cross-runtime backstop that halts a no-progress /
   *  thrashing loop, composing with — never double-aborting — the budget
   *  kill-switch. */
  breakerConfig?: Partial<BreakerConfig>
  /** A parent run's W3C traceparent — nests this run under it in the
   *  trace. Omit for a board-rooted run: the parent span is derived from the task's
   *  parentTaskId automatically (the ancestor chain IS the trace hierarchy). */
  parentTraceparent?: string | null
  /** Disable run-start memory auto-injection. Default off (inject on). Eval runs
   *  set this so seeded facts don't perturb deterministic baselines. */
  disableMemoryAutoInject?: boolean
  /** INTERNAL (the verification fix loop): >0 marks a re-dispatch of a task this
   *  runner already owns after a verify FAIL — the claim is skipped (the fix
   *  loop keeps the task `in_progress` by design, so a fresh claim would 409)
   *  and the verdict's structured {what, why, howToFix} rides the prompt. */
  fixCycle?: number
  /** Max successor sessions per task before rotation gives up (bounds the chain).
   *  Falls back to DEFAULT_ROTATION.maxRotations. */
  maxRotations?: number
  /** The board started this, not a person: it spends from the job's count of runs started
   *  by itself, and waits at its limit. */
  automaticStart?: boolean
  /** External cancellation. When it aborts (e.g. the dispatch client
   *  disconnected), the live run is aborted and the task released to `todo` —
   *  the run (and its subprocess) does not keep going after the caller is gone. */
  abortSignal?: AbortSignal
}

export type RunTaskResult =
  | {
      ok: false
      reason:
        | 'not_found'
        | 'conflict'
        | 'too_deep'
        | 'connected_substrate'
        | 'budget_paused'
        // A hard cap is not paused, but the room left under it is held by runs
        // already going (see budgetHold).
        | 'budget_held'
        // Isolation was required for a file-mutating task but could not be
        // provisioned; the run is refused rather than executed un-isolated.
        | 'workspace_unavailable'
        // A person paused its agent, team or task tree (or its team was archived).
        // Nothing was claimed, and the task starts again when that lifts.
        | 'paused'
        // Its team was deleted, which leaves its task rows behind. Nothing was claimed.
        | 'no_team'
    }
  | {
      ok: true
      runtimeId: string
      execId: string
      doneReason: 'success' | 'max_turns' | 'aborted' | 'error'
      status: string
      summary: string
      costUsd: number | null
      usedWorktree: boolean
      degradations: string[]
      /** Verification FAILED and parked the task `in_progress` — the wrapper's
       *  fix loop re-dispatches (outside the home mutex) or, on exhaustion,
       *  writes the parked alert. Inner runs only REPORT; the wrapper decides. */
      needsVerifyFix?: boolean
      /** A person moved the task's card and that stopped the run (see
       *  `stopTaskRuns`). Their move is the outcome, not a failure. */
      stoppedByPerson?: boolean
      /** That stop was a pause's: the run did not fail and did not finish. */
      stoppedByPause?: boolean
      /** The class a failed run (`doneReason: 'error'`) was filed under. */
      errorClass?: RuntimeErrorClass
    }

function defaultCompact(text: string): string {
  return compactToolResultMarkdown(text).text
}

/** The "mission" budget scope = the root of the delegation tree (a top-level task
 *  is its own mission). Spend rolls up here so one tree can't drain the org budget. */
function missionRootId(db: ClawbooDb, taskId: string): string {
  const ancestors = getAncestors(db, taskId)
  if (ancestors.length === 0) return taskId
  return ancestors.find((a) => a.parent_task_id == null)?.id ?? taskId
}

function formatResumeContext(r: ResumeState): string {
  if (!r.hasHandoff && r.done.length === 0 && !r.next) return ''
  const parts: string[] = ['# Resume — prior handoff (the work continues from here)']
  if (r.done.length) parts.push(`## Done so far\n${r.done.map((d) => `- ${d}`).join('\n')}`)
  if (r.broken.length)
    parts.push(`## Broken / unverified\n${r.broken.map((d) => `- ${d}`).join('\n')}`)
  if (r.next) parts.push(`## Next best step\n${r.next}`)
  if (r.whyBlocked) parts.push(`## Why blocked\n${r.whyBlocked}`)
  if (r.warnings.length) parts.push(`## Warnings\n${r.warnings.map((w) => `- ${w}`).join('\n')}`)
  parts.push(
    `## Commands\ninit: ${r.commands.init}\nverify: ${r.commands.verify}\nstart: ${r.commands.start}`,
  )
  return parts.join('\n\n')
}

/**
 * Outcome of acquiring a workspace.
 *
 * `cwd: null` with `ok: true` is a LEGITIMATE no-worktree run (a runtime that
 * doesn't do worktrees, or read-only research/review work that mutates no files).
 * `ok: false` means isolation was REQUIRED for this task but could not be
 * provided — the caller must fail the run rather than fall back to the server's
 * own working directory, which is what the drivers inherit when `cwd` is null.
 * `refusal` says which way the task goes: `unsafe_to_rebuild` waits for a
 * person (running again would refuse the same way), the others go back to
 * To do.
 */
type WorkspaceOutcome =
  | { ok: true; cwd: string | null; resume: ResumeState | null }
  | {
      ok: false
      refusal: 'no_isolation' | 'registration_unknown' | 'unsafe_to_rebuild' | 'rebuild_failed'
      reason: string
    }

/** The trail comment's tag for each refusal. */
const REFUSAL_TAG: Record<Extract<WorkspaceOutcome, { ok: false }>['refusal'], string> = {
  no_isolation: '[blocked: no isolation]',
  registration_unknown: '[not started: worktree unchecked]',
  unsafe_to_rebuild: '[blocked: worktree kept]',
  rebuild_failed: '[not started: worktree not rebuilt]',
}

function registrationUnknown(
  wtPath: string,
  repoPath: string | null | undefined,
): WorkspaceOutcome {
  return {
    ok: false,
    refusal: 'registration_unknown',
    reason: `Could not check the worktree at ${wtPath} against ${repoPath ?? 'its repository'} (git did not answer), so nothing was changed. The task can run again.`,
  }
}

function unsafeWorkspace(r: { worktreePath: string; why: string }): WorkspaceOutcome {
  return {
    ok: false,
    refusal: 'unsafe_to_rebuild',
    reason: `The worktree at ${r.worktreePath} could not be rebuilt without losing work: ${r.why}. Nothing in it was deleted. Commit or copy what you need from that folder, or remove it, then move the task back to To do.`,
  }
}

/**
 * Where a run with no worktree starts. `cwd` stays the WORKTREE (null here), since
 * the handoff and native-resume bookkeeping key on it; `runDir` is only the folder
 * the driver is started in: the task's own folder inside its team folder (see
 * teamWorkdir.ts), null for a runtime that does not get one. `teamFolder` is the
 * team folder holding it, where the run reports that it is working.
 */
async function folderForRun(
  runtimeId: string,
  /** `assigneeAgentId`: whose folder a task of no team gets with a user per agent. */
  task: { id: string; teamId: string | null; assigneeAgentId?: string | null },
): Promise<
  { ok: true; runDir: string | null; teamFolder: string | null } | { ok: false; reason: string }
> {
  const folder = taskRunFolderFor(runtimeId, task)
  if (!folder) return { ok: true, runDir: null, teamFolder: null }
  try {
    await ensureTeamWorkdir(folder.dir)
    return { ok: true, runDir: folder.dir, teamFolder: folder.teamFolder }
  } catch (e) {
    return {
      ok: false,
      reason: `Could not create the working folder ${folder.dir} for this run: ${e instanceof Error ? e.message : String(e)}`,
    }
  }
}

/** Acquire a worktree for the run — reuse an existing one (cross-runtime resume) or provision fresh. */
async function acquireWorkspace(
  taskId: string,
  caps: Capabilities,
  repoPath: string | null | undefined,
  kind: string,
): Promise<WorkspaceOutcome> {
  // `worktrees: false` means the runtime MANAGES ITS OWN workspace, not that it
  // has none. The only adapter that declares it is OpenClaw, a connected
  // substrate that runs inside its Gateway-owned workspace and is refused by
  // this runner before the claim (see the `connected_substrate` guard). Every
  // SPAWNED runtime declares `worktrees: true` and is therefore covered by the
  // file-mutating refusal further down, which is the case that matters: those
  // inherit this process's cwd when `cwd` is null. Keep this branch permissive —
  // refusing here guards an unreachable path and breaks the `worktrees: false`
  // fakes that let runner tests skip git setup.
  if (!caps.worktrees) return { ok: true, cwd: null, resume: null }

  const existing = await getTaskWorkspace(taskId)
  if (existing.ok && existing.workspace?.worktreePath) {
    const wtPath = existing.workspace.worktreePath
    // A GC sweep removes the worktree dir (keeping the branch) + marks the row
    // `stale`. Reusing the stored path would run in a missing cwd — detect a
    // reaped checkout (stale row / dir gone / not git-registered) and rebuild it
    // from the retained branch before use; fall through to a fresh provision
    // only if the rebuild can't run (no repoPath / branch gone).
    // Probed whenever the folder is there, a `stale` row included: the rebuild
    // may replace the folder, so a failed `git worktree list` must not read as
    // "reaped". It says nothing about a checkout that may be live. With agents on
    // their own OS user the checkout is the agent user's, asked about through
    // the agent host and against the agent user's copy of the repository.
    // Asked of the repository the row records: the checkout belongs to it (and
    // with agents on their own OS user, the agent's copy is derived from it).
    const { onDisk, registration } = await recordedCheckoutState(
      existing.workspace.repoPath || repoPath,
      wtPath,
    )
    if (registration === 'unknown') return registrationUnknown(wtPath, repoPath)
    const reaped =
      existing.workspace.status === 'stale' || !onDisk || registration === 'unregistered'
    if (!reaped) return { ok: true, cwd: wtPath, resume: existing.resume }
    if (repoPath) {
      const resumed = await resumeTaskWorkspace(taskId, { repoPath })
      if (resumed.ok) {
        let resume: ResumeState | null = null
        try {
          resume = await reconstructState(resumed.worktree.worktreePath)
        } catch {
          resume = null
        }
        return { ok: true, cwd: resumed.worktree.worktreePath, resume }
      }
      // A fresh provision would replace the folder the same way.
      if (resumed.reason === 'unsafe_to_rebuild') return unsafeWorkspace(resumed)
      // Refused for a reason a person can act on (Git LFS or submodules while
      // agents run as their own OS user): say it rather than retry.
      if (resumed.reason === 'not_supported') {
        return { ok: false, refusal: 'no_isolation', reason: resumed.why }
      }
      // Resume asks git again, and an unanswered check stops it the same way.
      if (resumed.reason === 'registration_unknown') {
        return registrationUnknown(resumed.worktreePath, repoPath)
      }
      // The branch is there but its checkout could not be rebuilt (agents on
      // their own OS user): a fresh provision would reset the branch, so the run
      // stops here and the task can run again.
      if (resumed.reason === 'rebuild_failed') {
        return {
          ok: false,
          refusal: 'rebuild_failed',
          reason: `Could not rebuild the worktree at ${resumed.worktreePath}: ${resumed.why}. Nothing was reset or deleted. The task can run again.`,
        }
      }
    }
  }

  // Read-only work (research / review) changes no repository, so it legitimately
  // runs without a worktree, in the task's own folder (see folderForRun).
  if (isolationForTask(kind) !== 'worktree') return { ok: true, cwd: null, resume: null }

  // From here the task DOES mutate files, so isolation is mandatory. Returning a
  // null cwd here would hand the driver the server's own working directory —
  // which the drivers run in with permission gates bypassed. Fail instead.
  if (!repoPath) {
    return {
      ok: false,
      refusal: 'no_isolation',
      reason:
        'This task changes files, so it needs an isolated git worktree, but no repository path was provided for it.',
    }
  }
  const prov = await provisionTaskWorkspace(taskId, { repoPath, kind })
  if (!prov.ok) {
    if (prov.reason === 'unsafe_to_rebuild') return unsafeWorkspace(prov)
    if (prov.reason === 'not_supported')
      return { ok: false, refusal: 'no_isolation', reason: prov.why }
    return {
      ok: false,
      refusal: 'no_isolation',
      reason: `Could not provision an isolated git worktree for this task at ${repoPath}.`,
    }
  }
  let resume: ResumeState | null = null
  try {
    resume = await reconstructState(prov.worktree.worktreePath)
  } catch {
    resume = null
  }
  return { ok: true, cwd: prov.worktree.worktreePath, resume }
}

/**
 * Run a single board task on a non-OpenClaw runtime, end to end. Returns a
 * structured result; never throws for the expected board outcomes (404 / 409 /
 * too-deep). The caller (REST handler / live smoke / test) supplies the adapter
 * factory + run context.
 */
export async function runTaskOnRuntime(caller: RunTaskInput): Promise<RunTaskResult> {
  // One controller for this run, aborted by the caller's own signal or by a
  // person moving the task's card (`stopTaskRuns`), so every abort check below
  // sees either.
  const controller = new AbortController()
  const forward = (): void => controller.abort()
  if (caller.abortSignal?.aborted) forward()
  else caller.abortSignal?.addEventListener('abort', forward, { once: true })
  // Whose run this is, decided once as it starts, for the tools that act for that
  // person (the login fill). Released below with the rest of the run.
  const runRef = openRunRef(
    caller.assigneeAgentId,
    runPersonOf({ db: caller.db, startedBy: caller.startedBy ?? null, taskId: caller.taskId }),
  )
  const input: RunTaskInput = { ...caller, abortSignal: controller.signal, runRef: runRef.ref }
  const stop = registerRunStop(input.taskId, forward, input.assigneeAgentId, { waiting: true })
  // The live run, once there is one, so a person's comment on the task can steer
  // it (`steerTaskRun`). Re-pointed on every rotation.
  const steerSlot: SteerSlot = { handle: null }
  try {
    return await runTaskOnRuntimeInner(input, stop, steerSlot)
  } finally {
    caller.abortSignal?.removeEventListener('abort', forward)
    stop.release()
    steerSlot.handle?.release()
    runRef.release()
  }
}

/** Where the inner run parks its steer registration for the outer to release. */
interface SteerSlot {
  handle: RunSteerHandle | null
}

async function runTaskOnRuntimeInner(
  input: RunTaskInput,
  stop: RunStopHandle,
  steerSlot: SteerSlot,
): Promise<RunTaskResult> {
  // Trace per MISSION: every run of one delegation tree shares the root task's id
  // as the trace key, so a multi-agent task renders as ONE trace.
  const traceId = missionRootId(input.db, input.taskId)
  // Nest this run under its parent run's span: an explicit parent traceparent
  // (cross-process) wins; otherwise derive the parent span from the board parent
  // task (the ancestor chain IS the trace hierarchy).
  const parentTaskId = !input.parentTraceparent
    ? (getTask(input.db, input.taskId)?.parentTaskId ?? null)
    : null
  // Tracks whether the atomic claim landed, so an UNEXPECTED throw below can put
  // the task back instead of leaving it wedged in `in_progress` until the stale
  // sweep. Every expected outcome already releases on its own path. Shared across
  // fix cycles: a cycle re-dispatches the SAME claim, so the newest cycle's
  // execution row is the one a throw has to close.
  const claimState: ClaimState = { claimed: false, stop, steer: steerSlot }
  const run = (attempt: RunTaskInput): Promise<RunTaskResult> =>
    withTaskSpan(
      {
        db: input.db,
        name: `run:${input.taskId}`,
        traceId,
        taskId: input.taskId,
        agentId: input.assigneeAgentId,
        parentTraceparent: input.parentTraceparent ?? null,
        parentSpanId: parentTaskId ? spanIdFor(parentTaskId) : null,
      },
      (span) => runTaskInner(attempt, span, claimState),
    ).finally(() => {
      // However the attempt ended, its budget hold goes with it (see budgetHold),
      // and so does its report that it is working in the team folder.
      claimState.hold?.release()
      claimState.hold = null
      claimState.folderRun?.release()
      claimState.folderRun = null
    })

  // Probe capabilities once (constructing the adapter is side-effect-free — no
  // process spawns until start()) to learn the integration class. A
  // persistent-home runtime (native + wrapped-oneshot like Hermes) shares one
  // state.db per (runtime, identity), so its dispatch is serialized on that home
  // path; ephemeral/connected runs are not keyed. The connected refusal still
  // lands inside runTaskInner (homeKey is null for connected).
  const probe = input.makeAdapter({})
  const homeKey =
    resolveRuntimeIntegration(probe.capabilities()).home.kind === 'persistent'
      ? runtimeIdentityHomePath(probe.id, input.assigneeAgentId)
      : null
  const locked = (attempt: RunTaskInput): Promise<RunTaskResult> =>
    homeKey
      ? homeDispatchMutex.run(homeKey, () => run(attempt), {
          acquireTimeoutMs: HOME_MUTEX_ACQUIRE_MS,
        })
      : run(attempt)
  // One of the process's run slots (see runSlots), taken BEFORE the home lock so a
  // run waiting for a slot holds nothing another run needs. The wait comes before
  // the claim, so a queued task stays in `todo`. The slot is held until the run,
  // its completion and its review are over: the critic runs inside it and takes
  // none of its own, which would deadlock a cap of one.
  const startingTask = getTask(input.db, input.taskId)
  const pauseSubject = {
    agentId: input.assigneeAgentId,
    teamId: startingTask?.teamId ?? null,
    taskId: input.taskId,
  }
  // A paused agent, team or task tree does not join the queue to wait for its
  // resume: nothing is claimed and the caller hears why. The queue reads the pause
  // again before it grants, for a pause placed while this run waits there.
  if (startRefusedBy(input.db, pauseSubject)) return { ok: false, reason: 'paused' }
  const runOnce = (attempt: RunTaskInput): Promise<RunTaskResult> =>
    withRunSlot(
      () => {
        stop.started()
        return locked(attempt)
      },
      {
        key: homeKey,
        signal: input.abortSignal,
        rank: { priority: startingTask ? agedTaskPriority(startingTask, Date.now()) : 0 },
        paused: () => startRefusedBy(input.db, pauseSubject) !== null,
      },
    ).catch((err: unknown): RunTaskResult => {
      // Cancelled while queued (the caller left, or a person moved the card): the
      // same outcome as the aborted-waiter check before the claim.
      if (err instanceof RunQueueAbortedError) return { ok: false, reason: 'conflict' }
      throw err
    })

  // The liveness beat is owned HERE — outside the mutex — so one interval spans
  // the slot and mutex waits, the run, and every fix cycle, and the `finally` guarantees
  // it stops on EVERY exit including a throw. (A leaked beat kept a parked task
  // eternally fresh: the sweep could never reclaim it while the process lived.)
  // Pre-claim beats no-op via the in_progress + assignee guard.
  // It follows this run's execution, which each fix cycle replaces.
  const stopBeat = startTaskHeartbeat(input.db, input.taskId, {
    assigneeAgentId: input.assigneeAgentId,
    execId: () => claimState.execId ?? null,
  })
  // In review the run is still open while its work is checked, and the other beat
  // leaves such a task alone. A check can take many minutes, and a silent one reads
  // as a run that died with its process.
  const stopReviewBeat = startReviewHeartbeat(input.db, input.taskId, {
    assigneeAgentId: input.assigneeAgentId,
  })
  try {
    let result = await runOnce(input)
    // ── The verification fix loop — OUTSIDE the mutex ─────────────────────────
    // Each fix cycle acquires the home mutex FRESH. (The first version recursed
    // from inside the mutex-holding run; KeyedMutex is not reentrant, so cycle 1
    // queued behind its own caller, waited out the acquire timeout, and threw —
    // the quality loop never ran once on a persistent-home runtime.)
    //
    // The bound comes from `verifyMaxAttempts()`, the SAME reader the verdict uses,
    // so the loop and the policy can no longer disagree about when the budget is
    // spent (they did: 1 here against 3 there, which made exhaustion unreachable).
    // It is a belt, not the brake: exhaustion now yields a `blocked` terminal, and
    // `needsVerifyFix` is only set for an `in_progress` one, so the loop ends on
    // its own. Parking is announced where that terminal is decided
    // (`actOnTaskWorkspace`), unconditionally — not here, where it depended on a
    // status write having succeeded.
    const maxFix = Math.max(0, verifyMaxAttempts() - 1)
    let cycle = 0
    while (result.ok && result.needsVerifyFix && cycle < maxFix) {
      // A fix round is a run nobody asked for. At the job's limit the task waits in To do,
      // with the check it failed still on it, until a person says to carry on.
      if (jobRunRefused(input.db, input.taskId)) {
        if (updateStatus(input.db, input.taskId, 'todo', { keepVerdict: true }).ok)
          addComment(
            input.db,
            input.taskId,
            'This job has started as many runs by itself as it may, so the next fix waits for a person.',
            'system',
          )
        break
      }
      cycle++
      result = await runOnce({ ...input, fixCycle: cycle })
    }
    // A pause landed between two fix cycles: this run still holds the claim, with
    // no run left to give it back. To do, to start again on resume.
    if (!result.ok && stop.byPause && getTask(input.db, input.taskId)?.status === 'in_progress') {
      releaseTask(input.db, input.taskId, { keepVerdict: true })
    }
    // Its team was deleted between two fix cycles: the same, with no resume to come.
    if (
      !result.ok &&
      result.reason === 'no_team' &&
      getTask(input.db, input.taskId)?.status === 'in_progress'
    ) {
      releaseTask(input.db, input.taskId)
    }
    return result
  } catch (err) {
    // Safety net for an UNEXPECTED throw (a driver blowing up, a disk error mid-run):
    // without this the task keeps its claim and sits `in_progress` with no runner
    // behind it until the stale sweep. Release so it is retryable, then rethrow —
    // the failure itself is still the caller's to handle.
    if (claimState.claimed) {
      try {
        // ONLY release a task that is still mid-run. A throw can also happen after
        // the run reached a terminal state (e.g. writing the handoff on the success
        // path); releasing then would resurrect a finished task and clear its
        // verification verdict, which is worse than the stranded claim we're fixing.
        // Close the execution row first: releasing the task without it leaves an
        // orphaned `running` execution that only boot-time reconciliation clears.
        const message = scrubResultSummary(err instanceof Error ? err.message : String(err))
        const current = input.db ? getTask(input.db, input.taskId) : null
        const lastRun = input.db ? listExecutions(input.db, input.taskId).at(-1) : null
        // The check blew up or never answered, with this run still open. Nothing will
        // finish it, so the task waits for a person, as when a restart cuts one short.
        // Parked first: until the move lands the run stays open, so the sweep finds
        // the task and tries again once the beat stops.
        const parkingCheck =
          current?.status === 'in_review' &&
          lastRun?.id === claimState.execId &&
          lastRun?.status === 'running'
        if (
          !parkingCheck ||
          updateStatus(input.db, input.taskId, 'blocked', {
            waitingOn: { kind: 'verification', state: 'could_not_run' },
          }).ok
        ) {
          const closed = claimState.execId
            ? completeExecutionProcess(input.db, claimState.execId, {
                status: 'failed',
                error: message,
              })
            : null
          // The closing event is what tells the delegator ("finished with failed").
          if (closed)
            emitEvent(input.db, {
              kind: 'execution_completed',
              traceId,
              taskId: input.taskId,
              teamId: current?.teamId ?? null,
              agentId: input.assigneeAgentId,
              runtime: probe.id,
              data: { execId: closed.id, status: 'failed', error: message },
            })
          if (current?.status === 'in_progress') {
            releaseTask(input.db, input.taskId)
          } else if (parkingCheck) {
            addComment(
              input.db,
              input.taskId,
              `The check on this task's work could not finish, so it is waiting for you. Retry runs it again. ${message}`,
              'system',
            )
            emitEvent(input.db, {
              kind: 'status_changed',
              taskId: input.taskId,
              teamId: current.teamId ?? null,
              agentId: input.assigneeAgentId,
              data: { to: 'blocked', reason: 'check_interrupted' },
            })
          }
        }
      } catch {
        // Best effort — never mask the original error with a cleanup failure.
      }
    }
    throw err
  } finally {
    stopBeat()
    stopReviewBeat()
  }
}

/** Mutable run state shared with `runTaskInner` (see the safety net above). */
interface ClaimState {
  claimed: boolean
  /** Set once the execution row exists, so an unexpected throw can close it. */
  execId?: string
  /** How a person's move stops this run, and the note it left. */
  stop?: RunStopHandle
  /** Where the live run is registered so a person's comment can steer it. */
  steer?: SteerSlot
  /** The current attempt's budget hold, released when the attempt ends. */
  hold?: RunBudgetHold | null
  /** The current attempt's report of working in the team folder, ended with it. */
  folderRun?: FolderRun | null
}

/** The scope whose hard cap is paused now, read before a run rotates to a fresh
 *  session (see the rotation loop), or null. A read that fails lets it rotate,
 *  as a failed spend write lets a run go on. */
function pausedScopeBeforeRotation(
  db: ClawbooDb,
  scopes: { agentId: string; missionId: string | null; teamId: string | null | undefined },
): BudgetStopScope | null {
  try {
    const pre = budgetPreflight(db, scopes)
    return pre.blocked && pre.scope !== 'tenant' ? pre.scope : null
  } catch {
    return null
  }
}

/**
 * This run's own agent blocked its task (its `block_task`): the task sits Blocked and
 * no person put it there. A person's block stops the run (`stopTaskRuns`), and the
 * move's time on the task catches one the stop could not reach: the instant the run
 * ended, or a second server. Read with the rule Needs you uses for a person's block.
 */
function blockedByOwnAgent(
  db: ClawbooDb,
  taskId: string,
  run: { startedAt: number | null; claimedAt: number | null; createdAt: number },
  stop: RunStopHandle | undefined,
): boolean {
  const task = getTask(db, taskId)
  if (task?.status !== 'blocked' || stop?.note != null) return false
  const movedAt = task.personMovedAt
  return movedAt == null || movedAt <= (run.startedAt ?? run.claimedAt ?? run.createdAt)
}

/** Point the task's steer registration at `run` (the first run, or a rotated
 *  successor, or a fix cycle's re-dispatch). */
function pointSteerAt(
  claimState: ClaimState,
  taskId: string,
  adapter: RuntimeAdapter,
  run: RunHandle,
): void {
  if (!claimState.steer) return
  claimState.steer.handle?.release()
  claimState.steer.handle = registerRunSteer(taskId, adapter, run)
}

async function runTaskInner(
  input: RunTaskInput,
  span: SpanCtx,
  claimState: ClaimState = { claimed: false },
): Promise<RunTaskResult> {
  const { db, taskId, assigneeAgentId } = input
  const compact = input.compact ?? defaultCompact
  const maxDepth = input.maxSpawnDepth ?? MAX_SPAWN_DEPTH

  // A run can sit queued behind a same-identity dispatch in the home mutex for the
  // whole duration of the prior run. If the caller disconnected meanwhile (its
  // AbortController fired), bail BEFORE the claim so a dead waiter never mutates the
  // board or spawns a process — it just releases its turn. Lands here, alongside the
  // connected-substrate + budget-paused pre-claim refusals, so the board is untouched.
  if (input.abortSignal?.aborted) return { ok: false, reason: 'conflict' }

  const task = getTask(db, taskId)
  if (!task) return { ok: false, reason: 'not_found' }

  // A team that was deleted runs nothing, whatever path asked: the folder below would
  // come back, and the spend would land on a budget nobody can see.
  if (task.teamId && !teamExists(db, task.teamId)) return { ok: false, reason: 'no_team' }

  // Bounded recursion via the board ancestor chain (single reduce point). `>` not
  // `>=`: a task sitting exactly AT the ceiling is the deepest legal one, and the
  // creation caps already guarantee nothing deeper exists. See MAX_SPAWN_DEPTH.
  if (spawnDepth(getAncestors(db, taskId)) > maxDepth) return { ok: false, reason: 'too_deep' }
  // A person's main task holds a request and never runs by itself.
  if (task.isMainTask === 1) return { ok: false, reason: 'conflict' }

  // Probe static capabilities (no driver is created until start()).
  const probe = input.makeAdapter({})
  const caps = probe.capabilities()
  const runtimeId = probe.id
  const degr = planDegradations(caps)

  // Native-preservation routing BY CONSTRUCTION: the integration depth comes
  // from capabilities(), never from a runtime-id switch. A connected-substrate
  // runtime (OpenClaw) executes over its LIVE connection — this one-shot runner
  // must never spawn it — and the refusal lands BEFORE the claim so a misrouted
  // call never mutates the board.
  const integration = resolveRuntimeIntegration(caps)
  if (integration.home.kind === 'connected') return { ok: false, reason: 'connected_substrate' }

  // Pre-flight cap gate: a paused CAP budget blocks the dispatch BEFORE the claim,
  // so an over-budget run never mutates the board or spawns a process, and so does
  // a cap whose remaining room runs already going have set aside. Lands here (like
  // the connected-substrate refusal) so the board is untouched. A run let start
  // holds its estimate on every budget it counts toward until the attempt ends
  // (see budgetHold). Only a cap-mode scope refuses; warn budgets never do;
  // uncapped runs proceed.
  const gate = reserveRunBudget(
    db,
    { agentId: assigneeAgentId, missionId: missionRootId(db, taskId), teamId: task.teamId },
    { kind: 'task', ref: taskId },
  )
  if (gate.blocked) {
    return { ok: false, reason: gate.reason === 'held' ? 'budget_held' : 'budget_paused' }
  }
  const hold = gate.hold
  claimState.hold = hold

  const runReason = input.fixCycle
    ? 'verify-fix'
    : degr.resumeViaHandoff
      ? 'resume-via-handoff'
      : 'run'
  let claimedExec: DbExecutionProcess | null = null
  if (!input.fixCycle) {
    // Atomic claim: a lost claim is a conflict and is NEVER retried. The run opens in
    // the same write, so the task is stamped with it and takes what waits on it.
    const claim = claimTask(db, taskId, assigneeAgentId, runtimeId, {
      run: { executorType: runtimeId, runReason, automatic: input.automaticStart === true },
    })
    if (!claim.ok || !claim.execution) return { ok: false, reason: 'conflict' }
    claimedExec = claim.execution
  } else {
    // Fix re-dispatch of a task this runner already owns (verify FAIL keeps it
    // `in_progress`): verify ownership instead of claiming. Anything else —
    // released, reassigned, human-moved — means the fix loop lost the task.
    const cur = getTask(db, taskId)
    if (!cur || cur.status !== 'in_progress' || cur.assigneeAgentId !== assigneeAgentId)
      return { ok: false, reason: 'conflict' }
  }
  // From here the task is ours (freshly claimed, or re-verified for a fix cycle);
  // an unexpected throw must release it (see the safety net in runTaskOnRuntime).
  claimState.claimed = true

  // Kept on the task so a person's Retry or Assign runs it this way again
  // (worktree, verification), not as a team-chat turn. See lib/runnerRerun.
  // Written AFTER `claimed`, and best-effort: a failed write must neither strand
  // the claimed task nor stop the run it describes. The handoff pause is not
  // kept (see @clawboo/db runnerInputs).
  if (!input.fixCycle) {
    try {
      setTaskRunnerInputs(db, taskId, {
        runtime: runtimeId,
        assigneeAgentId,
        repoPath: input.repoPath ?? null,
        kind: input.kind ?? null,
        model: input.model ?? null,
        ...(input.maxNodeCents != null ? { maxNodeCents: input.maxNodeCents } : {}),
      })
    } catch (err) {
      logStructured({
        level: 'warn',
        component: 'executorRunner',
        action: 'runner_inputs_unsaved',
        correlationId: span.traceId,
        traceId: span.traceId,
        spanId: span.spanId,
        taskId,
        agentId: assigneeAgentId,
        runtime: runtimeId,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  // A fix cycle holds the claim already: its run moves the task's stamp to itself.
  // It counts toward its job in the same write, as a claim does.
  const exec =
    claimedExec ??
    createExecutionProcess(db, { taskId, executorType: runtimeId, runReason, countJobRun: true })
  // Share it with the outer safety net so an unexpected throw can close the row
  // instead of leaving it `running` with no runner behind it. (The liveness beat
  // is owned by the runTaskOnRuntime wrapper — one interval spanning the mutex
  // wait, this run, and any fix cycles, stopped in a finally so no exit path can
  // leak it.)
  claimState.execId = exec.id
  emitEvent(db, {
    kind: 'execution_started',
    traceId: span.traceId,
    spanId: span.spanId,
    taskId,
    teamId: task.teamId,
    agentId: assigneeAgentId,
    runtime: runtimeId,
    data: { execId: exec.id, executorType: runtimeId },
  })

  const kind = input.kind ?? 'code'
  const acquired = await acquireWorkspace(taskId, caps, input.repoPath, kind)
  // No worktree (read-only work): the run still starts in a folder of its own,
  // the task's, never the server's working directory.
  const runFolder =
    acquired.ok && acquired.cwd === null
      ? await folderForRun(runtimeId, {
          id: taskId,
          teamId: task.teamId ?? null,
          assigneeAgentId,
        })
      : ({ ok: true, runDir: null, teamFolder: null } as const)
  const workspace: WorkspaceOutcome = runFolder.ok
    ? acquired
    : { ...runFolder, refusal: 'no_isolation' }

  // Isolation was required but unavailable. Running now would execute the agent
  // in the SERVER's own working directory with permission gates bypassed, so the
  // run is refused and the task released for a human to fix the repo path.
  if (!workspace.ok) {
    addComment(db, taskId, `${REFUSAL_TAG[workspace.refusal]} ${workspace.reason}`, 'system')
    // BIND the result. `completeExecutionProcess` refuses (returns null) when
    // the row is already terminal — a stale sweep got there first. Emitting
    // regardless told obs 'succeeded' while the ledger said 'timed_out'.
    const ledgerClosed = completeExecutionProcess(db, exec.id, {
      status: 'failed',
      error: `workspace_unavailable: ${workspace.reason}`,
    })
    if (ledgerClosed)
      emitEvent(db, {
        kind: 'execution_completed',
        traceId: span.traceId,
        spanId: span.spanId,
        taskId,
        teamId: task.teamId,
        agentId: assigneeAgentId,
        runtime: runtimeId,
        data: { execId: exec.id, status: 'failed', error: 'workspace_unavailable' },
      })
    // A checkout that could hold work waits in Needs you: a run released to To
    // do would start again and refuse the same way, comment after comment.
    if (
      workspace.refusal !== 'unsafe_to_rebuild' ||
      !updateStatus(db, taskId, 'blocked', { waitingOn: { kind: 'failure' } }).ok
    ) {
      releaseTask(db, taskId)
    }
    return { ok: false, reason: 'workspace_unavailable' }
  }
  const { cwd, resume } = workspace
  const runDir = runFolder.ok ? runFolder.runDir : null
  // No worktree: this run's folder sits in the team folder the team chat shares,
  // so it reports that it is working there, and a team-chat work check waits for
  // it. A run in a worktree has its own checkout (see teamFolderActivity).
  const teamFolder = runFolder.ok ? runFolder.teamFolder : null
  if (teamFolder) claimState.folderRun = startFolderRun(teamFolder, assigneeAgentId)

  // Memory auto-injection: seed the most-relevant facts for the task into the
  // VOLATILE tier (cache-safe — never the cached prefix, per the KV-cache
  // discipline). Default-on; a no-op when memory is empty (fresh installs) or the
  // task opts out. Computed once and reused across rotations.
  const memoryBlock = input.disableMemoryAutoInject
    ? ''
    : await buildMemoryInjection({
        db,
        query: `${task.title}\n${task.description ?? ''}`,
        scope: { teamId: task.teamId, agentId: assigneeAgentId },
        maxChars: DEFAULTS.memoryAutoInjectMaxChars,
        topK: DEFAULTS.memoryAutoInjectTopK,
        // Citation provenance: the 'cited' rows this injection writes dedupe on
        // (factId, taskId), so rotations/retries never inflate usage counts.
        taskId,
        runtime: runtimeId,
      })

  // Assemble the prompt: stable task brief → context (resume handoff + MCP note +
  // degradation notes [+ a rotation handoff note when resuming a rotated session])
  // → volatile (the auto-injected memory). The handoff is the cross-runtime carrier.
  const resumeCtx = resume ? formatResumeContext(resume) : ''
  // TeamChat is only named when the run is TEAM-SCOPED. The attach URL carries
  // the author binding from `scope.teamId`; with no team there is no binding, and
  // the server serves an unbound HTTP session no TeamChat tools at all, so
  // prompting `team_chat_post` on such a run would name a tool it does not have.
  // A teamless task simply has no room to post to.
  const mcpNote = input.mcpBaseUrl
    ? [
        'You have clawboo Tasks / Memory / Tools available over MCP — use them to read shared context, claim/update board tasks, and record decisions.',
        'You are one agent working a shared board: check `list_tasks` before starting so you do not duplicate a teammate.',
        task.teamId
          ? 'Use `team_chat_post` to tell your team when you finish something significant or discover something that changes their work (a wrong assumption, a shared file you changed, a blocker), and `team_chat_subscribe` to catch up on what they posted while you were busy.'
          : '',
        'Report a concise summary when done.',
      ]
        .filter(Boolean)
        .join(' ')
    : 'Report a concise summary when done.'
  const degrNotes = describeDegradations(degr)
  const memoryGuidance = buildMemoryGuidance(runtimeId, Boolean(input.mcpBaseUrl))
  // A worktree run is checked when it ends, by the VERIFY_CMD in its init.sh,
  // which starts as a placeholder that fails the check. Say so up front, or the
  // first check always fails and spends an attempt. An agent that asks before
  // every command is checked only by a command a person chose, so it is told to
  // leave VERIFY_CMD alone instead (see `agentMayChooseVerifyCommand`). A run in
  // its task's folder is told where its files go.
  const folderNote = cwd
    ? asksBeforeEveryCommand(runtimeId)
      ? "You are working in this task's own git worktree. Read `TASK.md` there first. When you finish, Clawboo checks the work with the verify command set for the team, if there is one. It does not run a `VERIFY_CMD` you write in `init.sh`, whatever `TASK.md` says, because you run commands only with a person's approval, so leave it as it is."
      : "You are working in this task's own git worktree. Read `TASK.md` there first. When you finish, Clawboo checks the work by running `VERIFY_CMD` from `init.sh`, and the placeholder it starts with counts as a failed check, so set it to the command that proves the work (for example `npm test`) before you finish."
    : runDir
      ? TASK_FOLDER_NOTE
      : ''
  const baseContext = [
    resumeCtx,
    mcpNote,
    folderNote,
    memoryGuidance,
    degrNotes.length ? `Degradations applied: ${degrNotes.join('; ')}.` : '',
  ]
    .filter(Boolean)
    .join('\n\n')
  // The verification fix note (fix-cycle runs only): the critic's structured
  // {what, why, howToFix} is the whole point of the re-dispatch — the one agent
  // that can fix the failure finally SEES why it failed.
  const fixNote = input.fixCycle
    ? (() => {
        const v = getTaskVerification(db, taskId)
        // The structured error lives on the ATTEMPT (each cycle records one) —
        // the latest attempt is the failure this re-dispatch exists to fix.
        const se = v?.attempts[v.attempts.length - 1]?.structuredError ?? null
        return se
          ? `## Verification failed — fix this before finishing\nWhat: ${se.what}\nWhy: ${se.why}\nHow to fix: ${se.howToFix}`
          : '## Verification failed — read the latest verification comment on this task and fix it before finishing.'
      })()
    : ''

  // Interrupted-work note: the PREVIOUS attempt's tombstone, read back to the one
  // agent that can act on it. A killed run leaves `orphaned:` / `stale:` on its
  // ledger row and nothing ever showed that to anybody, so a re-dispatch started
  // cold and could redo a side effect the dead attempt had already performed.
  // Suppressed on a fix cycle (that re-dispatch carries its own verdict note).
  // EXCLUDE this run's own row. It was opened moments ago and is still
  // `running`, so leaving it in makes the newest attempt look like an ordinary
  // in-flight one and the previous crash is never seen.
  const priorAttempts = classifyAttempts(listExecutions(db, taskId).filter((e) => e.id !== exec.id))
  const resumeNote =
    buildResumeNote({
      attempts: priorAttempts,
      hasWorktree: Boolean(getWorkspaceForTask(db, taskId)),
      ...(input.fixCycle ? { fixCycle: input.fixCycle } : {}),
    }) ?? ''

  // Since-you-were-away digest: undelivered mailbox rows for this assignee ride
  // the run's context; marked delivered only after the run actually starts.
  const inboxRows = listUndeliveredInbox(db, assigneeAgentId, {
    teamId: task.teamId ?? null,
    limit: 20,
  })
  // Addressed, exactly as on the team-chat path. The SAME mailbox must not render two
  // different ways depending on which path woke the agent: that is how an agent learns
  // that one framing means something and the other does not. Only rendered rows get
  // marked (the delivery guarantee lives in packInboxRows).
  const renderedDigest = packInboxRows(inboxRows, INBOX_BUDGET_CHARS)
  const inboxDigest =
    buildTurnEnvelope({
      addressed: renderedDigest.bodies.length ? [{ text: renderedDigest.bodies.join('\n') }] : [],
    }) ?? ''
  // A board run does NOT go through the team preamble, so the persona has to be
  // injected here too or a codex/claude-code/hermes agent works its tasks with
  // no persona at all while the same agent has one in team chat. It rides the
  // STABLE tier: it does not change between turns of the same task.
  const personaBlock = buildPersonaBlock(db, assigneeAgentId, runtimeId)
  const assemblePrompt = (handoffNote: string): string =>
    assembleTiers({
      stable: [personaBlock, `# Task: ${task.title}\n\n${task.description ?? ''}`]
        .filter(Boolean)
        .join('\n\n'),
      context: [baseContext, resumeNote, fixNote, handoffNote, inboxDigest]
        .filter(Boolean)
        .join('\n\n'),
      volatile: memoryBlock,
    }).prompt

  // A persistent-home runtime gets ONE stable home per (runtime, identity)
  // under clawboo's own state dir — where its native skills/memory accrue
  // across runs. The runner only computes the path (side-effect free); the
  // driver provisions it. NOTE the verification critic builds its own ctx
  // WITHOUT a homeDir on purpose: builder ≠ judge — the reviewer must not
  // share the builder's native memory.
  const homeDir =
    integration.home.kind === 'persistent'
      ? runtimeIdentityHomePath(runtimeId, assigneeAgentId)
      : null
  // Materialize the persistent identity home owner-only (0700) before the driver
  // touches it — it holds the runtime's private memory/transcripts, which must
  // not land world-readable on a multi-user host (matches the Hermes home mode).
  // It is agent space, so the agent host makes it when agents run as their own
  // OS user.
  if (homeDir) await agentMkdir(homeDir, { mode: 0o700 }).catch(() => {})
  const baseSessionKey = `runtime:${runtimeId}:task:${taskId}`
  const ctx: RuntimeRunContext = {
    cwd: cwd ?? runDir,
    // A run in its task's folder may still read the team folder holding it.
    ...(cwd === null && runDir && teamFolder ? { readRoot: teamFolder } : {}),
    model: input.model ?? null,
    // Same-runtime continuation resumes the prior NATIVE session (the id rides
    // the worktree handoff); a cross-runtime pickup gets the prose ResumeState
    // only and starts a fresh native session.
    resume: resume?.lastRuntime === runtimeId ? (resume.nativeSessionId ?? null) : null,
    mcpBaseUrl: input.mcpBaseUrl ?? null,
    // The run's authoritative memory scope — bound onto the shared Memory MCP so
    // saves are team-shared + reads team-limited (matches the injection scope).
    // runtime/taskId/sessionKey ride along as PROVENANCE stamps only (prov*
    // attach params) — they never widen visibility.
    memoryScope: {
      teamId: task.teamId ?? null,
      agentId: assigneeAgentId,
      attachSecret: getMcpAttachSecret(db),
      runtime: runtimeId,
      taskId,
      sessionKey: baseSessionKey,
      // The task this run works on, for the Tasks tools' default (signed onto
      // the Tasks URL). `taskId` above stamps memory provenance only.
      boundTaskId: taskId,
      // The run's ledger row, recorded with each write its Tasks tools make.
      boundExecutionId: exec.id,
      // The run's reference, so a tool acting for the run's person finds the run.
      ...(input.runRef ? { boundRunRef: input.runRef } : {}),
    },
    homeDir,
    ...(input.apiKeyEnv ? { apiKeyEnv: input.apiKeyEnv } : {}),
  }
  const adapter = input.makeAdapter(ctx)
  // What the current pass was sent: the input side of its spend estimate when the
  // runtime reports no cost.
  let passPromptChars = 0
  const startRun = (sessionKey: string, context: string): Promise<RunHandle> => {
    passPromptChars = task.title.length + context.length
    return adapter.start(
      { taskId, teamId: task.teamId },
      {
        agentId: assigneeAgentId,
        sessionKey,
        message: task.title,
        model: input.model ?? null,
        context,
        childToolBlocklist: ['sessions_send'], // children never fan out further
      },
    )
  }
  // The final gate, right before the model call: the budgets this run holds are
  // read again, so a cap that paused while the run got ready (its folder, its
  // memory, its prompt) refuses it now, before anything is spent. The task is
  // claimed by now, so it goes back to To do with the reason, like a run a cap
  // stopped.
  const finalGate = hold.recheck()
  if (finalGate.blocked) {
    const error = `budget_${finalGate.reason}:${finalGate.scope}`
    const refusedStatus = finalGate.reason === 'held' ? 'budget_held' : 'budget_paused'
    addComment(db, taskId, budgetRefusalText(finalGate.scope, finalGate.reason), 'system')
    // It never started, so its job's count gets back what opening it took.
    giveBackJobRun(db, exec.id)
    const ledgerClosed = completeExecutionProcess(db, exec.id, {
      status: refusedStatus,
      error,
      errorClass: BUDGET_REFUSED_CLASS,
    })
    if (ledgerClosed)
      emitEvent(db, {
        kind: 'execution_completed',
        traceId: span.traceId,
        spanId: span.spanId,
        taskId,
        teamId: task.teamId,
        agentId: assigneeAgentId,
        runtime: runtimeId,
        data: { execId: exec.id, status: refusedStatus, error },
      })
    releaseTask(db, taskId)
    return { ok: false, reason: finalGate.reason === 'held' ? 'budget_held' : 'budget_paused' }
  }
  let run = await startRun(baseSessionKey, assemblePrompt(''))
  pointSteerAt(claimState, taskId, adapter, run)
  // The run started with the digest in its context — mark the RENDERED rows
  // delivered (truncated-out rows stay undelivered by design).
  if (renderedDigest.includedIds.length > 0) {
    try {
      markInboxDelivered(db, renderedDigest.includedIds, 'digest')
    } catch {
      /* best-effort; undelivered rows simply ride the next digest */
    }
  }

  // External cancellation (the dispatch client disconnected): abort the live run
  // so it (and its subprocess) doesn't keep going. `run` is reassigned on
  // rotation, so the listener reads the CURRENT handle each time it fires. The
  // adapter's abort ends the event stream (the contract surfaces `done:aborted`);
  // `stopForCancel` is the belt-and-suspenders that forces the aborted terminal +
  // blocks rotation even if a runtime mis-maps the kill.
  let stopForCancel = false
  const onExternalAbort = (): void => {
    stopForCancel = true
    void adapter.abort(run)
  }
  if (input.abortSignal) {
    if (input.abortSignal.aborted) onExternalAbort()
    else input.abortSignal.addEventListener('abort', onExternalAbort, { once: true })
  }

  // Drive the normalized event stream to its terminal `done`.
  let lastText = ''
  let summary = ''
  // True when `summary` is the agent's own last text because the terminal event
  // carried none. A failure is never classified from it: that is prose.
  let summaryIsAgentText = false
  // The run's cost, summed over every cost event in every rotation pass.
  let costUsd: number | null = null
  // True once any part of `costUsd` was estimated from tokens rather than reported.
  let runCostEstimated = false
  let inputTokens = 0
  let outputTokens = 0
  // The run's token totals for the ledger, summed over every cost event in every
  // rotation pass like `costUsd`. The per-pass values above describe the current
  // context (the rotation watermark reads them) and reset each pass.
  let runInputTokens = 0
  let runOutputTokens = 0
  let runSawUsage = false
  // True once any part of `costUsd` was estimated from characters (a pass that
  // reported no spend), and once any part was a paid model rather than a local one.
  let runCharEstimated = false
  let runPaid = false
  // Tokens guessed from characters for passes that reported none (Tokens Used only).
  let runGuessedInputTokens = 0
  let runGuessedOutputTokens = 0
  // The model the run's cost events named last, for Tokens Used.
  let runModel: string | null = null
  let doneReason: 'success' | 'max_turns' | 'aborted' | 'error' = 'error'
  // The typed cause the last fatal error carried (`authentication_failed`, ...):
  // what the run's failure is classified by, beside its message.
  let fatalErrorCode: string | null = null
  // The runtime's own statement of that error: what the class is read from, never
  // the run's summary, which can be the agent's prose about anything (a route
  // named /login, a 401 handler) and would misfile a transient failure.
  let fatalErrorText: string | null = null
  // Why this pass ran out of room, when a context overflow did it. It rides a non-fatal
  // error, since the run is rotated rather than failed, and it is no part of the reply.
  let overflowText: string | null = null
  // The drain's idle guard ended the run: its class is Timeout whatever it says.
  let silentKill = false

  // Budget kill-switch: on every cost event, atomically record spend against the
  // agent + mission(root) + team budgets. The moment a CAP-mode scope (or the
  // per-node ceiling) crosses 100%, abort the live run. Budgets are null/uncapped by
  // default, so this enforces nothing until a user sets a limit. The shipped default
  // posture is TRACK-AND-WARN: a warn-mode budget records spend + emits a warning at
  // its 80% / 100% crossings (below) but never auto-pauses.
  const missionId = missionRootId(db, taskId)
  let nodeSpentCents = 0
  let stopForBudget: BudgetStopScope | null = null
  // A cap a cost report just crossed. The run stops at its next sign of more work;
  // if what comes next is its terminal, that report was its last (see
  // BUDGET_STOP_GRACE_MS) and the finished result is kept.
  let pendingBudgetStop: BudgetStopScope | null = null
  let budgetGrace: ReturnType<typeof setTimeout> | null = null
  const clearBudgetGrace = (): void => {
    if (budgetGrace) clearTimeout(budgetGrace)
    budgetGrace = null
  }
  // A cap a FINISHED run crossed with its final cost report: the result stands,
  // and the paused budget refuses the next run at pre-flight.
  let capReachedAtEnd: BudgetStopScope | null = null

  // Emit one governance warning the moment a budget crosses a threshold (fires once
  // per crossing — `crossed` is non-'none' only on the tipping delta). Applies to
  // BOTH cap budgets (an 80% heads-up before the 100% auto-pause) and warn budgets
  // (the track-and-warn signal; warn budgets never reach 'paused'). Reuses the
  // governance audit log (the 'budget' event type the GovernancePanel renders).
  const emitBudgetWarning = (
    scope: 'agent' | 'mission' | 'team',
    r: ReturnType<typeof recordSpend>,
  ): void => {
    if (!r || r.crossed === 'none') return
    // For a CAP budget, the 100% (hard) crossing is recorded by the auto-pause path
    // below — don't double-audit it. The 80% (soft) heads-up fires for both modes;
    // a standalone hard warning fires only for WARN budgets (which never pause).
    if (r.crossed === 'hard' && r.mode === 'cap') return
    appendAudit(db, {
      eventType: 'budget',
      agentId: assigneeAgentId,
      taskId,
      teamId: task.teamId,
      summary: {
        reason: 'warn',
        level: r.crossed, // 'soft' (80%) | 'hard' (100%)
        mode: r.mode,
        scope,
        pct: r.crossed === 'hard' ? 100 : DEFAULTS.budgetWarnSoftPct,
        spentUsdCents: r.spentUsdCents,
        limitUsdCents: r.limitUsdCents,
      },
    })
  }

  /** Charge `usd` to the agent, mission and team budgets (and the per-node
   *  ceiling); returns the cap it tipped into pause, if any. */
  const chargeBudgets = (usd: number): BudgetStopScope | null => {
    // The per-node cap accumulates integer cents (rounded); the budget ledger
    // takes FRACTIONAL cents so sub-cent events are carried, not lost.
    nodeSpentCents += usdToCents(usd)
    const ledgerCents = usdToFractionalCents(usd)
    // The run's own spend replaces its held estimate as it lands.
    const spend = { holdId: hold.id }
    const a = recordSpend(db, 'agent', assigneeAgentId, ledgerCents, spend)
    const m = missionId ? recordSpend(db, 'mission', missionId, ledgerCents, spend) : null
    const t = task.teamId ? recordSpend(db, 'team', task.teamId, ledgerCents, spend) : null
    // Track-and-warn: warn on any crossing first (cap + warn budgets alike). A
    // warn budget never reads 'paused', so the kill-switch below skips it.
    emitBudgetWarning('agent', a)
    if (missionId) emitBudgetWarning('mission', m)
    if (task.teamId) emitBudgetWarning('team', t)
    // Only a CAP budget auto-pauses. A warn budget is clamped to never read
    // 'paused' at the DB layer; the explicit `mode === 'cap'` here is belt-and-
    // suspenders so a warn budget can never pause even if that clamp regressed.
    if (a?.status === 'paused' && a.mode === 'cap') return 'agent'
    if (m?.status === 'paused' && m.mode === 'cap') return 'mission'
    if (t?.status === 'paused' && t.mode === 'cap') return 'team'
    if (
      input.maxNodeCents != null &&
      !checkCostCap({ nodeCents: nodeSpentCents, max: input.maxNodeCents }).ok
    )
      return 'node'
    return null
  }

  // Tool-loop circuit breakers: a deterministic backstop that halts a run making
  // no progress / repeating a failing tool / burning tokens, BEFORE the dollar
  // ceiling. Run-local state (one per task dispatch — "reset per task message");
  // fed typed RuntimeEvent signals, never rendered prose. The budget check wins
  // ties (the breaker feed is gated on `!stopForBudget`), so at most one teardown
  // runs per run — no double-abort.
  const breaker = createBreakerState(input.breakerConfig)
  const callSig = new Map<string, string>() // toolCallId → signature (failure correlation)
  let stopForBreaker: BreakerTrip | null = null

  // Drain idle guard: a wedged iterator (hung provider call, dead subprocess with
  // an open pipe) must not hang this drain forever — it holds the claim and the
  // agent's home mutex. Silence past the ceiling aborts the run; the wrapper's
  // grace window lets the abort surface a terminal through the normal paths.
  const silentMs =
    Number(process.env['CLAWBOO_RUN_SILENT_TIMEOUT_MS']) || DEFAULT_RUN_SILENT_TIMEOUT_MS
  let silentTimeout = false

  // Session-rotation loop (BETWEEN runs — the runtime owns its
  // inner turn loop, so clawboo's unit is the run boundary). Drive the run to its
  // terminal `done`; if it ran out of room (an explicit `max_turns`, or a non-
  // success done that crossed the context-window watermark) and the chain cap
  // isn't reached, rotate to a fresh successor session carrying a handoff note and
  // re-drive. Budget + breaker state (declared above) are CUMULATIVE across
  // rotations; only the per-run accumulators reset each pass. A runtime that
  // reports no context window and never emits `max_turns` never rotates (unchanged).
  const contextWindow = caps.contextWindowTokens ?? 0
  const maxRotations = input.maxRotations ?? DEFAULT_ROTATION.maxRotations
  let rotations = 0
  let keepDriving = true
  while (keepDriving) {
    keepDriving = false
    // Per-run accumulators reset each pass (the watermark + report-up describe the
    // CURRENT run); cumulative spend/breaker state above the loop is untouched.
    lastText = ''
    summary = ''
    summaryIsAgentText = false
    inputTokens = 0
    outputTokens = 0
    doneReason = 'error'
    fatalErrorCode = null
    fatalErrorText = null
    overflowText = null
    // Whether the runtime reported ANY spend for this pass. Codex and Hermes only
    // emit a cost event `if (ev.usage)`, so a CLI output-format drift silently
    // yields zero recorded spend — the budget ledger would then under-count real
    // money with no signal at all. Surfaced after the loop.
    let sawSpend = false
    // Whether this pass had a cost event, so its `done` cost is not counted again.
    let passSawCost = false
    // Did the adapter surface a real `done` terminal (possibly inside the idle
    // guard's grace window)? Gates the synthetic "runtime silent" diagnosis.
    let sawTerminal = false
    // The last fatal error the runtime reported. A runtime can end its stream on
    // a fatal error without a `done`, and then this is the only statement of why
    // the run failed.
    let lastFatalError: string | null = null

    for await (const ev of withIdleTimeout(adapter.events(run), {
      idleMs: silentMs,
      onIdle: async () => {
        silentTimeout = true
        try {
          await adapter.abort(run)
        } catch {
          /* the guard's grace window ends the stream regardless */
        }
      },
    })) {
      // A cap was crossed by the last cost report. More work means more spend, so
      // the run stops here; its terminal instead means that report was its last.
      if (pendingBudgetStop && isMoreWork(ev)) {
        stopForBudget = pendingBudgetStop
        pendingBudgetStop = null
        clearBudgetGrace()
        await adapter.abort(run)
        break
      }
      if (ev.kind === 'text-delta') {
        if (ev.channel !== 'reasoning') lastText += ev.text
      } else if (ev.kind === 'cost') {
        // A runtime that reports usage but no USD (Codex / Hermes / unpinned-native)
        // emits costUsd:null + estimated. Estimate spend from the EXACT token usage ×
        // the model rate so the budget cap still engages; a real costUsd is used as-is
        // (Claude Code / pinned-native, no regression). No usage at all ⇒ 0. A model
        // a local Ollama served costs nothing, and that $0 is exact.
        const local = ev.local === true || (ev.costUsd == null && isLocalModel(ev.model))
        const usd = local
          ? 0
          : ev.costUsd != null
            ? ev.costUsd
            : ev.usage
              ? estimateRunCostUsdFromUsage({
                  model: ev.model,
                  inputTokens: ev.usage.inputTokens,
                  outputTokens: ev.usage.outputTokens,
                })
              : 0
        const costEstimated = ev.costUsd == null && !local
        if (!local) runPaid = true
        if (ev.model) runModel = ev.model
        sawSpend = true
        // Summed, not replaced: native reports a per-turn delta, and a rotated run
        // pays for every pass.
        costUsd = (costUsd ?? 0) + usd
        passSawCost = true
        if (costEstimated) runCostEstimated = true
        if (ev.usage) {
          inputTokens = ev.usage.inputTokens
          outputTokens = ev.usage.outputTokens
          runInputTokens += ev.usage.inputTokens
          runOutputTokens += ev.usage.outputTokens
          runSawUsage = true
        }
        emitEvent(db, {
          kind: 'cost',
          traceId: span.traceId,
          parentSpanId: span.spanId,
          taskId,
          teamId: task.teamId,
          agentId: assigneeAgentId,
          runtime: runtimeId,
          data: {
            costUsd: usd,
            inputTokens,
            outputTokens,
            model: ev.model,
            estimated: costEstimated,
            ...(local ? { local: true } : {}),
          },
        })
        // The kill-switch: a cap this crosses stops the run at its next sign of
        // more work (see the top of this loop), or lets a run that has finished
        // keep its result when this was its final report.
        const crossed = chargeBudgets(usd)
        if (crossed && !pendingBudgetStop) {
          pendingBudgetStop = crossed
          budgetGrace = setTimeout(() => {
            void adapter.abort(run).catch(() => undefined)
          }, input.budgetStopGraceMs ?? BUDGET_STOP_GRACE_MS)
          budgetGrace.unref?.()
        }
        if (breaker && !stopForBudget && !pendingBudgetStop) {
          const t = stepBreaker(breaker, {
            kind: 'cost',
            ts: ev.ts,
            tokens: ev.usage.inputTokens + ev.usage.outputTokens,
          })
          if (t) {
            stopForBreaker = t
            await adapter.abort(run)
            break
          }
        }
      } else if (ev.kind === 'tool-call') {
        // Emit only the settled call (not each streaming-input delta).
        if (!ev.partial) {
          // CLAIM IT before logging, so the session-activity watcher does not log
          // it again. That watcher reads committed transcript rows, which include
          // the rows of runs clawboo started, so both writers see this call. The
          // runner gets there first because it is on the live stream.
          markToolCallLogged(ev.toolCallId)
          emitEvent(db, {
            kind: 'tool_call',
            traceId: span.traceId,
            parentSpanId: span.spanId,
            taskId,
            teamId: task.teamId,
            agentId: assigneeAgentId,
            runtime: runtimeId,
            data: { toolCallId: ev.toolCallId, name: ev.name, input: ev.input },
          })
          if (breaker && !stopForBudget) {
            const sig = toolSignature(ev.name, ev.input)
            callSig.set(ev.toolCallId, sig)
            const t = stepBreaker(breaker, { kind: 'tool-call', ts: ev.ts, signature: sig })
            if (t) {
              stopForBreaker = t
              await adapter.abort(run)
              break
            }
          }
        }
      } else if (ev.kind === 'tool-result') {
        // Claimed under a distinct key from the call: a tool's call and its
        // result are two rows, and one ledger entry cannot stand for both.
        markToolCallLogged(`${ev.toolCallId}:result`)
        emitEvent(db, {
          kind: 'tool_result',
          traceId: span.traceId,
          parentSpanId: span.spanId,
          taskId,
          teamId: task.teamId,
          agentId: assigneeAgentId,
          runtime: runtimeId,
          data: {
            toolCallId: ev.toolCallId,
            name: ev.name,
            isError: ev.isError,
            output: ev.output,
          },
        })
        recordToolSpan(ev.name, !ev.isError) // OTel child span (best-effort)
        if (breaker && !stopForBudget) {
          const sig = callSig.get(ev.toolCallId) ?? ev.name
          const t = stepBreaker(breaker, {
            kind: 'tool-result',
            ts: ev.ts,
            signature: sig,
            ok: !ev.isError,
          })
          if (t) {
            stopForBreaker = t
            await adapter.abort(run)
            break
          }
        }
      } else if (ev.kind === 'error') {
        if (ev.fatal && ev.message) lastFatalError = ev.message
        if (ev.fatal && ev.code) fatalErrorCode = ev.code
        if (ev.fatal && ev.message) fatalErrorText = ev.message
        if (ev.code === 'context_overflow' && ev.message) overflowText = ev.message
        // A recognized policy denial (a broker Deny surfaced by the runtime) is
        // EXPECTED governance, not a harness bug — classify it as such and skip
        // the alert. Everything else goes through the taxonomy; an unknown class
        // is a HARNESS BUG.
        const denial = isPolicyDenialCode(ev.code)
        const cls = denial ? null : classifyError(ev.code, ev.message)
        emitEvent(db, {
          kind: 'error',
          traceId: span.traceId,
          parentSpanId: span.spanId,
          taskId,
          teamId: task.teamId,
          agentId: assigneeAgentId,
          runtime: runtimeId,
          data: {
            code: ev.code,
            message: ev.message,
            errorClass: cls ?? 'PolicyDenied',
            harnessBug: cls ? isHarnessBug(cls) : false,
            fatal: ev.fatal,
          },
        })
        if (cls && isHarnessBug(cls)) {
          alertHarnessBug({
            component: 'runtime',
            correlationId: exec.id,
            errorClass: cls,
            message: ev.message,
            taskId,
            agentId: assigneeAgentId,
            runtime: runtimeId,
          })
        }
        // Repeat policy-denial — keyed on the TYPED error code only (never the
        // message prose). Reachable when a runtime surfaces a broker denial as a
        // non-fatal `policy_denied` error event (the native harness does).
        if (breaker && !stopForBudget && !pendingBudgetStop && denial) {
          const t = stepBreaker(breaker, {
            kind: 'policy-denied',
            ts: ev.ts,
            signature: ev.code ?? 'denied',
          })
          if (t) {
            stopForBreaker = t
            await adapter.abort(run)
            break
          }
        }
      } else if (ev.kind === 'done') {
        sawTerminal = true
        doneReason = ev.reason
        summary = ev.summary || lastText
        summaryIsAgentText = !ev.summary && !!lastText
        // A cap the final cost report crossed. An abort here is the grace window's
        // (or the runtime giving up), so it is the stop; any other terminal means
        // the run finished, and its result is kept.
        if (pendingBudgetStop) {
          clearBudgetGrace()
          if (ev.reason === 'aborted') stopForBudget = pendingBudgetStop
          else capReachedAtEnd = pendingBudgetStop
          pendingBudgetStop = null
        }
        // A done's cost repeats (Claude Code) or totals (native) the pass's cost
        // events, so it counts only for a pass that had none, and is charged then.
        if (ev.costUsd != null && !passSawCost) {
          sawSpend = true
          costUsd = (costUsd ?? 0) + ev.costUsd
          runPaid = true
          const crossed = chargeBudgets(ev.costUsd)
          if (crossed && ev.reason !== 'aborted' && !stopForBudget) capReachedAtEnd ??= crossed
        }
        if (ev.usage) {
          inputTokens = ev.usage.inputTokens
          outputTokens = ev.usage.outputTokens
        }
        break
      }
    }
    // The stream ended with a cap stop still pending and no terminal: it stopped.
    if (pendingBudgetStop) {
      stopForBudget = pendingBudgetStop
      pendingBudgetStop = null
    }
    clearBudgetGrace()

    // A pass that reported no spend still cost something, so it is priced the way
    // team chat prices such a run: from the text it was sent and produced, at the
    // agent's configured model (a local Ollama model is free). Codex and Hermes
    // emit a cost event only `if (ev.usage)`, so a change in a CLI's output format
    // lands here too, and the warning below keeps that visible. An aborted pass is
    // charged but not warned about: it may legitimately not have reported.
    if (!sawSpend) {
      const outputChars = (summary || lastText).length
      // A Native run started with no model runs on the agent's configured one, so
      // a Native agent on Ollama that failed before reporting stays free.
      const nativeConfig =
        input.model == null && runtimeId === 'clawboo-native'
          ? loadAgentConfig(db, assigneeAgentId)
          : null
      const pricedModel = input.model ?? nativeConfig?.primaryModel ?? null
      const local = isLocalModel(pricedModel, nativeConfig?.primaryProvider)
      const usd = local
        ? 0
        : estimateRunCostUsd({
            model: pricedModel,
            inputChars: passPromptChars,
            outputChars,
          })
      costUsd = (costUsd ?? 0) + usd
      runGuessedInputTokens += estimateTokensFromChars(passPromptChars)
      runGuessedOutputTokens += estimateTokensFromChars(outputChars)
      if (!local) {
        runCharEstimated = true
        runPaid = true
      }
      const crossed = usd > 0 ? chargeBudgets(usd) : null
      // A pass that ended on its own crossed the cap with its last spend: keep it.
      if (
        crossed &&
        !stopForBudget &&
        !stopForBreaker &&
        !stopForCancel &&
        doneReason !== 'aborted'
      )
        capReachedAtEnd ??= crossed
    }
    if (!sawSpend && doneReason !== 'aborted') {
      logStructured({
        level: 'warn',
        component: 'executorRunner',
        action: 'spend_unreported',
        correlationId: span.traceId,
        traceId: span.traceId,
        spanId: span.spanId,
        taskId,
        agentId: assigneeAgentId,
        runtime: runtimeId,
        error:
          'Run finished without reporting any usage or cost, so its spend was estimated from text. ' +
          'Budgets and caps are approximate for this run; suspect a runtime output-format change.',
        output: { doneReason },
      })
    }

    // External cancel forces the aborted terminal regardless of how the runtime
    // mapped the kill — so a disconnected-client run releases cleanly to `todo`.
    if (stopForCancel) doneReason = 'aborted'

    // A silent-timeout abort is a FAILURE with a stated cause, never a clean
    // abort (that would release the task with no trace of why) — and never a
    // rotation candidate (the runtime is wedged, not out of room). But the grace
    // window exists precisely so the adapter can surface its OWN terminal after
    // the abort: when one arrived, it carries the true cause, and overwriting
    // it with "runtime silent" erases the real reason from the ledger and the
    // board comment.
    if (!stopForCancel && silentTimeout && !sawTerminal) {
      doneReason = 'error'
      silentKill = true
      summary = `runtime silent: no events for ${Math.round(silentMs / 60_000)} minutes — the run was aborted by the drain idle guard`
      break
    }

    // The stream ended on a fatal error with no terminal to explain it: report
    // the runtime's own error rather than an empty summary.
    if (!sawTerminal && !summary && lastFatalError) summary = lastFatalError

    // A budget / breaker / cancel trip ends the task here: never rotate over a stop,
    // nor past a cap the last pass crossed.
    if (stopForBudget || stopForBreaker || stopForCancel || capReachedAtEnd) break

    // Did the run exhaust its room before finishing? `max_turns` is the unambiguous
    // signal; otherwise a non-success done that crossed the token watermark. A clean
    // success needs no rotation. Bounded by `maxRotations`.
    //
    // THE NUMERATOR IS INPUT ALONE, because the prompt IS the occupancy. Output
    // tokens are not resident in the context: whatever the model said last turn
    // is already inside this turn's input, so adding them counts it twice, and
    // the double-count grows with every turn. The native runtime makes that
    // concrete by emitting a point-in-time `lastInputTokens` beside a
    // `totalOutputTokens` accumulated across the whole run
    // (runtimes/native/conversation.ts:249-250, :385), so on a long run this
    // ratio drifts upward without the context growing at all.
    //
    // It has been harmless only because native declares a generous 200,000
    // window, which keeps the inflated ratio under the threshold. Give the
    // watermark a real, smaller window and the same expression rotates a healthy
    // session repeatedly. Spend accounting is a different question and keeps
    // using both numbers.
    const watermark =
      doneReason !== 'success' &&
      shouldRotate({
        tokensUsed: inputTokens,
        contextWindow,
        thresholdPct: DEFAULT_ROTATION.thresholdPct,
      })
    const rotateReason: 'max_turns' | 'context_watermark' | null =
      doneReason === 'max_turns' ? 'max_turns' : watermark ? 'context_watermark' : null

    // A task its agent blocked waits on a person: no fresh session starts on it.
    if (
      rotateReason &&
      rotations < maxRotations &&
      !blockedByOwnAgent(db, taskId, exec, claimState.stop)
    ) {
      // A cap another run paused while this pass went would let the fresh session
      // spend past it before its first cost report stopped it, so the run stops
      // here instead, as at a pause it saw itself. Only a pause: this run was let
      // start, and room other runs hold is not a reason to cut it short.
      const pausedNow = pausedScopeBeforeRotation(db, {
        agentId: assigneeAgentId,
        missionId,
        teamId: task.teamId,
      })
      if (pausedNow) {
        stopForBudget = pausedNow
        break
      }
      rotations += 1
      // Rotation successors start FRESH: continuity rides the handoff note,
      // never the exhausted native session (resuming it would re-exhaust
      // instantly). Safe to mutate the shared ctx here — rotation only fires
      // after the predecessor's terminal done, so every driver that could read
      // ctx.resume already has. The codec serialize below captures the
      // predecessor id for lineage only.
      ctx.resume = null
      const predecessorSessionKey = run.sessionKey
      const lastSummary = (compact(summary || lastText) || '').slice(0, 400)
      const tokensUsed = inputTokens + outputTokens
      const successorSessionKey = `${baseSessionKey}:r${rotations}`
      run = await rotateSession({
        adapter,
        current: run,
        handoff: {
          taskId,
          predecessorSessionKey,
          predecessorSessionId: run.runId,
          reason: rotateReason,
          lastSummary,
          tokensUsed,
          rotationIndex: rotations,
        },
        restart: (note) => startRun(successorSessionKey, assemblePrompt(note)),
        recordRotation: ({ handoff, successor }) => {
          recordRotation(db, {
            predecessorSessionKey: handoff.predecessorSessionKey,
            successorSessionKey: successor.sessionKey,
            agentId: assigneeAgentId,
            teamId: task.teamId,
            runtime: runtimeId,
          })
          emitEvent(db, {
            kind: 'session_rotated',
            traceId: span.traceId,
            parentSpanId: span.spanId,
            taskId,
            teamId: task.teamId,
            agentId: assigneeAgentId,
            runtime: runtimeId,
            data: {
              from: handoff.predecessorSessionKey,
              to: successor.sessionKey,
              reason: handoff.reason,
              tokensUsed: handoff.tokensUsed,
              rotationIndex: handoff.rotationIndex,
            },
          })
        },
      })
      // A steer from now on goes to the successor.
      pointSteerAt(claimState, taskId, adapter, run)
      keepDriving = true
    }
    // else: a clean done, or rotation chain exhausted → fall through to terminal
    // handling. (A still-incomplete run that hit the cap is treated like its
    // doneReason — `max_turns` falls into the non-success terminal → released.)
  }

  // Where the run's cost came from, recorded beside it on every close below. The
  // least trustworthy part decides; a run with no paid part ran on a local model.
  const costSource: RunCostSource | null =
    costUsd == null
      ? null
      : runCharEstimated
        ? 'char-estimate'
        : runCostEstimated
          ? 'token-estimate'
          : runPaid
            ? 'reported'
            : 'local'
  // The tokens recorded beside it: the run's summed totals, or, when no cost
  // event carried usage, whatever the last terminal reported.
  const ledgerInputTokens = runSawUsage ? runInputTokens : inputTokens
  const ledgerOutputTokens = runSawUsage ? runOutputTokens : outputTokens
  // Tokens Used lists every runtime's runs, so this one goes there too, with the
  // tokens guessed from text for any pass that reported none.
  if (costUsd != null) {
    recordRunTokens(db, {
      agentId: assigneeAgentId,
      runtime: runtimeId,
      model: runModel ?? input.model ?? null,
      inputTokens: (runSawUsage ? runInputTokens : 0) + runGuessedInputTokens,
      outputTokens: (runSawUsage ? runOutputTokens : 0) + runGuessedOutputTokens,
      costUsd,
      runId: exec.id,
      sessionKey: baseSessionKey,
    })
  }

  // Auto-pause: a budget (or per-node cap) tripped mid-run. Record the forensic
  // event, complete the execution as budget_paused, and release the task to `todo`
  // (retryable once a human raises the cap / resumes the budget).
  if (stopForBudget) {
    appendAudit(db, {
      eventType: 'budget',
      agentId: assigneeAgentId,
      taskId,
      teamId: task.teamId,
      summary: { reason: 'auto_pause', scope: stopForBudget, costUsd, nodeSpentCents },
    })
    addComment(
      db,
      taskId,
      `Auto-paused: ${stopForBudget} budget reached. Raise the cap (or resume) to continue.`,
      'system',
    )
    // BIND the result. `completeExecutionProcess` refuses (returns null) when
    // the row is already terminal — a stale sweep got there first. Emitting
    // regardless told obs 'succeeded' while the ledger said 'timed_out'.
    const ledgerClosed = completeExecutionProcess(db, exec.id, {
      status: 'budget_paused',
      error: `budget_paused:${stopForBudget}`,
      errorClass: BUDGET_REFUSED_CLASS,
      costUsd,
      costSource,
      inputTokens: ledgerInputTokens,
      outputTokens: ledgerOutputTokens,
    })
    if (ledgerClosed)
      emitEvent(db, {
        kind: 'execution_completed',
        traceId: span.traceId,
        spanId: span.spanId,
        taskId,
        teamId: task.teamId,
        agentId: assigneeAgentId,
        runtime: runtimeId,
        data: {
          execId: exec.id,
          status: 'budget_paused',
          error: `budget_paused:${stopForBudget}`,
          costUsd,
          inputTokens: ledgerInputTokens,
          outputTokens: ledgerOutputTokens,
        },
      })
    releaseTask(db, taskId)
    return {
      ok: true,
      runtimeId,
      execId: exec.id,
      doneReason: 'aborted',
      status: 'todo',
      summary: 'auto-paused (budget)',
      costUsd,
      usedWorktree: cwd != null,
      degradations: degrNotes,
    }
  }

  // Circuit breaker tripped mid-run (and budget did NOT — they're mutually
  // exclusive: the loop breaks on the first trip, and the breaker feed is gated on
  // `!stopForBudget`). Mirror the budget teardown exactly: forensic audit + a typed
  // `[stopped]` comment for the leader to re-plan + complete the execution as
  // breaker_tripped + release the task to `todo`. The worktree is left intact, so the
  // handoff stays writable and a retry resumes from clean state.
  if (stopForBreaker) {
    const reason = stopForBreaker.reason
    appendAudit(db, {
      eventType: 'circuit_break',
      agentId: assigneeAgentId,
      taskId,
      teamId: task.teamId,
      summary: {
        reason,
        detail: stopForBreaker.detail,
        counters: stopForBreaker.counters,
        costUsd,
        nodeSpentCents,
      },
    })
    addComment(
      db,
      taskId,
      `[stopped: ${reason}] ${stopForBreaker.detail} Released to todo for re-planning.`,
      'system',
    )
    // BIND the result. `completeExecutionProcess` refuses (returns null) when
    // the row is already terminal — a stale sweep got there first. Emitting
    // regardless told obs 'succeeded' while the ledger said 'timed_out'.
    const ledgerClosed = completeExecutionProcess(db, exec.id, {
      status: 'breaker_tripped',
      error: `circuit_broken:${reason}`,
      costUsd,
      costSource,
      inputTokens: ledgerInputTokens,
      outputTokens: ledgerOutputTokens,
    })
    if (ledgerClosed)
      emitEvent(db, {
        kind: 'execution_completed',
        traceId: span.traceId,
        spanId: span.spanId,
        taskId,
        teamId: task.teamId,
        agentId: assigneeAgentId,
        runtime: runtimeId,
        data: {
          execId: exec.id,
          status: 'breaker_tripped',
          error: `circuit_broken:${reason}`,
          costUsd,
          inputTokens: ledgerInputTokens,
          outputTokens: ledgerOutputTokens,
        },
      })
    releaseTask(db, taskId)
    return {
      ok: true,
      runtimeId,
      execId: exec.id,
      doneReason: 'aborted',
      status: 'todo',
      summary: `stopped: ${reason}`,
      costUsd,
      usedWorktree: cwd != null,
      degradations: degrNotes,
    }
  }

  // A cap the run's final cost report crossed. The run had already finished, so
  // its result stands and is recorded below like any other; the cap's enforcement
  // is the pre-flight gate refusing the next run.
  if (capReachedAtEnd) {
    appendAudit(db, {
      eventType: 'budget',
      agentId: assigneeAgentId,
      taskId,
      teamId: task.teamId,
      summary: { reason: 'cap_reached_at_end', scope: capReachedAtEnd, costUsd, nodeSpentCents },
    })
    addComment(
      db,
      taskId,
      capReachedAtEnd === 'node'
        ? "This run's cost ceiling was reached by its final cost report. The run had already ended, so what it produced is kept."
        : `Budget cap reached (${capReachedAtEnd}) by this run's final cost report. The run had already ended, so what it produced is kept; the next run is refused until you raise the cap or resume.`,
      'system',
    )
  }

  // Scrub the model/CLI summary BEFORE it lands in a durable board comment, the
  // execution row, the handoff artifact, or the HTTP response. A failed CLI that
  // dumps its env to stderr (or an SDK that echoes a key in an exception) would
  // otherwise persist the credential verbatim. compact() does not scrub.
  const safeSummary = scrubResultSummary(summary)
  // What a failed run's records say: why it ran out of room, when it knows, then its output.
  const failureDetail = scrubResultSummary([overflowText, summary].filter(Boolean).join(' '))
  const reply = compact(safeSummary)
  const reported = reply || '(no summary)'
  const success = doneReason === 'success'
  let status: string
  let needsVerifyFix = false
  // The class a failed run was filed under, reported to the caller.
  let failedClass: RuntimeErrorClass | null = null

  if (success) {
    addComment(db, taskId, reported, 'agent', assigneeAgentId, { executionId: exec.id })
    const closeRun = (): void => {
      // BIND the result. `completeExecutionProcess` refuses (returns null) when
      // the row is already terminal: a stale sweep got there first. Emitting
      // regardless told obs 'succeeded' while the ledger said 'timed_out'.
      const ledgerClosed = completeExecutionProcess(db, exec.id, {
        status: 'succeeded',
        summary: reported,
        costUsd,
        costSource,
        inputTokens: ledgerInputTokens,
        outputTokens: ledgerOutputTokens,
      })
      if (ledgerClosed)
        emitEvent(db, {
          kind: 'execution_completed',
          traceId: span.traceId,
          spanId: span.spanId,
          taskId,
          teamId: task.teamId,
          agentId: assigneeAgentId,
          runtime: runtimeId,
          data: {
            execId: exec.id,
            status: 'succeeded',
            costUsd,
            inputTokens: ledgerInputTokens,
            outputTokens: ledgerOutputTokens,
          },
        })
    }
    // The agent blocked its own task during this run: it cannot go on without a
    // person. The team engine's ending for the same thing: the run itself ended
    // normally, so its execution succeeded, the card stays blocked, the reply is
    // kept, and the delegator hears that the task waits on a person. The steps
    // waiting on it stay queued, so a person's Retry carries the plan on.
    const selfBlocked = blockedByOwnAgent(db, taskId, exec, claimState.stop)
    // Work about to be checked keeps its run open until the verdict. A crash during
    // the check then leaves a `running` row, which the boot reap and the stale sweep
    // hand to a person; closed first, the card sat on "Verifying" with nothing able
    // to find it (the order the team chat's work check uses too).
    const checksWork = cwd != null && !input.keepForResume && !selfBlocked
    if (!checksWork) closeRun()
    // What the run cost is on its row before the check: a crash during the check
    // closes the row with no cost of its own.
    else if (costUsd != null && costSource)
      recordExecutionUsage(db, exec.id, {
        costUsd,
        costSource,
        inputTokens: ledgerInputTokens,
        outputTokens: ledgerOutputTokens,
      })
    if (selfBlocked) {
      emitEvent(db, {
        kind: 'status_changed',
        taskId,
        teamId: task.teamId,
        agentId: assigneeAgentId,
        data: { to: 'blocked', reason: 'agent_blocked' },
      })
      notifyBlockedByAgent(db, taskId, task.teamId ?? null, assigneeAgentId, reply)
    }
    if (cwd) {
      // Persist the run's native session id (best-effort) so the next SAME-
      // runtime dispatch can resume it natively. The `!== sessionKey` filter
      // drops the adapters' late-bind fallback (events() stamps the sessionKey
      // into runId when no native frame ever carried an id) — persisting that
      // would poison a `--resume`.
      let nativeSessionId: string | null = null
      if (adapter.sessionCodec) {
        try {
          const blob = JSON.parse(await adapter.sessionCodec.serialize(run)) as {
            sessionId?: string | null
          }
          nativeSessionId =
            blob.sessionId && blob.sessionId !== run.sessionKey ? blob.sessionId : null
        } catch {
          // lineage/resume is best-effort — never fail a completed run over it
        }
      }
      const handoff: AgentHandoffInput = {
        handoffFrom: assigneeAgentId,
        runtime: runtimeId,
        completedSubtasks: input.keepForResume || selfBlocked ? [] : [reported],
        // An interrupted attempt is recorded as UNKNOWN rather than dropped.
        // Silence reads as "it did not happen", which is how a cross-runtime
        // pickup ends up redoing a side effect the dead attempt already
        // performed. Carry the prior handoff's own list too: this run
        // reconstructed it from the worktree, and rewriting `[]` over it loses
        // everything an earlier runtime flagged.
        // A watchdog stop counts too: what that run was doing is as unknown.
        brokenOrUnverified: [
          ...(priorAttempts.lastKind === 'crash' || priorAttempts.lastKind === 'timeout'
            ? [
                `A previous attempt was interrupted (${(priorAttempts.lastKind === 'crash' ? priorAttempts.lastCrashReason : priorAttempts.lastReason) ?? 'no reason recorded'}) and the outcome of whatever it was doing is UNKNOWN — verify before redoing anything with a side effect.`,
              ]
            : []),
          ...(resume?.broken ?? []),
        ],
        // A blocked task is not finished: a Retry carries on from here, told why.
        nextBestStep: selfBlocked ? reply : input.keepForResume ? reported : '',
        ...(selfBlocked ? { whyBlocked: reply || null } : {}),
        commands: { init: './init.sh', verify: '', start: '' },
        evidence: {},
        warnings: [],
        ...(nativeSessionId ? { nativeSessionId } : {}),
      }
      await writeTaskHandoff(taskId, handoff)
      if (selfBlocked) {
        status = 'blocked' // the worktree stays as it is, unchecked, for the Retry
      } else if (input.keepForResume) {
        releaseTask(db, taskId) // pause: another runtime resumes from the handoff
        status = 'todo'
      } else {
        // The complete action runs the verification gate; reuse this
        // run's adapter factory as the independent read-only critic (a fresh review
        // run on a detached, push-less checkout — builder ≠ judge at the run level).
        // builder ≠ judge: the critic reuses this run's adapter factory on a
        // detached, push-less checkout with a fresh session + no builder homeDir
        // (context-level independence). An operator can ALSO make the judge a
        // different MODEL via CLAWBOO_REVIEWER_MODEL (env config, not a flag);
        // the verdict records the reviewer model so a same-model review's bias
        // caveat stays visible.
        const reviewerModel = process.env['CLAWBOO_REVIEWER_MODEL'] || input.model
        const r = await actOnTaskWorkspace(taskId, 'complete', {
          runId: exec.id,
          ...(input.checkDeadlineMs ? { checkDeadlineMs: input.checkDeadlineMs } : {}),
          makeReviewerAdapter: input.makeAdapter,
          reviewerModel,
          reviewPaused: () =>
            startRefusedBy(db, { agentId: assigneeAgentId, teamId: task.teamId, taskId }) !== null,
          // The review spends like any run, so the same budgets answer first. It runs in
          // this run's own slot: taking a second one would deadlock a cap of one.
          reviewGate: () => {
            const gate = reserveRunBudget(
              db,
              { agentId: assigneeAgentId, missionId, teamId: task.teamId },
              { kind: 'review', ref: taskId },
            )
            return gate.blocked
              ? { refused: reviewerBudgetRefusal(gate.scope, gate.reason) }
              : { release: () => gate.hold.release() }
          },
          mcpBaseUrl: input.mcpBaseUrl,
          // The review is paid work done for this task, so it is charged to the
          // same agent, mission and team budgets and shows in Tokens Used. A
          // review that reported nothing is priced like an unreported pass. Its
          // run has ended, so a cap it crosses refuses the next run at pre-flight.
          onReviewerSpend: (spend) => {
            let usd = spend.usd
            let inputTokens = spend.inputTokens
            let outputTokens = spend.outputTokens
            if (usd == null) {
              const nativeConfig =
                !reviewerModel && runtimeId === 'clawboo-native'
                  ? loadAgentConfig(db, assigneeAgentId)
                  : null
              const pricedModel = reviewerModel || nativeConfig?.primaryModel || null
              usd = isLocalModel(pricedModel, nativeConfig?.primaryProvider)
                ? 0
                : estimateRunCostUsd({
                    model: pricedModel,
                    inputChars: spend.inputChars,
                    outputChars: spend.outputChars,
                  })
              inputTokens = estimateTokensFromChars(spend.inputChars)
              outputTokens = estimateTokensFromChars(spend.outputChars)
            }
            if (usd > 0) chargeBudgets(usd)
            recordRunTokens(db, {
              agentId: assigneeAgentId,
              runtime: spend.runtime,
              model: spend.model || reviewerModel || null,
              inputTokens,
              outputTokens,
              costUsd: usd,
              runId: null,
              sessionKey: spend.sessionKey,
            })
          },
        })
        // The verdict is in and the card has moved: the run's end, from here on.
        closeRun()
        status =
          r.ok && r.action === 'complete'
            ? r.taskStatus
            : (getTask(db, taskId)?.status ?? 'unknown')
        // Something closed this run's row and left the task in progress under this
        // claim. With no run on it, neither the sweep nor Needs you would ever look.
        if (
          r.ok &&
          r.action === 'superseded' &&
          status === 'in_progress' &&
          getTask(db, taskId)?.assigneeAgentId === assigneeAgentId &&
          !listExecutions(db, taskId).some((e) => e.status === 'running')
        ) {
          releaseTask(db, taskId)
          status = 'todo'
        }
        // A verify FAIL parks the task back `in_progress` with NO run. This
        // inner run only REPORTS it (needsVerifyFix on the result) — the
        // runTaskOnRuntime wrapper re-dispatches OUTSIDE the home mutex (an
        // in-mutex recursion self-deadlocked: KeyedMutex is not reentrant) or,
        // on exhaustion, writes the durable parked alert.
        if (status === 'in_progress' && r.ok && r.action === 'complete' && !r.superseded)
          needsVerifyFix = true
      }
    } else if (selfBlocked) {
      status = 'blocked'
    } else {
      const promoted = updateStatus(db, taskId, 'done')
      if (promoted.ok) {
        status = 'done'
      } else {
        // `updateStatus` refuses for THREE different reasons and they are not the
        // same story. `illegal_transition` is the release/requeue case. But
        // `verification_required` means the gate held the promotion — the task was
        // never released, and saying so is simply false. `not_found` means the row
        // is gone. One message for all three misreports two of them, and this
        // comment is the durable record a human reads later.
        const why =
          promoted.reason === 'verification_required'
            ? 'the verification gate has not passed it'
            : promoted.reason === 'not_found'
              ? 'the task no longer exists'
              : 'the task had been released before this run finished'
        addComment(db, taskId, `[late result — ${why}] ${safeSummary || '(no output)'}`, 'system')
        status = getTask(db, taskId)?.status ?? 'todo'
      }
    }
  } else {
    const stopNote = doneReason === 'aborted' ? (claimState.stop?.note ?? null) : null
    // A task its agent had already blocked, or asked a question on, waits on someone
    // whatever a pause does, and its card says what for: a pause has nothing to add.
    if (!(claimState.stop?.byPause && getTask(db, taskId)?.status === 'blocked')) {
      addComment(
        db,
        taskId,
        stopNote ?? `Run ${doneReason}: ${failureDetail || '(no output)'}`,
        'system',
      )
    }
    // A failed run is filed under its class, from the runtime's typed cause and
    // its message. An unmappable failure is an UNKNOWN class → a harness bug →
    // alert (AC5). The ledger keeps the class: an account refusal (sign-in or
    // billing) is never auto-refired, and the board offers to fix it.
    const errorClass: RuntimeErrorClass | null =
      doneReason !== 'error'
        ? null
        : silentKill
          ? 'Timeout'
          : classifyError(fatalErrorCode, fatalErrorText ?? (summaryIsAgentText ? '' : safeSummary))
    // BIND the result. `completeExecutionProcess` refuses (returns null) when
    // the row is already terminal — a stale sweep got there first. Emitting
    // regardless told obs 'succeeded' while the ledger said 'timed_out'.
    // A pause stopped it: the ledger says so, and the task fires again on resume
    // rather than reading as a person's Stop.
    const stoppedByPause = stopNote !== null && claimState.stop?.byPause === true
    const ledgerClosed = completeExecutionProcess(db, exec.id, {
      status: doneReason === 'aborted' ? 'cancelled' : 'failed',
      error: stoppedByPause ? stopNote : failureDetail || doneReason,
      ...(errorClass ? { errorClass } : {}),
      ...(stoppedByPause ? { errorClass: PAUSED_RUN_CLASS } : {}),
      // Aborted with a person's note: they moved the card. Any other abort is not theirs.
      ...(stopNote !== null && !stoppedByPause ? { byPerson: true } : {}),
      costUsd,
      costSource,
      inputTokens: ledgerInputTokens,
      outputTokens: ledgerOutputTokens,
    })
    if (ledgerClosed)
      emitEvent(db, {
        kind: 'execution_completed',
        traceId: span.traceId,
        spanId: span.spanId,
        taskId,
        teamId: task.teamId,
        agentId: assigneeAgentId,
        runtime: runtimeId,
        data: {
          execId: exec.id,
          status: doneReason === 'aborted' ? 'cancelled' : 'failed',
          error: safeSummary || doneReason,
          costUsd,
          inputTokens: ledgerInputTokens,
          outputTokens: ledgerOutputTokens,
        },
      })
    if (errorClass) {
      const cls = errorClass
      emitEvent(db, {
        kind: 'error',
        traceId: span.traceId,
        parentSpanId: span.spanId,
        taskId,
        teamId: task.teamId,
        agentId: assigneeAgentId,
        runtime: runtimeId,
        data: {
          code: fatalErrorCode,
          message: safeSummary || 'error',
          errorClass: cls,
          harnessBug: isHarnessBug(cls),
          fatal: true,
        },
      })
      if (isHarnessBug(cls)) {
        alertHarnessBug({
          component: 'runtime',
          correlationId: exec.id,
          errorClass: cls,
          message: safeSummary || 'error',
          taskId,
          agentId: assigneeAgentId,
          runtime: runtimeId,
        })
      }
    }
    // A run that ATTEMPTED a native resume and failed clears the persisted id
    // (structural — keyed on the attempt, never on an error string), so the
    // next dispatch falls back to the prose handoff instead of retrying into
    // the same possibly-stale session id forever (a pruned/unknown id is a
    // hard runtime failure). Losing native resume degrades gracefully — the
    // structured handoff is the designed cross-runtime path anyway. A pause stopping
    // it says nothing about the session, which the run after the resume can still use.
    if (cwd && ctx.resume && !stoppedByPause) {
      const cleared: AgentHandoffInput = {
        handoffFrom: assigneeAgentId,
        runtime: resume?.lastRuntime ?? runtimeId,
        completedSubtasks: resume?.done ?? [],
        brokenOrUnverified: resume?.broken ?? [],
        nextBestStep: resume?.next ?? '',
        whyBlocked: resume?.whyBlocked ?? null,
        commands: resume?.commands ?? { init: './init.sh', verify: '', start: '' },
        evidence: {},
        warnings: [
          ...(resume?.warnings ?? []),
          'a native session resume failed; the session id was cleared',
        ],
      }
      await writeTaskHandoff(taskId, cleared).catch(() => undefined)
    }
    // Back to todo, retryable. Work a pause stopped comes back with what its check found.
    releaseTask(db, taskId, { keepVerdict: stoppedByPause })
    // A person's move may already have put it somewhere else (releaseTask only
    // touches a task still in progress), so report where it really is.
    status = getTask(db, taskId)?.status ?? 'todo'
    if (errorClass) failedClass = errorClass
  }

  return {
    ok: true,
    runtimeId,
    execId: exec.id,
    doneReason,
    status,
    summary: reported,
    ...(failedClass ? { errorClass: failedClass } : {}),
    costUsd,
    usedWorktree: cwd != null,
    degradations: degrNotes,
    ...(needsVerifyFix ? { needsVerifyFix: true } : {}),
    ...(doneReason === 'aborted' && claimState.stop?.note ? { stoppedByPerson: true } : {}),
    ...(doneReason === 'aborted' && claimState.stop?.byPause ? { stoppedByPause: true } : {}),
  }
}
