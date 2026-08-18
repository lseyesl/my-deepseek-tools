import z from '@deepseek-ai/schemastery'
import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import { CodexThread, queryModels, renderContent } from './protocol.js'

export const name = 'llm-codex-subscription'
export const inject = ['llm']

const DEFAULT_PROVIDER = 'codex-subscription'
const DEFAULT_MODEL_CACHE_MS = 300_000
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 300_000
const DEFAULT_DISPOSE_GRACE_MS = 3_000

export const Config = z.object({
  provider: z.string().default(DEFAULT_PROVIDER),
  displayName: z.string().default('Codex (ChatGPT Subscription)'),
  codexPath: z.string().default('codex'),
  cwd: z.string(),
  env: z.dict(z.string()).default({}),
  modelCacheMs: z.number().step(1).min(0).default(DEFAULT_MODEL_CACHE_MS),
  streamIdleTimeoutMs: z.number().min(Number.MIN_VALUE).default(DEFAULT_STREAM_IDLE_TIMEOUT_MS),
  disposeGraceMs: z.number().min(Number.MIN_VALUE).default(DEFAULT_DISPOSE_GRACE_MS),
})

function toolSignature(tools) {
  return JSON.stringify(tools ?? [])
}

function messageInputs(messages, seen, replayHistory) {
  const candidates = replayHistory ? messages : messages.filter(message => !seen.has(String(message.id)))
  const rendered = candidates
    .filter(message => message.source.kind !== 'tool' && (replayHistory || message.role !== 'assistant'))
    .map(message => `${message.role.toUpperCase()}:\n${renderContent(message.content)}`)
    .filter(text => text.trim().length > 0)
  if (rendered.length === 0) {
    throw new LlmError('Codex subscription bridge found no new user input', 'INVALID_REQUEST')
  }
  return replayHistory
    ? [`The following is the existing DeepSeek Harness conversation. Continue from its final user message.\n\n${rendered.join('\n\n')}`]
    : rendered
}

function mapUsage(raw) {
  if (!raw) return undefined
  return {
    inputTokens: Math.max(0, Number(raw.inputTokens ?? 0) - Number(raw.cachedInputTokens ?? 0)),
    outputTokens: Number(raw.outputTokens ?? 0),
    ...(Number(raw.cachedInputTokens ?? 0) > 0 ? { cacheReadTokens: Number(raw.cachedInputTokens) } : {}),
    ...(Number(raw.cacheWriteInputTokens ?? 0) > 0 ? { cacheWriteTokens: Number(raw.cacheWriteInputTokens) } : {}),
    ...(Number(raw.reasoningOutputTokens ?? 0) > 0 ? { reasoningTokens: Number(raw.reasoningOutputTokens) } : {}),
  }
}

function failureFromTurn(turn) {
  const info = turn?.error?.codexErrorInfo
  let code = 'CODEX_ERROR'
  if (info === 'contextWindowExceeded') code = 'CONTEXT_WINDOW_EXCEEDED'
  else if (info === 'usageLimitExceeded' || info === 'sessionBudgetExceeded') code = 'QUOTA_EXCEEDED'
  else if (info === 'unauthorized') code = 'AUTH'
  else if (info === 'serverOverloaded') code = 'SERVER'
  else if (info === 'badRequest') code = 'INVALID_REQUEST'
  return { message: String(turn?.error?.message ?? `Codex turn ended with status ${String(turn?.status)}`), code }
}

/** Harness adapter backed by locally authenticated Codex app-server threads. */
export class CodexSubscriptionAdapter extends LlmAdapter {
  #sessions = new Map()
  #catalog

  constructor(config) {
    super()
    this.config = {
      ...config,
      cwd: config.cwd ?? process.cwd(),
    }
  }

  providerInfo(provider) {
    return { id: provider, name: this.config.displayName }
  }

  async #models(signal) {
    const now = Date.now()
    if (this.#catalog && now - this.#catalog.loadedAt <= this.config.modelCacheMs) return this.#catalog.models
    const models = await queryModels(this.config, signal)
    this.#catalog = { loadedAt: now, models }
    return models
  }

