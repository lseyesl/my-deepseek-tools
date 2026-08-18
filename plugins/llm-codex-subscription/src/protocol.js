import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

function asError(value) {
  return value instanceof Error ? value : new Error(String(value))
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

class AsyncQueue {
  #values = []
  #waiters = []
  #closed

  push(value) {
    if (this.#closed) return
    const waiter = this.#waiters.shift()
    if (waiter) waiter.resolve(value)
    else this.#values.push(value)
  }

  close(error) {
    if (this.#closed) return
    this.#closed = error
    for (const waiter of this.#waiters.splice(0)) waiter.reject(error)
  }

  async shift(signal, timeoutMs) {
    if (this.#values.length > 0) return this.#values.shift()
    if (this.#closed) throw this.#closed
    if (signal?.aborted) throw signal.reason ?? new Error('Codex request aborted')

    const result = deferred()
    const waiter = { resolve: result.resolve, reject: result.reject }
    this.#waiters.push(waiter)
    const onAbort = () => waiter.reject(signal.reason ?? new Error('Codex request aborted'))
    signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => {
      waiter.reject(new Error(`Codex app-server produced no event for ${timeoutMs}ms`))
    }, timeoutMs)
    try {
      return await result.promise
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      const index = this.#waiters.indexOf(waiter)
      if (index >= 0) this.#waiters.splice(index, 1)
    }
  }
}

/** Minimal JSON-RPC line client for `codex app-server --stdio`. */
export class AppServerClient {
  #nextId = 1
  #pending = new Map()
  #closed = false
  #disposed = false
  #stderr = ''

  constructor({ codexPath, cwd, env, onNotification, onRequest }) {
    this.onNotification = onNotification
    this.onRequest = onRequest
    this.child = spawn(codexPath, ['app-server', '--stdio'], {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
    })
    this.child.stderr.setEncoding('utf8')
    this.child.stderr.on('data', chunk => {
      this.#stderr = `${this.#stderr}${chunk}`.slice(-8192)
    })
    const lines = createInterface({ input: this.child.stdout })
    lines.on('line', line => this.#handleLine(line))
    this.child.on('error', error => this.#fail(error))
    this.child.on('exit', (code, signal) => {
      if (this.#closed) return
      const detail = this.#stderr.trim()
      this.#fail(new Error(
        `Codex app-server exited unexpectedly (code ${String(code)}, signal ${String(signal)})`
        + (detail ? `: ${detail}` : ''),
      ))
    })
  }

  async initialize() {
    await this.request('initialize', {
      clientInfo: {
        name: 'deepseek-harness-codex-subscription',
        title: 'DeepSeek Harness Codex Subscription',
        version: '0.1.0',
      },
      capabilities: { experimentalApi: true, requestAttestation: false },
    })
    this.notify('initialized')
  }

  request(method, params, signal) {
    if (this.#closed) return Promise.reject(new Error('Codex app-server client is closed'))
    const id = this.#nextId++
    const result = deferred()
    this.#pending.set(id, result)
    const onAbort = () => {
      if (!this.#pending.delete(id)) return
      result.reject(signal.reason ?? new Error(`Codex request ${method} aborted`))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    result.promise.finally(() => signal?.removeEventListener('abort', onAbort)).catch(() => {})
    this.#write({ jsonrpc: '2.0', id, method, params })
    return result.promise
  }

  notify(method, params) {
    this.#write({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) })
  }

  async close(graceMs = 3000) {
    if (this.#disposed) return
    this.#disposed = true
    if (!this.#closed) {
      this.#closed = true
      const error = new Error('Codex app-server client closed')
      for (const pending of this.#pending.values()) pending.reject(error)
      this.#pending.clear()
    }
    const exited = new Promise(resolve => this.child.once('exit', resolve))
    this.child.stdin.end()
    if (this.child.exitCode !== null || this.child.signalCode !== null) return
    this.child.kill('SIGTERM')
    let timeoutId
    const timeout = new Promise(resolve => {
      timeoutId = setTimeout(resolve, graceMs, 'timeout')
    })
    const outcome = await Promise.race([exited, timeout])
    clearTimeout(timeoutId)
    if (outcome === 'timeout' && this.child.exitCode === null) {
      this.child.kill('SIGKILL')
      await exited
    }
  }

  #write(message) {
    if (this.#closed || !this.child.stdin.writable) {
      throw new Error('Codex app-server stdin is unavailable')
    }
    this.child.stdin.write(`${JSON.stringify(message)}\n`)
  }

  #handleLine(line) {
    let message
    try {
      message = JSON.parse(line)
    } catch (error) {
      this.#fail(new Error(`Codex app-server emitted invalid JSON: ${line}`, { cause: error }))
      return
    }
    if (message.id !== undefined && message.method === undefined) {
      const pending = this.#pending.get(message.id)
      if (!pending) return
      this.#pending.delete(message.id)
      if (message.error !== undefined) {
        pending.reject(new Error(`Codex app-server request failed: ${JSON.stringify(message.error)}`))
      } else {
        pending.resolve(message.result)
      }
      return
    }
    if (message.id !== undefined && typeof message.method === 'string') {
      void Promise.resolve()
        .then(() => this.onRequest(message.method, message.params ?? {}))
        .then(
          result => this.#write({ jsonrpc: '2.0', id: message.id, result }),
          error => this.#write({
            jsonrpc: '2.0',
            id: message.id,
            error: { code: -32000, message: asError(error).message },
          }),
        )
        .catch(error => this.#fail(asError(error)))
      return
    }
    if (typeof message.method === 'string') this.onNotification(message.method, message.params ?? {})
  }

  #fail(error) {
    if (this.#closed) return
    this.#closed = true
    for (const pending of this.#pending.values()) pending.reject(error)
    this.#pending.clear()
    this.onNotification('client/fatal', { error })
    if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill('SIGTERM')
  }
}

function unattendedDecision(params) {
  const available = params.availableDecisions
  if (!Array.isArray(available)) return 'decline'
  if (available.includes('cancel')) return 'cancel'
  if (available.includes('decline')) return 'decline'
  throw new Error('Codex requested an approval with no unattended refusal option')
}

/** One Codex thread, kept alive across Harness tool-result round trips. */
export class CodexThread {
  #events = new AsyncQueue()
  #phases = new Map()
  #pendingTools = new Map()
  #turnId
  #active = false

  constructor(config) {
    this.config = config
    this.client = new AppServerClient({
      ...config,
      onNotification: (method, params) => this.#notification(method, params),
      onRequest: (method, params) => this.#serverRequest(method, params),
    })
  }

  get active() {
    return this.#active
  }

  get pendingToolCount() {
    return this.#pendingTools.size
  }

  async start({ model, system, tools, signal }) {
    await this.client.initialize()
    const response = await this.client.request('thread/start', {
      model,
      cwd: this.config.cwd,
      ephemeral: true,
      approvalPolicy: 'never',
      sandbox: 'read-only',
      baseInstructions: null,
      developerInstructions: [
        system,
        'Use only the dynamic tools supplied by DeepSeek Harness. Do not use Codex built-in shell, file, web, MCP, or subagent tools.',
        'Request at most one dynamic tool call at a time.',
      ].filter(Boolean).join('\n\n'),
      dynamicTools: tools.map(tool => ({
        type: 'function',
        name: tool.name,
        description: tool.description,
        inputSchema: tool.parameters,
      })),
    }, signal)
    this.threadId = response?.thread?.id
    if (typeof this.threadId !== 'string') throw new Error('Codex app-server did not return a thread id')
  }

  async beginTurn({ inputs, model, effort, signal }) {
    if (this.#active) throw new Error('Codex thread already has an active turn')
    this.#active = true
    const response = await this.client.request('turn/start', {
      threadId: this.threadId,
      input: inputs.map(text => ({ type: 'text', text, text_elements: [] })),
      model,
      effort: effort ?? null,
    }, signal)
    this.#turnId = response?.turn?.id
    if (typeof this.#turnId !== 'string') throw new Error('Codex app-server did not return a turn id')
  }

  resolveToolResults(messages) {
    let resolved = 0
    for (const message of messages) {
      for (const block of message.content) {
        if (block.type !== 'tool-result') continue
        const pending = this.#pendingTools.get(String(block.toolCallId))
        if (!pending) continue
        const text = renderContent(block.content)
        pending.resolve({
          contentItems: [{ type: 'inputText', text }],
          success: block.isError !== true,
        })
        this.#pendingTools.delete(String(block.toolCallId))
        resolved++
      }
    }
    return resolved
  }

  nextEvent(signal, timeoutMs) {
    return this.#events.shift(signal, timeoutMs)
  }

  interrupt() {
    if (!this.#active || !this.#turnId) return
    void this.client.request('turn/interrupt', {
      threadId: this.threadId,
      turnId: this.#turnId,
    }).catch(() => {})
  }

  markTurnComplete() {
    this.#active = false
    this.#turnId = undefined
  }

  async close() {
    const error = new Error('Codex thread closed before dynamic tool completion')
    for (const pending of this.#pendingTools.values()) pending.reject(error)
    this.#pendingTools.clear()
    this.#events.close(error)
    await this.client.close(this.config.disposeGraceMs)
  }

  #serverRequest(method, params) {
    switch (method) {
      case 'item/tool/call': {
        if (params.threadId !== this.threadId) throw new Error('Codex dynamic tool request used another thread')
        const callId = String(params.callId)
        if (this.#pendingTools.has(callId)) throw new Error(`Duplicate Codex dynamic tool call ${callId}`)
        const result = deferred()
        this.#pendingTools.set(callId, result)
        this.#events.push({ type: 'tool-call', callId, name: String(params.tool), arguments: params.arguments })
        return result.promise
      }
      case 'item/commandExecution/requestApproval':
      case 'item/fileChange/requestApproval':
        return { decision: unattendedDecision(params) }
      case 'item/permissions/requestApproval':
        return { permissions: {}, scope: 'turn' }
      case 'item/tool/requestUserInput':
        return { answers: {} }
      case 'mcpServer/elicitation/request':
        return { action: 'decline', content: null, _meta: null }
      default:
        throw new Error(`Unsupported Codex app-server request ${method}`)
    }
  }

  #notification(method, params) {
    if (method === 'client/fatal') {
      this.#events.close(params.error)
      return
    }
    if (params.threadId !== undefined && this.threadId !== undefined && params.threadId !== this.threadId) return
    if (method === 'item/started') {
      const item = params.item ?? {}
      if (item.type === 'agentMessage') this.#phases.set(String(item.id), item.phase)
      if (['commandExecution', 'fileChange', 'mcpToolCall', 'webSearch', 'collabAgentToolCall'].includes(item.type)) {
        const error = new Error(`Codex attempted forbidden built-in tool type ${item.type}`)
        this.#events.push({ type: 'error', error })
        this.interrupt()
      }
      return
    }
    if (method === 'item/agentMessage/delta') {
      const phase = this.#phases.get(String(params.itemId))
      if (phase !== 'commentary') this.#events.push({ type: 'text-delta', text: String(params.delta ?? '') })
      return
    }
    if (method === 'item/reasoning/summaryTextDelta') {
      this.#events.push({ type: 'reasoning-delta', text: String(params.delta ?? '') })
      return
    }
    if (method === 'thread/tokenUsage/updated') {
      this.#events.push({ type: 'usage', usage: params.tokenUsage?.last })
      return
    }
    if (method === 'turn/completed') {
      this.#events.push({ type: 'turn-completed', turn: params.turn })
      return
    }
    if (method === 'error') {
      this.#events.push({ type: 'error', error: new Error(String(params.error?.message ?? params.message ?? 'Codex error')) })
    }
  }
}

export async function queryModels(config, signal) {
  const client = new AppServerClient({
    ...config,
    onNotification: () => {},
    onRequest: (method, params) => {
      if (method.includes('requestApproval')) return { decision: unattendedDecision(params) }
      throw new Error(`Unexpected Codex request during model discovery: ${method}`)
    },
  })
  try {
    await client.initialize()
    const models = []
    let cursor = null
    do {
      const response = await client.request('model/list', { cursor, limit: 100, includeHidden: false }, signal)
      if (!Array.isArray(response?.data)) throw new Error('Codex model/list returned no model array')
      models.push(...response.data)
      cursor = response.nextCursor
    } while (typeof cursor === 'string' && cursor.length > 0)
    return models
  } finally {
    await client.close(config.disposeGraceMs)
  }
}

export function renderContent(content) {
  return content.map(block => {
    switch (block.type) {
      case 'text': return block.text
      case 'reasoning': return block.text
      case 'tool-call': return `[tool call ${block.name}: ${block.arguments}]`
      case 'tool-result': return renderContent(block.content)
      case 'image': return '[image attachment omitted by Codex subscription bridge]'
      default: return `[unsupported content block ${String(block.type)}]`
    }
  }).join('\n')
}
