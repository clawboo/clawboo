// verifyTask — composes the two-layer verification gate (builder ≠ judge) and
// records a TYPED verdict on the task. Deterministic gate FIRST (the hard signal);
// the read-only critic runs only on a green gate for a risky/large diff (no point
// reviewing broken code, and no model spend otherwise). A failing verdict carries
// a STRUCTURED {what,why,howToFix} so the leader routes a real fix back — not just
// "FAIL". The fix loop is bounded across re-completions (the attempts array IS the
// loop history); on exhaustion the task is marked `completed_with_debt` and the
// open issues are recorded (never a deadlock); a later pass that checked them
// again clears them. The independent evaluator is permanent.

import {
  addComment,
  appendAudit,
  getTask,
  handedDownFromWork,
  getTaskVerification,
  setTaskVerification,
  type ClawbooDb,
} from '@clawboo/db'
import {
  blockingFindings,
  GATE_DEBT_CRITERION,
  nextCycleDecision,
  shouldRunCritic,
  verificationStatusFor,
  type CheckHold,
  type CriticVerdict,
  type DebtNote,
  type DeterministicResult,
  type StructuredError,
  type VerificationAttempt,
  type VerificationResult,
} from '@clawboo/governance'
import type { RuntimeAdapter } from '@clawboo/executor'
import type { DiffStat, Worktree } from '@clawboo/worktrees'
import { commitWorktreeWork } from '@clawboo/worktrees'

import { isAgentUserMode } from '../agentUser/config'
import { installAgentWorktreeIo } from '../agentUser/worktreeIo'
import type { RuntimeRunContext } from '../runtimes'
import { isRiskyDelegation } from '../teamChat/riskyDelegation'
import { criticErrored, runCritic, type ReviewerGate, type ReviewerSpend } from './critic'
import { runDeterministicGate } from './deterministicGate'

export { runDeterministicGate } from './deterministicGate'
export { runCritic } from './critic'
export type { ReviewerGate, ReviewerSpend } from './critic'

const CRITIC_NOT_RUN: CriticVerdict = {
  ran: false,
  findings: [],
  reviewerRuntime: null,
  reviewerModel: null,
  reviewedSha: null,
}

export interface VerifyTaskInput {
  db: ClawbooDb
  taskId: string
  /** The task's repository. The scaffold commit's init.sh is read here. */
  repoPath: string
  /**
   * The repository `worktree` is a checkout of, when that is not `repoPath`:
   * with agents on their own OS user, the agent's mirror of it. The work is
   * committed there and the reviewer's detached checkout is made from it, both
   * as the agent user. Absent, `repoPath`.
   */
  checkoutRepoPath?: string
  worktree: Worktree
  diffStat: DiffStat
  reviewRootDir: string
  /** The team's verify command, a check the person set (else parsed from the
   *  worktree's init.sh and attributed by the scaffold-commit comparison). */
  verifyCommand?: string | null
  /** Never run a command the builder wrote (see `agentMayChooseVerifyCommand`). */
  refuseAgentCommand?: boolean
  /** When provided + the gate is green + the diff is risky/large, run the critic. */
  makeReviewerAdapter?: (ctx: RuntimeRunContext) => RuntimeAdapter
  reviewerModel?: string | null
  mcpBaseUrl?: string | null
  maxFixCycles?: number
  verifyTimeoutMs?: number
  /** Force the reviewer. Absent, a task whose title or description names a risky
   *  action (the same keyword test team chat uses for risky hand-offs) gets it. */
  riskFlag?: boolean
  /** Told what the reviewer's run cost, so the caller can charge it. */
  onReviewerSpend?: (spend: ReviewerSpend) => void
  /** True while a pause covers the task: the reviewer does not start, and the verdict
   *  records that the review did not run. */
  reviewPaused?: () => boolean
  /** What a reviewer asks before it spends (see {@link ReviewerGate}). */
  reviewGate?: ReviewerGate
  /** The commit holding the work, for a checkout that is not a task worktree
   *  (a team folder, whose history clawboo commits itself). Absent, the worktree's
   *  work is committed here first. */
  reviewSha?: string
  /** False: record the gate's run only on the task, not in VERIFICATION.md. */
  evidence?: boolean
  /** Asked before the verdict is written: false when the check no longer speaks
   *  for the task (a person moved it, or it is being run again), so nothing is
   *  recorded and the verdict is only returned. */
  shouldRecord?: () => boolean
  /** How the check shared a team folder with other runs, read when the attempt is
   *  written. Null when nothing else was going. */
  hold?: () => CheckHold | null
}

