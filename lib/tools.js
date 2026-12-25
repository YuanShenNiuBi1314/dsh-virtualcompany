/**
 * Model-facing tools for v2: workflow authoring + running through the Rust interpreter.
 */
import { resolveBinary } from './interpreter.js'
import { listWorkflows, readWorkflowGraph, validateSource, writeWorkflow } from './workflows.js'

const OUTPUT = {
  schema: { type: 'object', additionalProperties: false, required: ['text'], properties: { text: { type: 'string' } } },
  render: (_args, value) => [{ type: 'text', text: value.text }],
}

function toParameterSchema(parameters) {
  const properties = {}
  const required = []
  for (const [key, spec] of Object.entries(parameters ?? {})) {
    const { required: isRequired, ...rest } = spec
    properties[key] = rest
    if (isRequired === true) required.push(key)
  }
  return { type: 'object', properties, required, additionalProperties: false }
}

export function registerTools(ctx, { home, manager, owner, clarify = null, quota = null, providerIntel = null, messages = null, log = () => {} }) {
  function add(def) {
    const definition = { ...def, parameters: toParameterSchema(def.parameters), output: OUTPUT }
    const register = () => ctx.tools.register(definition)
    if (typeof ctx.effect === 'function') ctx.effect(register)
    else register()
  }

  add({
    name: 'virtualcompany_v2_status',
    description: 'Show the current v2 workflow run (node states, outputs, events) and the workflow files available on disk.',
    parameters: {},
    async execute() {
      const snap = manager.snapshot()
      const workflows = await listWorkflows(home)
      const state = snap.state
      const nodes = Array.isArray(state?.nodes) ? state.nodes : []
      const lines = []
      lines.push(snap.runId === null ? '当前没有运行中的流程。' : `流程 ${snap.name ?? snap.file} · ${snap.running ? '运行中' : '已结束'} · run ${snap.runId}`)
      const fmtTime = (value) => {
        if (typeof value !== 'number' || !Number.isFinite(value)) return ''
        try { return new Date(value).toISOString() } catch { return '' }
      }
      const started = fmtTime(snap.startedAt)
      const finished = fmtTime(snap.finishedAt)
      if (started.length > 0) lines.push(`开始：${started}${finished.length === 0 ? '' : ` 结束：${finished} ${snap.endReason ?? ''}`}`)
      if (nodes.length > 0) {
        lines.push('')
        lines.push('节点：')
        for (const node of nodes) {
          const extra = node.error ? ` · ${node.error}` : node.output ? ` · ${String(node.output).slice(0, 120).replace(/\n/g, ' ')}` : ''
          lines.push(`- ${node.id} [${node.status}]${extra}`)
        }
      }
      lines.push('')
      lines.push(`可用流程（${workflows.length}）：${workflows.map(w => w.name).join('、') || '（空）'}`)
      lines.push(`解释器：${resolveBinary() !== null ? '已就绪' : '缺失 bin/vcflow'}`)
      return { text: lines.join('\n') }
    },
  })

  add({
    name: 'virtualcompany_v2_workflow',
    description: 'Read, write, list or validate a vcflow workflow file (.vcwf). Writing validates first and saves to <home>/virtualcompany-v2/workflows.',
    parameters: {
      action: { type: 'string', description: 'One of: list, read, write, validate, graph.', enum: ['list', 'read', 'write', 'validate', 'graph'], required: true },
      name: { type: 'string', description: 'Workflow file name (with or without .vcwf). Required for read/graph/write.' },
      source: { type: 'string', description: 'Workflow source text. Required for write/validate.' },
      cwd: { type: 'string', description: 'Optional cwd recorded next to the workflow.' },
    },
    async execute(args) {
      const action = String(args.action ?? 'list')
      if (action === 'list') {
        const items = await listWorkflows(home)
        return { text: items.length === 0 ? '没有流程文件。' : items.map(w => `${w.name} (${w.bytes} bytes, ${(typeof w.updatedAt === 'number' ? new Date(w.updatedAt).toISOString() : String(w.updatedAt ?? ''))})`).join('\n') }
      }
      if (action === 'validate') {
        const result = await validateSource(home, String(args.source ?? ''))
        return { text: result.ok ? `通过：${JSON.stringify(result.graph)}` : `语法错误：${result.error}` }
      }
      if (action === 'write') {
        const parsed = await validateSource(home, String(args.source ?? ''))
        if (!parsed.ok) return { text: `语法错误，未保存：${parsed.error}` }
        const saved = await writeWorkflow(home, String(args.name ?? ''), String(args.source ?? ''))
        return { text: saved.ok ? `已保存 ${saved.name}\n${JSON.stringify(parsed.graph)}` : saved.error }
      }
      if (action === 'read' || action === 'graph') {
        const result = await readWorkflowGraph(home, String(args.name ?? ''))
        if (!result.ok) return { text: result.error }
        return { text: action === 'read' ? result.source : JSON.stringify(result.graph, null, 2) }
      }
      return { text: `未知 action：${action}` }
    },
  })

  add({
    name: 'virtualcompany_v2_run',
    description: 'Run a saved vcflow workflow. Each node is executed by a real DSH subagent via the host subagents service. Returns immediately; use virtualcompany_v2_status to watch progress.',
    parameters: {
      name: { type: 'string', description: 'Workflow file name (with or without .vcwf).', required: true },
      cwd: { type: 'string', description: 'Working directory for node subagents.' },
      maxConcurrency: { type: 'number', description: 'Max concurrent nodes (default from workflow, usually 8).' },
      inputs: { type: 'object', description: 'Workflow inputs as a flat { key: value } map.', additionalProperties: { type: 'string' } },
    },
    async execute(args) {
      const result = await manager.start({
        file: String(args.name ?? ''),
        cwd: typeof args.cwd === 'string' && args.cwd.length > 0 ? args.cwd : undefined,
        inputs: args.inputs ?? {},
        maxConcurrency: typeof args.maxConcurrency === 'number' ? args.maxConcurrency : undefined,
      })
      if (!result.ok) return { text: `启动失败：${result.error}` }
      const snap = result.snapshot
      return { text: `已启动 ${snap.name} · run ${snap.runId} · ${Array.isArray(snap.state?.nodes) ? snap.state.nodes.length : '?'} 个节点` }
    },
  })

  add({
    name: 'virtualcompany_v2_models',
    description: 'List the LLM providers and models the DSH host can route subagents to. Includes visible providers, each provider\'s models, and configurable (OpenAI-compatible, e.g. Ollama / llama.cpp) provider types.',
    parameters: {
      provider: { type: 'string', description: 'Optional provider id to list models for.' },
      settingsNs: { type: 'string', description: 'Optional settings namespace to describe (e.g. llm-pi-ai).' },
      register: {
        type: 'object',
        description: 'Register an OpenAI-compatible provider in DSH settings (e.g. Ollama / llama.cpp). Shape: { id, displayName, baseURL, models: [{ id, name?, contextWindow?, maxTokens? }] }.',
        additionalProperties: true,
      },
      allowModels: {
        type: 'array',
        description: 'Enable child-subagent model selection for fresh top-level sessions: list of routes, either "provider/model" strings or { provider, model } objects.',
        items: { type: 'string' },
      },
    },
    async execute(args) {
      const llm = typeof ctx?.get === 'function' ? ctx.get('llm') : undefined
      if (llm === undefined || llm === null) return { text: '宿主没有 llm 服务' }
      const lines = []
      try {
        const providers = typeof llm.listProviders === 'function' ? await llm.listProviders() : []
        const wanted = typeof args.provider === 'string' ? args.provider : ''
        lines.push(`providers (${providers.length}):`)
        for (const item of providers) {
          if (wanted.length > 0 && item.provider !== wanted && item.id !== wanted && item.name !== wanted) continue
          lines.push(`- ${item.id ?? item.provider} | ${item.name ?? ''}`)
        }
      } catch (error) {
        lines.push(`listProviders failed: ${error instanceof Error ? error.message : String(error)}`)
      }
      const wanted = typeof args.provider === 'string' && args.provider.length > 0 ? args.provider : ''
      if (wanted.length > 0 && typeof llm.listModels === 'function') {
        try {
          const models = await llm.listModels(wanted)
          lines.push('')
          lines.push(`models for ${wanted} (${models.length}):`)
          for (const model of models) lines.push(`- ${JSON.stringify(model)}`)
        } catch (error) {
          lines.push(`listModels failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      if (typeof args.provider === 'string' && args.provider === 'configurable') {
        try {
          const cfg = typeof llm.listConfigurableProviders === 'function' ? await llm.listConfigurableProviders() : []
          lines.push('')
          lines.push(`configurable providers (${cfg.length}):`)
          lines.push(JSON.stringify(cfg))
        } catch (error) {
          lines.push(`listConfigurableProviders failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      if (args.register !== null && typeof args.register === 'object') {
        const settings = typeof ctx?.get === 'function' ? ctx.get('settings') : undefined
        const spec = args.register
        const id = typeof spec.id === 'string' ? spec.id : ''
        if (settings === undefined || settings === null) lines.push('宿主没有 settings 服务，无法注册 provider')
        else if (id.length === 0) lines.push('register 需要 id')
        else {
          try {
            const cfg = {
              displayName: typeof spec.displayName === 'string' ? spec.displayName : id,
              api: typeof spec.api === 'string' ? spec.api : 'openai-completions',
              baseURL: typeof spec.baseURL === 'string' ? spec.baseURL : 'http://127.0.0.1:11434/v1',
              apiKeyEnv: typeof spec.apiKeyEnv === 'string' && spec.apiKeyEnv.length > 0
                ? spec.apiKeyEnv
                : `${id.toUpperCase()}_API_KEY`,
              models: Array.isArray(spec.models)
                ? spec.models.map((m) => (typeof m === 'string'
                    ? { id: m, name: m }
                    : {
                        id: m.id,
                        ...(typeof m.name === 'string' ? { name: m.name } : {}),
                        ...(typeof m.contextWindow === 'number' ? { contextWindow: m.contextWindow } : {}),
                        ...(typeof m.maxTokens === 'number' ? { maxTokens: m.maxTokens } : {}),
                      }))
                : [],
            }
            await settings.update('llm-pi-ai', { providers: { [id]: cfg } })
            const credentials = typeof ctx?.get === 'function' ? ctx.get('credentials') : undefined
            const key = typeof spec.apiKey === 'string' && spec.apiKey.length > 0 ? spec.apiKey : 'local'
            if (credentials !== undefined && credentials !== null && typeof credentials.set === 'function') {
              await credentials.set(cfg.apiKeyEnv, key)
              lines.push(`已写入凭据 ${cfg.apiKeyEnv}`)
            } else {
              lines.push(`宿主没有 credentials 服务，请在环境变量 ${cfg.apiKeyEnv} 配置任意非空值`)
            }
            lines.push(`已注册 provider ${id} → ${cfg.baseURL}（${cfg.models.length} 个模型，apiKeyEnv=${cfg.apiKeyEnv}）`)
          } catch (error) {
            lines.push(`注册失败：${error instanceof Error ? error.message : String(error)}`)
          }
        }
      }
      if (Array.isArray(args.allowModels) && args.allowModels.length > 0) {
        const settings = typeof ctx?.get === 'function' ? ctx.get('settings') : undefined
        if (settings === undefined || settings === null) lines.push('宿主没有 settings 服务，无法设置子代理模型选择策略')
        else {
          try {
            const routes = []
            for (const item of args.allowModels) {
              if (typeof item === 'string' && item.includes('/')) {
                const at = item.indexOf('/')
                routes.push({ provider: item.slice(0, at), model: item.slice(at + 1) })
              } else if (item !== null && typeof item === 'object' && typeof item.provider === 'string' && typeof item.model === 'string') {
                routes.push({ provider: item.provider, model: item.model })
              }
            }
            if (routes.length === 0) lines.push('allowModels 里没有可用的 provider/model 路由')
            else {
              const res = await settings.update('subagent-model-selection-settings', { enabled: true, allowedModels: routes })
              lines.push(`已允许子代理选择模型：${routes.map(r => r.provider + '/' + r.model).join(', ')} (${JSON.stringify(res ?? {})})`)
            }
          } catch (error) {
            lines.push(`设置子代理模型策略失败：${error instanceof Error ? error.message : String(error)}`)
          }
        }
      }
      if (typeof args.settingsNs === 'string' && args.settingsNs.length > 0) {
        const settings = typeof ctx?.get === 'function' ? ctx.get('settings') : undefined
        if (settings !== undefined && settings !== null) {
          try {
            const list = typeof settings.describe === 'function' ? await settings.describe({}) : []
            const picked = Array.isArray(list) ? list.filter(d => d && (d.ns === args.settingsNs || d.namespace === args.settingsNs)) : list
            lines.push('')
            lines.push(`settings[${args.settingsNs}]:`)
            lines.push(JSON.stringify(picked))
          } catch (error) {
            lines.push(`settings.describe failed: ${error instanceof Error ? error.message : String(error)}`)
          }
        } else {
          lines.push('宿主没有 settings 服务')
        }
      }
      return { text: lines.join('\n') }
    },
  })

  add({
    name: 'virtualcompany_v2_owner',
    description: 'The company owner: a real DSH session created with the ptc preset (falls back to standard), used as a continuous conversation. Actions: status, start, say (send a message, optionally wait), read (history).',
    parameters: {
      action: { type: 'string', description: 'status | start | say | read', enum: ['status', 'start', 'say', 'read'], required: true },
      text: { type: 'string', description: 'Message for action=say.' },
      cwd: { type: 'string', description: 'Working directory for action=start.' },
      waitMs: { type: 'number', description: 'Wait up to this many ms for a reply after say.' },
    },
    async execute(args) {
      if (!owner) return { text: 'owner manager 未初始化' }
      const action = String(args.action ?? 'status')
      if (action === 'status') return { text: JSON.stringify(await owner.status(), null, 2) }
      if (action === 'start') return { text: JSON.stringify(await owner.ensure({ cwd: typeof args.cwd === 'string' ? args.cwd : undefined }), null, 2) }
      if (action === 'read') return { text: JSON.stringify(await owner.readHistory(80), null, 2) }
      if (action === 'say') {
        const sent = await owner.send(String(args.text ?? ''))
        const lines = [`已发送到负责人会话 ${sent.sessionId}`]
        if (typeof args.waitMs === 'number' && args.waitMs > 0) {
          const waited = await owner.waitFor({ afterSeq: sent.beforeSeq, timeoutMs: args.waitMs })
          lines.push(`状态：${waited.reason}（running=${waited.running}）`)
          for (const m of waited.messages) lines.push(`[${m.role}] ${m.text}`)
          for (const item of await owner.readHistory(20).then(h => h.messages.slice(-8))) {
            if (!waited.messages.some(m => m.seq === item.seq)) lines.push(`[${item.role}] ${item.text}`)
          }
        }
        return { text: lines.join('\n') }
      }
      return { text: `未知 action：${action}` }
    },
  })

  add({
    name: 'virtualcompany_v2_control',
    description: 'Control the running vcflow: pause, resume, skip/retry/kill a node, inject a message into a running node subagent, or change node attrs / inputs.',
    parameters: {
      op: { type: 'string', description: 'pause | resume | skip | retry | kill | inject | setNode | setInput', enum: ['pause', 'resume', 'skip', 'retry', 'kill', 'inject', 'setNode', 'setInput'], required: true },
      node: { type: 'string', description: 'Node id for skip/retry/kill/inject/setNode.' },
      text: { type: 'string', description: 'Message text for inject.' },
      attrs: { type: 'object', description: 'Attr map for setNode.', additionalProperties: { oneOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }] } },
      name: { type: 'string', description: 'Input name for setInput.' },
      value: { type: 'string', description: 'Input value for setInput.' },
    },
    async execute(args) {
      const cmd = { op: args.op }
      if (args.node !== undefined) cmd.node = args.node
      if (args.text !== undefined) cmd.text = args.text
      if (args.attrs !== undefined) cmd.attrs = args.attrs
      if (args.name !== undefined) cmd.name = args.name
      if (args.value !== undefined) cmd.value = args.value
      const result = await manager.control(cmd)
      return { text: result.ok ? `已发送 ${args.op}` : `失败：${result.error}` }
    },
  })

  function roundText(round) {
    if (!round) return '（没有这轮澄清）'
    const lines = [`澄清 ${round.id} · ${round.title} · 状态 ${round.status}`]
    if (round.context) lines.push(round.context)
    for (const q of round.questions) {
      lines.push(`问题 ${q.id}：${q.text}${q.hint ? `（${q.hint}）` : ''}`)
      for (const o of q.options) {
        const mark = round.answers[q.id] && round.answers[q.id].optionId === o.id ? ' ← 已选' : ''
        lines.push(`  - ${o.id} ${o.label}${o.recommended ? ' ★推荐' : ''}${o.detail ? ` — ${o.detail}` : ''}${mark}`)
      }
      const a = round.answers[q.id]
      if (a) lines.push(`  = 回答：${a.custom && a.custom.length > 0 ? a.custom : (a.optionId ?? '')}`)
    }
    return lines.join('\n')
  }

  add({
    name: 'virtualcompany_v2_clarify',
    description: 'Ask the user to decide between concrete options. The clarification round is shown as a choice card in the panel; the user can pick, edit option text via right click, ask for an explanation, or approve all recommended options at once. Actions: ask, list, wait, close.',
    parameters: {
      action: { type: 'string', description: 'ask | list | wait | close', enum: ['ask', 'list', 'wait', 'close'], required: true },
      title: { type: 'string', description: 'Short title of the decision needed (ask).' },
      context: { type: 'string', description: 'Optional background shown above the questions (ask).' },
      questions: {
        type: 'array',
        description: 'Questions for ask: [{ id?, text, hint?, options: [{ id?, label, detail?, recommended? }] }]',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            text: { type: 'string' },
            hint: { type: 'string' },
            options: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  label: { type: 'string' },
                  detail: { type: 'string' },
                  recommended: { type: 'boolean' },
                },
                required: ['label'],
              },
            },
          },
          required: ['text'],
        },
      },
      roundId: { type: 'string', description: 'Round id for wait / close.' },
      waitMs: { type: 'number', description: 'Ask/wait: wait up to this many ms for the user to answer.' },
    },
    async execute(args) {
      if (!clarify) return { text: 'clarify store 未初始化' }
      const action = String(args.action ?? 'list')
      const waitFor = async (roundId, waitMs) => {
        if (typeof waitMs !== 'number' || waitMs <= 0) return clarify.readRound(roundId)
        const deadline = Date.now() + Math.min(waitMs, 10 * 60 * 1000)
        let round = await clarify.readRound(roundId)
        while (round && round.status === 'open' && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 500))
          round = await clarify.readRound(roundId)
        }
        return round
      }
      if (action === 'ask') {
        try {
          const round = await clarify.ask({ title: args.title, context: args.context, questions: args.questions })
          let current = round
          if (typeof args.waitMs === 'number' && args.waitMs > 0) current = await waitFor(round.id, args.waitMs)
          return { text: `已把澄清框放到面板（${round.id}）。\n${roundText(current)}` }
        } catch (error) {
          return { text: `创建澄清失败：${error instanceof Error ? error.message : String(error)}` }
        }
      }
      if (action === 'list') {
        const all = await clarify.list()
        const open = all.rounds.filter((r) => r.status === 'open')
        if (open.length === 0) return { text: '当前没有待回答的澄清。' }
        return { text: open.map((r) => roundText(r)).join('\n\n') }
      }
      if (action === 'wait') {
        const roundId = String(args.roundId ?? '')
        if (roundId.length === 0) return { text: 'wait 需要 roundId' }
        const current = await waitFor(roundId, typeof args.waitMs === 'number' ? args.waitMs : 60000)
        return { text: roundText(current) }
      }
      if (action === 'close') {
        const roundId = String(args.roundId ?? '')
        if (roundId.length === 0) return { text: 'close 需要 roundId' }
        const result = await clarify.close({ roundId })
        return { text: result.ok ? `已关闭 ${roundId}` : `失败：${result.error}` }
      }
      return { text: `未知 action：${action}` }
    },
  })

  const quotaText = (info) => {
    if (info === null || typeof info !== 'object' || info.ok === false) return `配额查询失败：${info?.error ?? 'unknown'}`
    const lines = []
    const budget = info.weeklyBudgetCny > 0 ? `¥${info.weeklyBudgetCny}` : '未设置（不限额）'
    lines.push(`本周（${info.weekKey}）预算：${budget} · 已用：¥${info.spentCny ?? 0}`)
    if (info.remainingCny !== null && info.remainingCny !== undefined) lines.push(`剩余：¥${info.remainingCny}（${info.usedPct ?? 0}%）`)
    lines.push(info.exhausted ? '状态：已超预算，流程启动会被拒绝' : '状态：正常')
    const entries = Array.isArray(info.entries) ? info.entries : []
    if (entries.length > 0) {
      lines.push('')
      lines.push('最近记账：')
      for (const e of entries.slice(-8)) {
        lines.push(`- ${e.node || '-'} ${e.provider || '?'}/${e.model || '?'} in=${e.tokensIn ?? 0}${e.tokensEstimated ? '≈' : ''} out=${e.tokensOut ?? 0} · ¥${e.cny ?? 0}${e.priced === false ? '（未知单价）' : ''}`)
      }
    }
    return lines.join('\n')
  }

  add({
    name: 'virtualcompany_v2_quota',
    description: 'Weekly budget and usage ledger for the virtual company: show spent/remaining CNY, set the weekly budget, reset the ledger, or override model prices (CNY per 1M tokens, 80% cache-hit / 20% miss mix).',
    parameters: {
      action: { type: 'string', description: 'status | set | reset', enum: ['status', 'set', 'reset'], required: true },
      weeklyBudgetCny: { type: 'number', description: 'New weekly budget in CNY (action=set; 0 = unlimited).' },
      prices: { type: 'object', description: 'Price overrides, keyed by "provider/model" / model / provider: { in, out, cacheIn } CNY per 1M tokens.', additionalProperties: true },
    },
    async execute(args) {
      if (!quota) return { text: 'quota store 未初始化' }
      const action = String(args.action ?? 'status')
      if (action === 'reset') return { text: quotaText(await quota.resetSpent()) }
      if (action === 'set') {
        if (args.prices !== undefined && args.prices !== null) {
          const result = await quota.setPrices(args.prices)
          if (!result.ok) return { text: `设置单价失败：${result.error}` }
        }
        if (typeof args.weeklyBudgetCny === 'number') {
          const result = await quota.setBudget(args.weeklyBudgetCny)
          if (!result.ok) return { text: `设置预算失败：${result.error}` }
          return { text: quotaText(result) }
        }
      }
      return { text: quotaText(await quota.status()) }
    },
  })

  add({
    name: 'virtualcompany_v2_provider',
    description: 'Provider intelligence cards: list providers known to the host, refresh auto-generated cards (models list), read/save a Markdown card with usage/balance/pricing intel, or list a provider\'s models.',
    parameters: {
      action: { type: 'string', description: 'list | refresh | read | save | models', enum: ['list', 'refresh', 'read', 'save', 'models'], required: true },
      id: { type: 'string', description: 'Provider id (for read/save/models).' },
      markdown: { type: 'string', description: 'Card content (for save).' },
    },
    async execute(args) {
      if (!providerIntel) return { text: 'provider intel 未初始化' }
      const action = String(args.action ?? 'list')
      if (action === 'refresh') {
        const result = await providerIntel.refresh()
        return { text: `已刷新 ${result.providers} 个 provider，新建卡片：${result.written.join('、') || '（无）'}` }
      }
      if (action === 'read') {
        const result = await providerIntel.read(String(args.id ?? ''))
        if (!result.ok) return { text: `读取失败：${result.error}` }
        return { text: result.markdown.length === 0 ? `provider ${result.id} 还没有情报卡` : result.markdown }
      }
      if (action === 'save') {
        const result = await providerIntel.save(String(args.id ?? ''), String(args.markdown ?? ''))
        return { text: result.ok ? `已保存 provider ${result.id} 的情报卡` : `保存失败：${result.error}` }
      }
      if (action === 'models') {
        const list = await providerIntel.models(String(args.id ?? ''))
        return { text: list.length === 0 ? '（该 provider 没有返回模型）' : list.map(m => (typeof m === 'string' ? m : (m?.id ?? m?.name ?? JSON.stringify(m)))).join('\n') }
      }
      const list = await providerIntel.list()
      if (list.length === 0) return { text: '宿主没有返回任何 provider（llm 服务不可用？）' }
      return { text: list.map(p => `- ${p.id}${p.name && p.name !== p.id ? `（${p.name}）` : ''} · ${p.hasCard ? '有情报卡' : '无情报卡'}`).join('\n') }
    },
  })

  add({
    name: 'virtualcompany_v2_message',
    description: 'Send a message inside the company: to a running workflow node (native subagent message through the DSH host) or to the user as a direct message shown in the panel. Also lists or marks read the user direct messages.',
    parameters: {
      action: { type: 'string', description: 'send | list | read', enum: ['send', 'list', 'read'], required: true },
      to: { type: 'string', description: "Target: 'user' for a direct message to the user, or a running node id." },
      text: { type: 'string', description: 'Message text (send).' },
      from: { type: 'string', description: 'Optional sender label (send).' },
      runId: { type: 'string', description: 'Optional run id guard.' },
    },
    async execute(args) {
      if (!messages) return { text: 'message store 未初始化' }
      const action = String(args.action ?? 'list')
      if (action === 'read') {
        const changed = messages.markRead()
        return { text: `已把 ${changed} 条消息标为已读` }
      }
      if (action === 'send') {
        const to = String(args.to ?? 'user').trim() || 'user'
        const text = String(args.text ?? '').trim()
        if (text.length === 0) return { text: '消息内容为空' }
        const from = String(args.from ?? 'agent')
        const runId = typeof args.runId === 'string' ? args.runId : undefined
        if (to === 'user') {
          const message = messages.add({ from, to: 'user', text, runId })
          return { text: `已发送给用户（${message.id}）：${text}` }
        }
        const result = await manager.sendToNode(to, text, runId)
        if (!result.ok) return { text: `发送给节点 ${to} 失败：${result.error}` }
        messages.add({ from, to, text, runId })
        return { text: `已发送给节点 ${to}（attempt ${result.attempt}）` }
      }
      const list = messages.list(100)
      if (list.length === 0) return { text: '没有消息。' }
      return { text: list.map(m => `[${new Date(m.at).toISOString()}] ${m.from} → ${m.to}: ${m.text}`).join('\n') }
    },
  })
}
