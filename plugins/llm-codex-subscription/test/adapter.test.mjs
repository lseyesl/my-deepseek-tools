import assert from 'node:assert/strict'
import { chmod } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { CodexSubscriptionAdapter } from '../src/index.js'

const fakeCodex = fileURLToPath(new URL('./fixtures/codex.mjs', import.meta.url))
await chmod(fakeCodex, 0o755)

function adapter() {
  return new CodexSubscriptionAdapter({
    provider: 'codex-subscription',
    displayName: 'Codex Fixture',
    codexPath: fakeCodex,
    cwd: process.cwd(),
    env: {},
    modelCacheMs: 300000,
    streamIdleTimeoutMs: 5000,
    disposeGraceMs: 100,
  })
}

function user(id, text) {
  return { id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }
}

async function chunks(stream) {
  const values = []
  for await (const chunk of stream) values.push(chunk)
  return values
}

test('discovers models and reasoning efforts from Codex', async () => {
  const subject = adapter()
  try {
    assert.deepEqual(await subject.listModels('codex-subscription'), [{
      provider: 'codex-subscription',
      id: 'gpt-test-codex',
      name: 'GPT Test Codex',
      description: 'Fixture model',
      inputModalities: ['text', 'image'],
    }])
    const resolved = await subject.resolveModel('codex-subscription', 'gpt-test-codex')
    assert.equal(resolved.reasoning.defaultEffort, 'high')
    assert.deepEqual(resolved.reasoning.efforts.map(effort => effort.id), ['low', 'high'])
  } finally {
    await subject.dispose()
  }
})

test('streams final text and token usage', async () => {
  const subject = adapter()
  try {
    const output = await chunks(subject.stream({
      provider: 'codex-subscription',
      model: 'gpt-test-codex',
      reasoningEffort: 'high',
      messages: [user('user-1', 'answer this')],
      tools: [],
      sessionId: 'session-text',
    }))
    assert.equal(output.find(chunk => chunk.type === 'text-delta')?.text, 'fixture answer')
    assert.deepEqual(output.find(chunk => chunk.type === 'usage')?.usage, {
      inputTokens: 8,
      outputTokens: 5,
      cacheReadTokens: 2,
      reasoningTokens: 1,
    })
    assert.deepEqual(output.at(-1), { type: 'finish', reason: { kind: 'stop' } })
  } finally {
    await subject.dispose()
  }
})

test('round-trips a Codex dynamic tool call through Harness messages', async () => {
  const subject = adapter()
  const tools = [{
    name: 'fixture_tool',
    description: 'Fixture tool',
    parameters: { type: 'object', properties: { value: { type: 'number' } }, required: ['value'] },
  }]
  const firstMessage = user('user-tool', 'use fixture tool')
  try {
    const first = await chunks(subject.stream({
      provider: 'codex-subscription',
      model: 'gpt-test-codex',
      messages: [firstMessage],
      tools,
      sessionId: 'session-tool',
    }))
    const call = first.find(chunk => chunk.type === 'block-end')?.block
    assert.deepEqual(call, {
      type: 'tool-call', id: 'call-1', name: 'fixture_tool', arguments: '{"value":42}',
    })
    assert.equal(first.at(-1).reason.kind, 'tool-calls')

    const toolResult = {
      id: 'result-1',
      role: 'user',
      source: { kind: 'tool', callId: 'call-1' },
      content: [{
        type: 'tool-result', toolCallId: 'call-1', isError: false,
        content: [{ type: 'text', text: 'fixture success' }],
      }],
    }
    const second = await chunks(subject.stream({
      provider: 'codex-subscription',
      model: 'gpt-test-codex',
      messages: [firstMessage, toolResult],
      tools,
      sessionId: 'session-tool',
    }))
    assert.equal(second.find(chunk => chunk.type === 'text-delta')?.text, 'tool result: fixture success')
    assert.equal(second.at(-1).reason.kind, 'stop')
  } finally {
    await subject.dispose()
  }
})