function structuredErrorFor(det: DeterministicResult, critic: CriticVerdict): StructuredError {
  if (det.refused) {
    return {
      what: `The deterministic gate did not run \`${det.command}\`, the verify command the agent wrote.`,
      why: det.refused,
      howToFix:
        "Set the team's work check to the command that proves the work; the next check runs that instead. The agent cannot fix this itself.",
    }
  }
  if (!det.passed) {
    return {
      what: `The deterministic gate failed: \`${det.command}\` ${det.timedOut ? 'timed out' : `exited ${det.exitCode ?? 'null'}`}.`,
      why: 'A task cannot reach "done" until its build/test/lint gate is green.',
      howToFix: (
        det.stderrTail ||
        det.stdoutTail ||
        'Fix the failing checks, then re-submit for verification.'
      ).slice(0, 1500),
    }
  }
  const blocking = blockingFindings(critic)
  return {
    what: `The reviewer found ${blocking.length} blocking issue(s).`,
    why: 'Blocking findings (security / crash / data-loss / wrong-algorithm / missing-AC) must be resolved before "done".',
    howToFix:
      blocking
        .map(
          (f) =>
            `[${f.severity}] ${f.title}${f.filePath ? ` (${f.filePath}${f.startLine ? `:${f.startLine}` : ''})` : ''}`,
        )
        .join('\n') || 'Address the reviewer findings.',
  }
}

/**
 * Run the gate + critic for a task currently in `in_review`, persist the typed
 * verdict, and return it. Does NOT change the task status — the caller
 * (`actOnTaskWorkspace`) maps `pass → done`, `fail` with attempts remaining →
 * `in_progress`, and both an exhausted budget and `completed_with_debt` →
 * `blocked`. Debt does NOT bypass the gate: it is produced only at exhaustion,
 * and exhaustion is a human terminal.
 */
/** Fix cycles when `CLAWBOO_MAX_FIX_CYCLES` is unset. */
const DEFAULT_FIX_CYCLES = 1

/**
 * How many verification ATTEMPTS a task gets in total, initial plus fixes.
 *
 * ONE reader of `CLAWBOO_MAX_FIX_CYCLES`, because there used to be two and they
 * disagreed: this module defaulted to the governance package's 3 while the
 * executor's re-dispatch loop defaulted to 1, so attempts topped out at 2 and the
 * inner policy's `mark_debt` exit — which only fires at exhaustion — was
 * unreachable. A failing task therefore parked `in_progress`, a status the board
 * reads as "someone is working on this" when nobody is.
 *
 * The env var counts FIX cycles, so attempts is one more than it. `0` disables the
 * fix loop (a single attempt); an unparseable value falls back to the default
 * rather than to `NaN`.
 */
export function verifyMaxAttempts(): number {
  const raw = process.env['CLAWBOO_MAX_FIX_CYCLES']
  if (raw === undefined || raw.trim() === '') return DEFAULT_FIX_CYCLES + 1
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 0) return DEFAULT_FIX_CYCLES + 1
  return Math.floor(n) + 1
}

