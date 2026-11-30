// REST for an agent's 1:1 PERSONAL chat, for every agent the server runs: Clawboo
// Native (including the Boo-Zero personal chat), Claude Code, Codex and Hermes.
// Mirrors the team-chat thin-client surface: POST ingest (persist the user turn +
// drive ONE conversational turn detached → 202) + a GET SSE stream (a pure DB-tail
// of the agent's 1:1 key + the live delta bus) + a heads read (each chat's newest
// row id, where its stream's `since` picks up). OpenClaw agents keep the Gateway
// 1:1 path; the ingest 404s them.

import { randomUUID } from 'node:crypto'

import {
  agents,
  chatMessages,
  latestChatMessageId,
  listChatHandOffTasks,
  listChatMessagesSince,
  type ClawbooDb,
} from '@clawboo/db'
import { createLogger } from '@clawboo/logger'
import type { PersonRef } from '@clawboo/protocol'
import { eq, inArray, isNull } from 'drizzle-orm'
import type { Request, Response } from 'express'

import {
  chatHandOffFrames,
  chatHandsOff,
  runChatTurn,
  stopChatTurn,
} from '../lib/agentChat/chatHandOffs'
import { buildBooZeroTurn, type BooZeroTurn } from '../lib/agentChat/booZeroTurn'
import { agentChatSessionKey, isServerChatAgent } from '../lib/agentChat/driveAgentChat'
import { actingPerson, actsAsPerson, personOf, refuseUnlessPerson } from '../lib/auth'
import { getDb } from '../lib/db'
import { loopbackMcpBaseUrl } from '../lib/mcpBaseUrl'
import { inRoleScope } from '../lib/roles/guard'
import { getAgentStatusSnapshot, subscribeAgentStatus } from '../lib/teamChat/agentStatusBus'
import { booZeroDisplayName } from '../lib/teamChat/booZero'
import { subscribeChatDelta } from '../lib/teamChat/chatDeltaBus'

const STREAM_POLL_MS = 750
const STREAM_KEEPALIVE_MS = 20_000

/** The most agents one heads read may name. */
const HEADS_MAX_AGENTS = 200
/** An agent id: what the server mints (`native-<name>-<hex>`), with room for others. */
const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,199}$/

const log = createLogger('agent-chat-route')

/** How storing a message went. */
type UserEntryWrite =
  /** A new row: its turn runs. */
  | 'stored'
  /** This chat already holds a row with that id: the same message sent again. */
  | 'duplicate'
  /** Another chat holds a row with that id (ids are unique across every chat). */
  | 'in_use'
  /** The write failed, or the row was gone before it could be read back. No row
   *  holds the id, so the message is refused and no turn runs: the same id can be
   *  sent again safely. */
  | 'failed'

/** Persist the user's message under the agent's 1:1 session so the SSE tail replays
 *  it AND it's durable. The insert decides whether this is a new message: an id that
 *  is already stored inserts nothing, and the row that holds it says whose it is (the
 *  optimistic client bubble and this replay share the id, so the client dedups). */
function persistUserEntry(
  db: ClawbooDb,
  sessionKey: string,
  text: string,
  entryId: string,
  person: PersonRef | null,
  byPerson: boolean,
): UserEntryWrite {
  const now = Date.now()
  let changes: number
  try {
    changes = db
      .insert(chatMessages)
      .values({
        sessionKey,
        gatewayUrl: 'native',
        entryId,
        timestampMs: now,
        data: JSON.stringify({
          entryId,
          role: 'user',
          kind: 'user',
          text,
          sessionKey,
          runId: null,
          source: 'local-send',
          timestampMs: now,
          sequenceKey: now,
          confirmed: true,
          fingerprint: entryId,
          // Who sent it, when a sign-in proxy vouched for them.
          ...(person ? { person } : {}),
          // It failed the person check, so it must not read as a live "You".
          ...(byPerson ? {} : { fromCaller: true }),
        }),
      })
      .onConflictDoNothing()
      .run().changes
  } catch (err) {
    log.warn({ err, sessionKey }, 'could not store a chat message')
    return 'failed'
  }
  if (changes > 0) return 'stored'
  try {
    const holder = db
      .select({ sessionKey: chatMessages.sessionKey })
      .from(chatMessages)
      .where(eq(chatMessages.entryId, entryId))
      .get()
    // Gone again between the two statements: nothing to call it a duplicate of.
    if (!holder) return 'failed'
    return holder.sessionKey === sessionKey ? 'duplicate' : 'in_use'
  } catch (err) {
    log.warn({ err, sessionKey }, 'could not read which chat holds a message id')
    return 'failed'
  }
}

