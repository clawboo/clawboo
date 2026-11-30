// What the 1:1 send leaves in the transcript when the server does not take the
// message. A message the server could not store started no turn, so the chat says
// to send it again rather than that the agent was out of reach.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const apiFetch = vi.hoisted(() => vi.fn())
vi.mock('@clawboo/control-client', () => ({ apiFetch }))

import { useChatStore } from '@/stores/chat'

import { sendNativeAgentMessage } from '../nativeAgentChatSend'

const SESSION = 'agent:a1:codex'

function texts(): string[] {
  return (useChatStore.getState().transcripts.get(SESSION) ?? []).map((e) => e.text)
}

function answer(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('sendNativeAgentMessage', () => {
  beforeEach(() => {
    useChatStore.getState().clearTranscript(SESSION)
    apiFetch.mockReset()
  })
  afterEach(() => {
    useChatStore.getState().clearTranscript(SESSION)
  })

  it('says to send it again when the server could not store the message', async () => {
    apiFetch.mockResolvedValueOnce(answer(503, { error: 'entry_not_stored' }))
    await sendNativeAgentMessage({
      agentId: 'a1',
      sessionKey: SESSION,
      message: 'hello',
      displayText: 'hello',
    })
    expect(texts()).toEqual([
      'hello',
      'Error: the message was not saved, so the agent did not get it. Send it again.',
    ])
  })

  it('names the status for any other refusal', async () => {
    apiFetch.mockResolvedValueOnce(answer(500, { error: 'boom' }))
    await sendNativeAgentMessage({
      agentId: 'a1',
      sessionKey: SESSION,
      message: 'hello',
      displayText: 'hello',
    })
    expect(texts()).toEqual(['hello', 'Error: could not reach the agent (ingest 500).'])
  })

  it('adds nothing after the message when the server takes it', async () => {
    apiFetch.mockResolvedValueOnce(answer(202, { ok: true, entryId: 'x' }))
    await sendNativeAgentMessage({
      agentId: 'a1',
      sessionKey: SESSION,
      message: 'hello',
      displayText: 'hello',
    })
    expect(texts()).toEqual(['hello'])
  })
})