  async listModels(provider) {
    return (await this.#models()).map(model => ({
      provider,
      id: String(model.model),
      name: String(model.displayName || model.model),
      description: String(model.description || ''),
      inputModalities: (model.inputModalities ?? []).filter(value => value === 'text' || value === 'image'),
    }))
  }

  async resolveModel(provider, model, signal) {
    const found = (await this.#models(signal)).find(entry => entry.model === model)
    if (!found) return { provider, id: model, name: model }
    const efforts = (found.supportedReasoningEfforts ?? []).map(option => ({
      id: String(option.reasoningEffort),
      name: String(option.reasoningEffort),
      description: String(option.description || ''),
    }))
    return {
      provider,
      id: String(found.model),
      name: String(found.displayName || found.model),
      description: String(found.description || ''),
      inputModalities: (found.inputModalities ?? []).filter(value => value === 'text' || value === 'image'),
      ...(efforts.length === 0 ? {} : {
        reasoning: {
          efforts,
          defaultEffort: String(found.defaultReasoningEffort),
        },
      }),
    }
  }

  async *stream(options) {
    if (options.temperature !== undefined || options.maxTokens !== undefined || options.stop !== undefined) {
      throw new LlmError('Codex subscription bridge does not support temperature, maxTokens, or stop overrides', 'UNSUPPORTED_OPTION')
    }
    const persistent = options.sessionId !== undefined
    const key = persistent ? String(options.sessionId) : `one-shot:${crypto.randomUUID()}`
    const signature = toolSignature(options.tools)
    let state = this.#sessions.get(key)
    if (state && !state.thread.active && (state.signature !== signature || state.system !== options.system)) {
      await state.thread.close()
      this.#sessions.delete(key)
      state = undefined
    }
    if (!state) {
      const thread = new CodexThread(this.config)
      state = { thread, signature, system: options.system, seen: new Set() }
      this.#sessions.set(key, state)
      try {
        await thread.start({
          model: options.model,
          system: options.system,
          tools: options.tools ?? [],
          signal: options.signal,
        })
      } catch (error) {
        this.#sessions.delete(key)
        await thread.close().catch(() => {})
        throw error
      }
    }

    const { thread, seen } = state
    const onAbort = () => thread.interrupt()
    options.signal?.addEventListener('abort', onAbort, { once: true })
    try {
      if (thread.active) {
        const resolved = thread.resolveToolResults(options.messages)
        if (thread.pendingToolCount > 0 && resolved === 0) {
          throw new LlmError('Codex is waiting for a Harness tool result that is absent from the request', 'INVALID_REQUEST')
        }
      } else {
        const inputs = messageInputs(options.messages, seen, seen.size === 0)
        await thread.beginTurn({
          inputs,
          model: options.model,
          effort: options.reasoningEffort,
          signal: options.signal,
        })
      }
      for (const message of options.messages) seen.add(String(message.id))

      let nextIndex = 0
      let text
      let reasoning
      let usage
      const finishBlocks = function* () {
        if (reasoning) yield { type: 'block-end', index: reasoning.index, block: { type: 'reasoning', text: reasoning.text } }
        if (text) yield { type: 'block-end', index: text.index, block: { type: 'text', text: text.text } }
      }

      while (true) {
        const event = await thread.nextEvent(options.signal, this.config.streamIdleTimeoutMs)
        if (event.type === 'reasoning-delta') {
          if (!reasoning) {
            reasoning = { index: nextIndex++, text: '' }
            yield { type: 'block-start', index: reasoning.index, blockType: 'reasoning' }
          }
          reasoning.text += event.text
          yield { type: 'reasoning-delta', index: reasoning.index, text: event.text }
          continue
        }
        if (event.type === 'text-delta') {
          if (!text) {
            text = { index: nextIndex++, text: '' }
            yield { type: 'block-start', index: text.index, blockType: 'text' }
          }
          text.text += event.text
          yield { type: 'text-delta', index: text.index, text: event.text }
          continue
        }
        if (event.type === 'usage') {
          usage = mapUsage(event.usage)
          continue
        }
        if (event.type === 'tool-call') {
          yield* finishBlocks()
          const index = nextIndex++
          const argumentsText = JSON.stringify(event.arguments ?? {})
          const block = { type: 'tool-call', id: event.callId, name: event.name, arguments: argumentsText }
          yield { type: 'block-start', index, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index, id: event.callId, name: event.name, argumentsDelta: argumentsText }
          yield { type: 'block-end', index, block }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        if (event.type === 'error') throw event.error
        if (event.type === 'turn-completed') {
          yield* finishBlocks()
          if (usage) yield { type: 'usage', usage }
          thread.markTurnComplete()
          if (event.turn?.status === 'completed') {
            yield { type: 'finish', reason: { kind: 'stop' } }
          } else if (event.turn?.status === 'interrupted') {
            yield { type: 'finish', reason: { kind: 'aborted', failure: failureFromTurn(event.turn) } }
          } else {
            yield { type: 'finish', reason: { kind: 'error', failure: failureFromTurn(event.turn) } }
          }
          if (!persistent) {
            this.#sessions.delete(key)
            await thread.close()
          }
          return
        }
      }
    } catch (error) {
      thread.interrupt()
      this.#sessions.delete(key)
      await thread.close().catch(() => {})
      throw error
    } finally {
      options.signal?.removeEventListener('abort', onAbort)
    }
  }

  async dispose() {
    const sessions = [...this.#sessions.values()]
    this.#sessions.clear()
    await Promise.allSettled(sessions.map(state => state.thread.close()))
  }
}

export function apply(ctx, config) {
  if (!config.provider.trim()) throw new Error('llm-codex-subscription: provider must not be empty')
  if (!config.codexPath.trim()) throw new Error('llm-codex-subscription: codexPath must not be empty')
  const adapter = new CodexSubscriptionAdapter(config)
  const unregister = ctx.llm.registerAdapter([config.provider], adapter)
  ctx.effect(() => () => {
    unregister()
    void adapter.dispose()
  })
}