// POST /api/agents/:agentId/chat  { message, displayText?, entryId?, teamId? }
export async function agentChatIngestPOST(req: Request, res: Response): Promise<void> {
  const agentId = req.params['agentId'] as string | undefined
  if (!agentId) {
    res.status(400).json({ error: 'agentId required' })
    return
  }
  const body = req.body as
    { message?: unknown; displayText?: unknown; entryId?: unknown; teamId?: unknown } | undefined
  const message = typeof body?.message === 'string' ? body.message.trim() : ''
  if (!message) {
    res.status(400).json({ error: 'message required' })
    return
  }
  // `message` is the person's words, what the model reads after anything the server adds
  // (Boo Zero's rules and the named team's activity). `displayText` is what shows in the
  // transcript, when it differs: the dashboard drops a leading @Team from the words the
  // model reads, and keeps it on screen.
  const displayText =
    typeof body?.displayText === 'string' && body.displayText.trim()
      ? body.displayText.trim()
      : message
  // The caller's id for this message. Sent again, it starts no second turn.
  const given = typeof body?.entryId === 'string' && body.entryId !== '' ? body.entryId : null
  let entryId = given ?? `user-${Date.now()}`
  const namedTeamId = typeof body?.teamId === 'string' ? body.teamId : null
  try {
    const db = getDb()
    if (!isServerChatAgent(db, agentId)) {
      res.status(404).json({ error: 'agent does not chat through the server' })
      return
    }
    // Boo Zero's chat: the server writes its rules, and the named team's activity, into
    // the turn. Read before the message is stored, so nothing between storing it and
    // starting its turn can fail.
    const handOffs = chatHandsOff(db, agentId)
    const booZeroName = handOffs ? booZeroDisplayName(db, agentId) : null
    const byPerson = actsAsPerson(req)
    const sessionKey = agentChatSessionKey(db, agentId)
    const store = (): UserEntryWrite =>
      persistUserEntry(db, sessionKey, displayText, entryId, personOf(req), byPerson)
    let write = store()
    if (!given && (write === 'duplicate' || write === 'in_use')) {
      // The server's own id met another message's from the same millisecond. That is
      // no retry, so this message gets an id of its own.
      entryId = `user-${Date.now()}-${randomUUID().slice(0, 8)}`
      write = store()
    }
    if (write === 'in_use') {
      res.status(409).json({ error: 'entry_id_in_use' })
      return
    }
    // Not stored, so no turn: a turn whose message no row holds would run again when
    // the caller, never sure the first store held, sends the same id again.
    if (write === 'failed') {
      res.status(503).json({ error: 'entry_not_stored' })
      return
    }
    // One run per message, ever: a message already stored here started its turn when
    // it first arrived, whatever came of it. A caller retries a failed or refused
    // turn with a new id.
    if (write === 'duplicate') {
      res.status(202).json({ ok: true, entryId, duplicate: true })
      return
    }
    const mcpBaseUrl = loopbackMcpBaseUrl(req)
    // A guest gets the activity of their own teams only, as its own route gives it.
    const turn: BooZeroTurn | null =
      booZeroName === null
        ? null
        : await buildBooZeroTurn(db, {
            displayName: booZeroName,
            handOffs,
            words: message,
            teamId: namedTeamId && inRoleScope(req, namedTeamId) ? namedTeamId : null,
          })
    // Detached (the 202 returns now): the reply streams via the SSE + is persisted
    // server-side. Not aborted on client disconnect (a slow reply survives).
    void runChatTurn({
      db,
      agentId,
      message: turn?.message ?? message,
      mcpBaseUrl,
      // The team the person named with @Team, which Boo Zero's chat hands work to.
      namedTeamId,
      words: displayText,
      // The message's own id: what it hands out goes under one main task per team, and
      // every row its turn writes names it (`inReplyTo`).
      messageId: entryId,
      requestedBy: byPerson ? actingPerson(req) : null,
      // A caller that failed the person check keeps its chat and can start no work from
      // it. A person's message that carries what a team has been doing runs under the
      // fence, since those words are not theirs (see chatHandOffs). The server knows,
      // since it adds them (booZeroTurn reads an older dashboard's message as before).
      ...(byPerson
        ? { carriesTeamActivity: turn?.carriesTeamActivity ?? false }
        : { readingResultsFrom: [] }),
    })
    res.status(202).json({ ok: true, entryId })
  } catch (err) {
    res.status(500).json({ error: String(err) })
  }
}

