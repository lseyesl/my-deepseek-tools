#!/usr/bin/env node
import { createInterface } from 'node:readline'

const lines = createInterface({ input: process.stdin })
let turn = 0
let experimentalApi = false

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

function result(id, value) {
  send({ jsonrpc: '2.0', id, result: value })
}

function finishTurn(turnId, text) {
  send({ jsonrpc: '2.0', method: 'item/started', params: {
    threadId: 'thread-1', turnId, startedAtMs: Date.now(),
    item: { type: 'agentMessage', id: `message-${turnId}`, text: '', phase: 'final_answer', memoryCitation: null },
  } })
  send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: {
    threadId: 'thread-1', turnId, itemId: `message-${turnId}`, delta: text,
  } })
  send({ jsonrpc: '2.0', method: 'thread/tokenUsage/updated', params: {
    threadId: 'thread-1', turnId,
    tokenUsage: {
      last: {
        totalTokens: 15,
        inputTokens: 10,
        cachedInputTokens: 2,
        cacheWriteInputTokens: 0,
        outputTokens: 5,
        reasoningOutputTokens: 1,
      },
      total: {
        totalTokens: 15,
        inputTokens: 10,
        cachedInputTokens: 2,
        cacheWriteInputTokens: 0,
        outputTokens: 5,
        reasoningOutputTokens: 1,
      },
      modelContextWindow: 100000,
    },
  } })
  send({ jsonrpc: '2.0', method: 'turn/completed', params: {
    threadId: 'thread-1',
    turn: { id: turnId, items: [], itemsView: { type: 'all' }, status: 'completed', error: null },
  } })
}

lines.on('line', line => {
  const message = JSON.parse(line)
  if (message.method === 'initialize') {
    experimentalApi = message.params?.capabilities?.experimentalApi === true
    return result(message.id, { userAgent: 'fake' })
  }
  if (message.method === 'initialized') return
  if (message.method === 'model/list') {
    return result(message.id, {
      data: [{
        id: 'fake-id',
        model: 'gpt-test-codex',
        displayName: 'GPT Test Codex',
        description: 'Fixture model',
        hidden: false,
        supportedReasoningEfforts: [
          { reasoningEffort: 'low', description: 'Fast' },
          { reasoningEffort: 'high', description: 'Deep' },
        ],
        defaultReasoningEffort: 'high',
        inputModalities: ['text', 'image'],
      }],
      nextCursor: null,
    })
  }
  if (message.method === 'thread/start') {
    if (message.params.dynamicTools?.length > 0 && !experimentalApi) {
      send({
        jsonrpc: '2.0', id: message.id,
        error: { code: -32600, message: 'thread/start.dynamicTools requires experimentalApi capability' },
      })
      return
    }
    return result(message.id, { thread: { id: 'thread-1', ephemeral: true } })
  }
  if (message.method === 'turn/start') {
    const turnId = `turn-${++turn}`
    result(message.id, { turn: { id: turnId, status: 'inProgress' } })
    const text = message.params.input.map(item => item.text).join('\n')
    if (text.includes('use fixture tool')) {
      send({
        jsonrpc: '2.0', id: 900 + turn, method: 'item/tool/call',
        params: {
          threadId: 'thread-1', turnId, callId: `call-${turn}`, namespace: null,
          tool: 'fixture_tool', arguments: { value: 42 },
        },
      })
    } else {
      finishTurn(turnId, 'fixture answer')
    }
    return
  }
  if (message.id >= 900 && message.method === undefined) {
    finishTurn(`turn-${turn}`, `tool result: ${message.result.contentItems[0].text}`)
    return
  }
  if (message.method === 'turn/interrupt') return result(message.id, {})
})
