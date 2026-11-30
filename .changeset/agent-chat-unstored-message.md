---
'clawboo': patch
---

`POST /api/agents/:agentId/chat` now refuses a message it could not store, instead of running its turn anyway.

- When the database refuses the write, the route answers `503` with `"error": "entry_not_stored"`, stores nothing and starts no turn. Sending the same `entryId` again is safe and starts exactly one turn. Before, the turn ran with no stored row, so a retry of the same id ran a second turn.
- The dashboard says the message was not saved and asks you to send it again, instead of saying it could not reach the agent.