// GET /api/agents/chat/heads?agents=a,b: each server-run chat's newest row id, the
// same head its stream starts from, so `?since=<head>` on that stream sends exactly
// what comes after. No `agents`: every agent the server chats for that is not
// archived. OpenClaw agents and unknown ids are left out. A chat with no rows reads 0.
export function agentChatHeadsGET(req: Request, res: Response): void {
  const raw = req.query['agents']
  if (raw !== undefined && typeof raw !== 'string') {
    res.status(400).json({ error: 'invalid_agents' })
    return
  }
  let named: string[] | null = null
  if (raw !== undefined) {
    named = raw
      .split(',')
      .map((id) => id.trim())
      .filter((id) => id !== '')
    if (named.length > HEADS_MAX_AGENTS) {
      res.status(400).json({ error: 'too_many_agents', max: HEADS_MAX_AGENTS })
      return
    }
    if (named.some((id) => !AGENT_ID.test(id))) {
      res.status(400).json({ error: 'invalid_agent_id' })
      return
    }
  }
  try {
    const db = getDb()
    const rows =
      named === null
        ? db
            .select({ id: agents.id, teamId: agents.teamId })
            .from(agents)
            .where(isNull(agents.archivedAt))
            .all()
        : named.length === 0
          ? []
          : db
              .select({ id: agents.id, teamId: agents.teamId })
              .from(agents)
              .where(inArray(agents.id, [...new Set(named)]))
              .all()
    const heads: Record<string, number> = {}
    for (const row of rows) {
      // A guest reads only the chats of their own teams (lib/roles).
      if (!isServerChatAgent(db, row.id) || !inRoleScope(req, row.teamId)) continue
      heads[row.id] = latestChatMessageId(db, [agentChatSessionKey(db, row.id)])
    }
    res.json({ heads })
  } catch (err) {
    res.status(500).json({ error: String(err) })
  }
}

// POST /api/agents/:agentId/chat/stop
export async function agentChatStopPOST(req: Request, res: Response): Promise<void> {
  // A person's request only: what it leaves behind holds results until their next message.
  if (refuseUnlessPerson(req, res)) return
  const agentId = req.params['agentId'] as string | undefined
  if (!agentId) {
    res.status(400).json({ error: 'agentId required' })
    return
  }
  try {
    await stopChatTurn(getDb(), agentId)
    res.json({ ok: true })
  } catch (err) {
    res.status(500).json({ error: String(err) })
  }
}

