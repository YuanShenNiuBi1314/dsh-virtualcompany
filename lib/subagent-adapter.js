// virtualcompany —— 子智能体适配层
// 只做两件事：把排班表里选定的模型路由交给 Host，并在该路由跑不出结果时回落到父会话路由。
// 任务状态、日志和结果整合都归 conductor 管，这里不碰。

function cleanName(taskId) {
  const base = String(taskId ?? 'task').toLowerCase().replace(/[^a-z0-9-]/g, '-')
  // Host 要求子智能体名字在「你创建过的」范围内唯一；被中断/重试过的任务会复用 T001，
  // 所以每次都带一个短随机后缀，避免 "agent name is already used by another subagent"。
  const suffix = Math.random().toString(36).slice(2, 6)
  return `vc-${base}-${suffix}`.slice(0, 28)
}

function textOf(output) {
  if (!Array.isArray(output)) return ''
  return output
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

export function createSubagentAdapter({ ctx, agent, signal, log = () => {} }) {
  const service = typeof ctx.get === 'function' ? ctx.get('subagents') : ctx.get?.subagents

  return {
    provider: 'spawn',

    available() {
      return service !== null && service !== undefined && agent !== undefined && agent !== null
    },

    async start({ label, cwd, prompt, task, forwardModel = true }) {
      if (service === null || service === undefined) {
        throw new Error('subagents 服务不可用：当前 Host 没有注册子智能体服务')
      }
      if (agent === undefined || agent === null) {
        throw new Error('没有可用的父智能体：请在 DSH 会话里调用本工具，而不是在后台任务中')
      }
      const base = {
        provider: 'spawn',
        label,
        prompt: [{ type: 'text', text: prompt }],
        parent: agent,
        signal: signal ?? new AbortController().signal,
        delivery: 'caller',
        cwd,
      }

      let activation
      let forwarded = false
      if (forwardModel && task?.chosen !== undefined && task.chosen !== null) {
        try {
          activation = await service.startActivation({
            ...base,
            name: cleanName(task?.id),
            agentOptions: { provider: task.chosen.provider, model: task.chosen.model },
          })
          forwarded = true
        } catch (error) {
          log(`[virtualcompany] model route ${task.chosen.provider}/${task.chosen.model} rejected (${error instanceof Error ? error.message : String(error)}); retrying on the parent route`)
        }
      }
      if (activation === undefined) activation = await service.startActivation({ ...base, name: cleanName(task?.id) })
      if (!forwarded) return activation

      // 路由被接受、但子智能体一个字都没产出（例如该模型在本机不可用）时，回落到父会话路由再跑一次。
      const result = (async () => {
        const settled = await activation.result.catch(error => ({
          output: [{ type: 'text', text: `子智能体失败：${error instanceof Error ? error.message : String(error)}` }],
        }))
        if (textOf(settled?.output).trim() !== '') return settled
        log(`[virtualcompany] ${task.id} 在 ${task.chosen.provider}/${task.chosen.model} 上没有返回内容，回落到父会话路由重试一次`)
        if (typeof activation.dispose === 'function') await activation.dispose()
        const retried = await service.startActivation({ ...base, name: cleanName(task?.id) })
        return retried.result
      })()
      return { ...activation, result }
    },

    async interrupt(activation) {
      if (activation === undefined || activation === null) return
      if (typeof activation.dispose === 'function') await activation.dispose()
    },
  }
}
