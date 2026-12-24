// Whether a task's check may run a verify command its agent wrote.
//
// Without a team work check, the gate runs `VERIFY_CMD` from the task's
// worktree, through a shell, in clawboo's server, so outside the agent's
// runtime. Claude Code, Codex and Hermes, as clawboo starts them, run commands
// without asking (Hermes asks only about the few its own policy flags), so a
// command one of them wrote gets nothing from the gate it could not run itself.
//
// Clawboo Native is the exception. It has no shell: each command it runs is one
// program a person approved, and only once the person let that agent ask (see
// `runtimes/native/execTool.ts`). Its file tool can still write `init.sh`, so a
// gate that ran that command would run something nobody approved, from a model
// a file it read may have steered. A task any Clawboo Native run worked on is
// therefore checked only by a command a person chose: the team's work check, or
// the one the task was set up with.
//
// Any run, not just the last: a command written in an earlier run stays in the
// worktree when another runtime takes the task over.

import { getTask, listExecutions, type ClawbooDb } from '@clawboo/db'

/** Runtimes whose agents may run a command only once a person approves it. */
const ASKS_BEFORE_EVERY_COMMAND: ReadonlySet<string> = new Set(['clawboo-native'])

/** Whether this runtime's agents may run a command only once a person approves it. */
export function asksBeforeEveryCommand(runtime: string | null | undefined): boolean {
  return !!runtime && ASKS_BEFORE_EVERY_COMMAND.has(runtime)
}

/** False when an agent that asks before every command worked on the task, by its
 *  assignment or any recorded run; true otherwise. */
export function agentMayChooseVerifyCommand(db: ClawbooDb, taskId: string): boolean {
  if (asksBeforeEveryCommand(getTask(db, taskId)?.assigneeRuntime)) return false
  return !listExecutions(db, taskId).some((run) =>
    asksBeforeEveryCommand(run.runtime ?? run.executorType),
  )
}
