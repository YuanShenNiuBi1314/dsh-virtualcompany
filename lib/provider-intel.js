/**
 * Provider intelligence cards for virtualcompany v2.
 *
 * A card is a plain Markdown file under `<home>/virtualcompany-v2/providers/<id>.md`
 * that the owner / tools can read to learn what a provider offers (models,
 * pricing, gotchas, rate limits).  `refresh()` auto-creates a skeleton card
 * from the host `llm` service when a provider has none yet — the owner can
 * then enrich it from web research.
 */
import { promises as fs } from 'node:fs'
import { existsSync } from 'node:fs'
import path from 'node:path'

export function providersDir(home) {
  return path.join(home, 'virtualcompany-v2', 'providers')
}

function safeId(id) {
  return String(id ?? '').replace(/[^a-zA-Z0-9._-]/g, '_') || 'unknown'
}

export function cardFile(home, id) {
  return path.join(providersDir(home), `${safeId(id)}.md`)
}

export function createProviderIntel({ ctx, home, log = () => {} }) {
  function llm() {
    try {
      return typeof ctx?.get === 'function' ? ctx.get('llm') : undefined
    } catch {
      return undefined
    }
  }

  async function providers() {
    const service = llm()
    if (service === undefined || service === null || typeof service.listProviders !== 'function') return []
    try {
      const list = await service.listProviders()
      return Array.isArray(list) ? list : []
    } catch (error) {
      log(`[vcflow] listProviders failed: ${error instanceof Error ? error.message : String(error)}`)
      return []
    }
  }

  async function models(providerId) {
    const service = llm()
    if (service === undefined || service === null || typeof service.listModels !== 'function') return []
    try {
      const list = await service.listModels(providerId)
      return Array.isArray(list) ? list : []
    } catch (error) {
      log(`[vcflow] listModels failed: ${error instanceof Error ? error.message : String(error)}`)
      return []
    }
  }

  function idOf(provider) {
    return String(provider?.id ?? provider?.provider ?? provider?.name ?? '')
  }

  async function list() {
    const all = await providers()
    return all.map(provider => {
      const id = idOf(provider)
      return {
        id,
        name: provider?.name ?? id,
        hasCard: existsSync(cardFile(home, id)),
      }
    })
  }

  async function read(id) {
    const key = safeId(id)
    try {
      return { ok: true, id: key, markdown: await fs.readFile(cardFile(home, key), 'utf8') }
    } catch (error) {
      if (error?.code === 'ENOENT') return { ok: true, id: key, markdown: '' }
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  async function save(id, markdown) {
    const key = safeId(id)
    if (key === 'unknown') return { ok: false, error: '需要 provider id' }
    await fs.mkdir(providersDir(home), { recursive: true })
    await fs.writeFile(cardFile(home, key), String(markdown ?? ''), 'utf8')
    return { ok: true, id: key }
  }

  async function refresh() {
    const all = await providers()
    const written = []
    for (const provider of all) {
      const id = idOf(provider)
      if (id.length === 0) continue
      if (existsSync(cardFile(home, id))) continue
      const modelList = await models(id)
      const names = modelList.map(m => (typeof m === 'string' ? m : (m?.id ?? m?.name ?? JSON.stringify(m)))).join(', ')
      const text = [
        `# provider ${id}`,
        '',
        `- 显示名：${provider?.name ?? id}`,
        `- 模型（${modelList.length}）：${names || '（列表为空）'}`,
        '',
        '## 用法 / 余额 / 评测情报',
        '',
        '（自动生成骨架；可让负责人补充官方文档、限速、余额查询方式与已知问题。）',
        '',
      ].join('\n')
      await save(id, text)
      written.push(id)
    }
    return { ok: true, providers: all.length, written }
  }

  return { list, read, save, refresh, models }
}