export async function verifyTask(input: VerifyTaskInput): Promise<VerificationResult> {
  const { db, taskId } = input
  const task = getTask(db, taskId)
  const prior = getTaskVerification(db, taskId)
  const priorAttempts = prior?.attempts ?? []
  // `maxFixCycles` is an ATTEMPT budget here (it always was — it went straight to
  // `nextCycleDecision` as `maxCycles`). Callers that pass it keep their meaning;
  // absent, the budget comes from the one shared reader.
  const maxAttempts = input.maxFixCycles ?? verifyMaxAttempts()
  // Git in the checkout and the reviewer's checkout run as the agent user when
  // agents have their own (the io is installed at boot; made sure of here).
  if (isAgentUserMode()) installAgentWorktreeIo()
  const checkoutRepo = input.checkoutRepoPath ?? input.repoPath

  const det = await runDeterministicGate({
    worktreePath: input.worktree.worktreePath,
    verifyCommand: input.verifyCommand,
    scaffoldCommit: input.worktree.baseCommit,
    repoPath: input.repoPath,
    timeoutMs: input.verifyTimeoutMs,
    ...(input.evidence === false ? { evidence: false } : {}),
    ...(input.refuseAgentCommand ? { refuseAgentCommand: true } : {}),
  })

  let critic: CriticVerdict = CRITIC_NOT_RUN
  if (det.passed && input.makeReviewerAdapter) {
    const riskFlag =
      input.riskFlag ??
      isRiskyDelegation({ task: `${task?.title ?? ''}\n${task?.description ?? ''}` })
    const handedDown = handedDownFromWork(db, task)
    try {
      const head = input.reviewSha ?? (await commitWorktreeWork(checkoutRepo, input.worktree)).head
      critic = await runCritic({
        repoPath: checkoutRepo,
        reviewSha: head,
        diffStat: input.diffStat,
        hasParent: handedDown,
        makeReviewerAdapter: input.makeReviewerAdapter,
        reviewerModel: input.reviewerModel,
        mcpBaseUrl: input.mcpBaseUrl,
        riskFlag,
        reviewRootDir: input.reviewRootDir,
        onSpend: input.onReviewerSpend,
        ...(input.reviewPaused ? { paused: input.reviewPaused } : {}),
        ...(input.reviewGate ? { gate: input.reviewGate } : {}),
      })
    } catch (err) {
      // A critic failure must never block (or crash) the deterministic verdict,
      // and a review the diff called for that could not run is recorded as such.
      critic = shouldRunCritic({
        diffStat: input.diffStat,
        hasParent: handedDown,
        riskFlag,
      })
        ? criticErrored({
            why: err instanceof Error ? err.message : String(err),
            reviewerModel: input.reviewerModel ?? null,
          })
        : CRITIC_NOT_RUN
    }
  }

  const attemptStatus = verificationStatusFor(det, critic) // 'pass' | 'fail'
  const attemptNumber = priorAttempts.length + 1
  let status: VerificationResult['status'] = attemptStatus
  let structuredError: StructuredError | null = null
  // An open item stays until a later attempt checks it again and that check
  // passes. A green gate checks the gate's own item, even when the reviewer then
  // fails the attempt. Only a pass whose review completed checks the reviewer's,
  // because a skipped, empty or errored review still lets the attempt pass
  // without looking at anything, and a review that fails has not shown the
  // earlier items fixed. A red gate keeps them all (the critic does not even
  // run). `attempts` keeps every attempt's own record either way.
  const priorNotes = prior?.debtNotes ?? []
  const reviewCompleted = critic.ran && critic.outcome === 'reviewed'
  const debtNotes: DebtNote[] = !det.passed
    ? [...priorNotes]
    : attemptStatus === 'pass' && reviewCompleted
      ? []
      : priorNotes.filter((n) => n.criterion !== GATE_DEBT_CRITERION)

  if (attemptStatus === 'fail') {
    structuredError = structuredErrorFor(det, critic)
    if (nextCycleDecision({ attempt: attemptNumber, maxCycles: maxAttempts }) === 'mark_debt') {
      status = 'completed_with_debt'
      for (const f of blockingFindings(critic)) {
        debtNotes.push({
          criterion: f.title,
          severity: f.severity,
          justification: f.body || 'unresolved at cycle exhaustion',
        })
      }
      if (!det.passed)
        debtNotes.push({
          criterion: GATE_DEBT_CRITERION,
          severity: 'crash',
          justification: structuredError.what,
        })
    }
  }

  const hold = input.hold?.() ?? null
  const attempt: VerificationAttempt = {
    attempt: attemptNumber,
    at: Date.now(),
    deterministic: det,
    critic,
    status,
    structuredError,
    ...(hold ? { hold } : {}),
  }
  const result: VerificationResult = {
    status,
    attempts: [...priorAttempts, attempt],
    debtNotes,
    updatedAt: Date.now(),
  }
  if (input.shouldRecord && !input.shouldRecord()) return result
  setTaskVerification(db, taskId, result)
  appendAudit(db, {
    eventType: 'verification',
    taskId,
    teamId: task?.teamId ?? null,
    summary: {
      status,
      attempt: attemptNumber,
      command: det.command,
      ...(det.commandSource ? { commandSource: det.commandSource } : {}),
      detPassed: det.passed,
      criticRan: critic.ran,
      ...(critic.outcome ? { criticOutcome: critic.outcome } : {}),
      criticFindings: critic.findings.length,
      blocking: blockingFindings(critic).length,
    },
  })
  // Drop a one-line note on the task so the failure/debt is visible in the chat timeline.
  if (status === 'fail' && structuredError) {
    addComment(
      db,
      taskId,
      `Verification failed (attempt ${attemptNumber}).\nWhat: ${structuredError.what}\nWhy: ${structuredError.why}\nHow to fix: ${structuredError.howToFix}`,
      'system',
    )
  } else if (status === 'completed_with_debt') {
    addComment(
      db,
      taskId,
      `Completed with debt after ${attemptNumber} verification cycle(s); ${debtNotes.length} open item(s) recorded.`,
      'system',
    )
  }
  return result
}
