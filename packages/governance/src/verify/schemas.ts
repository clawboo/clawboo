import { z } from 'zod'

// ─── Typed verification evidence ─────────────────────────────────────────────
// Verdicts are TYPED (zod), never prose — the board state machine and the UI
// consume them mechanically. A generator never self-certifies: the deterministic
// gate (exit code) and the read-only critic (structured findings) are the only
// inputs to "done".

/**
 * Severity taxonomy. The first five are BLOCKING (a fix must route back); the
 * rest are debt (recorded, never deadlocking). Matches the rationed-blocking
 * rule: block only for security / crash / data-loss / wrong-algorithm /
 * missing-acceptance-criteria — not style or perf nits.
 */
export const severitySchema = z.enum([
  'security',
  'crash',
  'data_loss',
  'wrong_algorithm',
  'missing_ac',
  'style',
  'perf',
  'other',
])
export type Severity = z.infer<typeof severitySchema>

/** One critic finding. `body`/`filePath`/`startLine`/`confidence` default so a
 *  terse model output still parses. */
export const findingSchema = z.object({
  severity: severitySchema,
  title: z.string().min(1),
  body: z.string().default(''),
  filePath: z.string().nullable().default(null),
  startLine: z.number().int().nullable().default(null),
  confidence: z.number().min(0).max(1).default(0.5),
})
export type Finding = z.infer<typeof findingSchema>

/** Result of the deterministic gate — the strongest signal (an exit code, not a
 *  judgement). `passed` is the gate's truth; the tails are scrubbed evidence. */
/**
 * Where the gate's command came from. `configured`: the team's verify command
 * setting, passed in by clawboo. `scaffold`: the worktree's command matches the
 * init.sh of the task's scaffold commit, the one clawboo wrote. Only
 * `configured` is a guarantee: the scaffold commit is found by its message,
 * which a builder can also write. `agent`: a command
 * the builder wrote or edited in its own worktree (it differs from the scaffold
 * commit's), so the builder chose what it is judged by. `none`: no command.
 */
export const verifyCommandSourceSchema = z.enum(['configured', 'scaffold', 'agent', 'none'])
export type VerifyCommandSource = z.infer<typeof verifyCommandSourceSchema>

export const deterministicResultSchema = z.object({
  command: z.string(),
  /** Absent on results recorded before it existed. */
  commandSource: verifyCommandSourceSchema.optional(),
  /** Set when the gate did not run `command`, saying why. Only a command the
   *  builder wrote is ever refused: see `refuseAgentCommand` in the gate. */
  refused: z.string().optional(),
  exitCode: z.number().int().nullable(),
  passed: z.boolean(),
  stdoutTail: z.string().default(''),
  stderrTail: z.string().default(''),
  durationMs: z.number().int().nonnegative(),
  timedOut: z.boolean().default(false),
})
export type DeterministicResult = z.infer<typeof deterministicResultSchema>

/** What a reviewer model is asked to emit (just findings) — parsed from the
 *  extracted JSON block before being wrapped into a full {@link CriticVerdict}. */
export const criticOutputSchema = z.object({
  findings: z.array(findingSchema).default([]),
})
export type CriticOutput = z.infer<typeof criticOutputSchema>

/**
 * What a critic run produced. `reviewed`: the reviewer returned a verdict it
 * could be held to (possibly zero findings). `empty`: it returned no text at
 * all. `errored`: it failed, stopped on a fatal error, or returned text with no
 * readable verdict. Only `reviewed` is a review; the others are recorded so a
 * review that never happened is not shown as a clean one. The critic stays
 * non-blocking either way.
 */
export const criticOutcomeSchema = z.enum(['reviewed', 'empty', 'errored'])
export type CriticOutcome = z.infer<typeof criticOutcomeSchema>

/** The stored critic verdict. `ran:false` ⇒ the critic was not triggered (small,
 *  low-risk diff) — no worktree, no model spend. */
export const criticVerdictSchema = z.object({
  ran: z.boolean(),
  /** Set whenever `ran` is true. Absent on verdicts recorded before it existed. */
  outcome: criticOutcomeSchema.optional(),
  findings: z.array(findingSchema).default([]),
  reviewerRuntime: z.string().nullable().default(null),
  // The model the reviewer ran on. Surfaced so a same-model review's bias caveat
  // is visible: independence here is context-level (a fresh session, a detached
  // push-less worktree, no builder homeDir) PLUS — when an operator sets a
  // distinct reviewer model — model-level. `null` = critic not run / unknown.
  reviewerModel: z.string().nullable().default(null),
  reviewedSha: z.string().nullable().default(null),
})
export type CriticVerdict = z.infer<typeof criticVerdictSchema>

/** A structured, actionable failure routed back to the specialist — not "FAIL". */
export const structuredErrorSchema = z.object({
  what: z.string(),
  why: z.string(),
  howToFix: z.string(),
})
export type StructuredError = z.infer<typeof structuredErrorSchema>

export const verificationStatusSchema = z.enum(['pass', 'fail', 'completed_with_debt'])
export type VerificationStatus = z.infer<typeof verificationStatusSchema>

/**
 * How a check on a shared team folder shared it with other runs. Absent when
 * nothing else was going, and on every task-runner attempt, which has its own
 * checkout.
 */
export const checkHoldSchema = z.object({
  /** How long the check waited for other runs and checks to leave the folder. */
  waitedMs: z.number().int().nonnegative(),
  /** It stopped waiting at the limit, with the folder still in use. */
  limitReached: z.boolean(),
  /** Another run was going in the folder at some point while the check ran. */
  runBeside: z.boolean(),
})
export type CheckHold = z.infer<typeof checkHoldSchema>

/** One verify-fix attempt. The attempts array IS the loop history. */
export const verificationAttemptSchema = z.object({
  attempt: z.number().int().positive(),
  at: z.number().int(),
  deterministic: deterministicResultSchema,
  critic: criticVerdictSchema,
  status: verificationStatusSchema,
  structuredError: structuredErrorSchema.nullable().default(null),
  hold: checkHoldSchema.optional(),
})
export type VerificationAttempt = z.infer<typeof verificationAttemptSchema>

/** A signed-off, rationed-blocking gap carried when cycles are exhausted. */
export const debtNoteSchema = z.object({
  criterion: z.string(),
  severity: severitySchema,
  justification: z.string(),
})
export type DebtNote = z.infer<typeof debtNoteSchema>

/** The `criterion` of the debt note a red deterministic gate leaves at exhaustion.
 *  A later attempt that ran the gate green never carries this note. */
export const GATE_DEBT_CRITERION = 'deterministic gate'

/**
 * The full verification record stored on a task (one TEXT cell). `attempts`
 * carries the history, so the `in_review → done` gate is a single-row read.
 */
export const verificationResultSchema = z.object({
  status: verificationStatusSchema,
  attempts: z.array(verificationAttemptSchema).min(1),
  debtNotes: z.array(debtNoteSchema).default([]),
  updatedAt: z.number().int(),
})
export type VerificationResult = z.infer<typeof verificationResultSchema>
