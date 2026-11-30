---
'clawboo': patch
---

A task's check no longer runs a verify command that a Clawboo Native agent wrote. A Clawboo Native agent runs a command only once you approve it, but its file tool could set `VERIFY_CMD` in its worktree's `init.sh`, and the check ran that command through a shell with no approval.

- On a task a Clawboo Native agent worked on, the check runs only a command you chose: the team's work check, or the one the worktree was set up with. A command the agent wrote is recorded but not run. The check fails with a note saying so, and the task drawer shows the command as **written by the agent, not run**.
- Set the team's work check before you give a Clawboo Native agent tasks in a repository. Without one, those tasks fail their check.
- Tasks run by Claude Code, Codex and Hermes are checked as before.