// GET /api/agents/:agentId/chat/stream: SSE live-tail of the agent's 1:1 key
// (`agent:<id>:native`, or `agent:<id>:<runtime>` for Claude Code / Codex / Hermes).
// A pure reader (mirrors teamChatStream): Tier 1 = committed rows past an `id`
// cursor, Tier 2 = the in-memory delta bus for live tokens (no `id:`, ephemeral).
// `board` frames (no `id:`) carry the cards of the tasks handed off from this chat:
// all of them on connect, then each one that changes, read from the rows, so a card
// a restart or a dropped stream missed is right again on reconnect. A `handOffs` frame
// says whether this chat acts on a hand-off, on connect and when that changes: the
// server is the one that knows, and the browser's own idea of who Boo Zero is can differ.
export function agentChatStreamGET(req: Request, res: Response): void {
  const agentId = req.params['agentId'] as string | undefined
  if (!agentId) {
    res.status(400).end()
    return
  }
  const lastEventId =
    typeof req.headers['last-event-id'] === 'string' ? req.headers['last-event-id'] : undefined
  const sinceParam = typeof req.query['since'] === 'string' ? req.query['since'] : undefined
  // Resolve the shared connection BEFORE advertising success: a failure here
  // must surface as a real error response, not a 200 plus a ': connected'
  // marker the client has already been told to trust.
  const db = getDb()
  const sessionKey = agentChatSessionKey(db, agentId)

  // A RESUMING client says where it got to and gets everything after that. A FRESH
  // client starts at the head, because it has already loaded the recent page over
  // `/api/chat-history` and this stream's job is the live tail. Starting at 0 sent
  // the entire conversation a second time, which cost nothing while every reset
  // emptied the transcript and costs the whole history now that none does.
  let cursor = Number(lastEventId ?? sinceParam)
  if (!Number.isFinite(cursor) || cursor < 0) {
    cursor =
      lastEventId === undefined && sinceParam === undefined
        ? latestChatMessageId(db, [sessionKey])
        : 0
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  })
  res.write(': connected\n\n')
  res.flushHeaders?.()
  // Where this connection starts, so a reconnect before the first stored row
  // resumes here (see the same frame in teamChatStream.ts).
  res.write(`event: cursor\nid: ${cursor}\ndata: ${JSON.stringify({ cursor })}\n\n`)

  let closed = false

  // The newest change sent so far. Read from that same millisecond onward, and the
  // frame compared with what was sent, so two writes in one millisecond are not missed.
  let cardsSince = 0
  const cardsSent = new Map<string, string>()
  const writeCards = (): void => {
    const changed = listChatHandOffTasks(db, sessionKey, { changedSince: cardsSince })
    for (const frame of chatHandOffFrames(db, changed)) {
      const data = JSON.stringify(frame)
      const id = frame['id'] as string
      if (cardsSent.get(id) === data) continue
      cardsSent.set(id, data)
      res.write('event: board\n')
      res.write(`data: ${data}\n\n`)
    }
    for (const t of changed) if (t.updatedAt > cardsSince) cardsSince = t.updatedAt
  }
  let handsOff: boolean | null = null
  const writeHandOffs = (): void => {
    const on = chatHandsOff(db, agentId)
    if (on === handsOff) return
    handsOff = on
    res.write('event: handOffs\n')
    res.write(`data: ${JSON.stringify({ on })}\n\n`)
  }

  const poll = (): void => {
    if (closed) return
    try {
      const rows = listChatMessagesSince(db, {
        sessionKeys: [sessionKey],
        afterId: cursor,
        limit: 500,
      })
      for (const r of rows) {
        if (r.id > cursor) cursor = r.id
        res.write(`id: ${r.id}\n`)
        res.write(`data: ${r.data}\n\n`)
      }
      writeHandOffs()
      writeCards()
    } catch {
      /* transient read error — keep the stream alive; retry next tick */
    }
  }
  poll()

  const unsub = subscribeChatDelta(sessionKey, (delta) => {
    if (closed) return
    res.write('event: delta\n')
    res.write(`data: ${JSON.stringify(delta)}\n\n`)
  })

  // Live working/idle signal for THIS agent's 1:1 turn: a named `status` event
  // with NO `id:` line (ephemeral, off the resume cursor); the client patches the
  // fleet store so the left-pane badge tracks the turn. The connect-time snapshot
  // replay reconciles a badge left stale by a terminal that published while no
  // stream was open (status frames are never cursor-replayed).
  const writeStatus = (update: { agentId: string; status: string }): void => {
    if (closed) return
    res.write('event: status\n')
    res.write(`data: ${JSON.stringify(update)}\n\n`)
  }
  for (const update of getAgentStatusSnapshot(sessionKey)) writeStatus(update)
  const unsubStatus = subscribeAgentStatus(sessionKey, writeStatus)

  const pollTimer = setInterval(poll, STREAM_POLL_MS)
  const keepalive = setInterval(() => {
    if (!closed) res.write(': keepalive\n\n')
  }, STREAM_KEEPALIVE_MS)
  const cleanup = (): void => {
    if (closed) return
    closed = true
    clearInterval(pollTimer)
    clearInterval(keepalive)
    unsub()
    unsubStatus()
    // No DB handle to close: the tail poll reads through the process-wide shared
    // connection (lib/db.ts getDb). Closing it here would kill SQLite for the
    // WHOLE server the moment any one browser tab drops its stream.
  }
  req.on('close', cleanup)
  res.on('close', cleanup)
}
