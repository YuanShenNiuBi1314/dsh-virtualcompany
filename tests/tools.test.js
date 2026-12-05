/**
 * End-to-end tool tests against a fake Host surface.
 *
 * The fake ctx only implements what the plugin touches (tools.register), so a
 * green run proves the tool layer works without a running Harness.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, mkdir, writeFile } from 'node:fs/promises'
import nodeOs from 'node:os'
import nodePath from 'node:path'

import { registerTools } from '../lib/tools.js'

const PROVIDERS = ['deepseek', 'zhipu', 'bailian', 'minimax', 'minimax-plan']
const OFFLINE = {
  providers: Object.fromEntries(PROVIDERS.map(id => [id, { balance: {} }])),
}

const DOC = `# 跨境小家电品牌分析

## 背景
我们计划做一款面向欧洲市场的便携榨汁杯，预算有限。

## 竞品
- NutriBullet：品牌强，价格高
- 摩飞：国内品牌，性价比高

## 目标用户
25-35 岁上班族，注重便携与清洗。

## 技术
需要 TypeScript 前端 + 一个轻量服务端。

## 定价
目标 39 欧，试水期。
`

function fakeCtx() {
  const tools = new Map()
  return {
    tools,
    ctx: {
      tools: {
        register(definition) {
          tools.set(definition.name, definition)
          return () => tools.delete(definition.name)
        },
      },
    },
  }
}

async function withWorkspace(run) {
  const root = await mkdtemp(nodePath.join(nodeOs.tmpdir(), 'vc-test-'))
  const home = nodePath.join(root, 'home')
  const cwd = nodePath.join(root, 'work')
  await mkdir(home, { recursive: true })
  await mkdir(cwd, { recursive: true })
  await writeFile(nodePath.join(cwd, 'brief.md'), DOC, 'utf8')
  try {
    await run({ root, home, cwd })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

function executor(ctx, tools, name, cwd) {
  const tool = tools.get(name)
  assert.ok(tool, `tool ${name} is registered`)
  return args => tool.execute(args, { agent: { session: { header: { cwd } } } })
}

test('registers the full tool set', async () => {
  const { ctx, tools } = fakeCtx()
  registerTools(ctx, { home: nodeOs.tmpdir(), config: OFFLINE })
  const names = [...tools.keys()].sort()
  assert.deepEqual(names, [
    'virtualcompany_balance',
    'virtualcompany_clarify',
    'virtualcompany_experiments',
    'virtualcompany_intake',
    'virtualcompany_keys',
    'virtualcompany_meeting',
    'virtualcompany_memory',
    'virtualcompany_message',
    'virtualcompany_minimax',
    'virtualcompany_ocr_balance',
    'virtualcompany_run',
    'virtualcompany_schedule',
    'virtualcompany_status',
  ])
  for (const tool of tools.values()) {
    assert.equal(tool.output.schema.required[0], 'text')
    assert.equal(typeof tool.output.render, 'function')
    assert.ok(tool.parameters === undefined || typeof tool.parameters === 'object')
  }
})

test('intake → clarify → experiments → schedule → status', async () => {
  await withWorkspace(async ({ home, cwd }) => {
    const { ctx, tools } = fakeCtx()
    registerTools(ctx, { home, config: OFFLINE })
    const call = (name, args) => executor(ctx, tools, name, cwd)(args)

    const intake = await call('virtualcompany_intake', { path: 'brief.md' })
    assert.match(intake.text, /项目已创建/)
    assert.match(intake.text, /下一步/, 'intake explains the next step')
    assert.match(intake.text, /continuous/, 'asks the continuous-mode question once')
    const slug = /slug: ([^\s）)]+)/.exec(intake.text)?.[1]
    assert.ok(slug, 'intake reports the project slug')

    const status = await call('virtualcompany_status', {})
    assert.match(status.text, /跨境小家电品牌分析/)

    const clarify = await call('virtualcompany_clarify', { project: slug, skip: true })
    assert.match(clarify.text, /实验卡/)
    assert.match(clarify.text, /连续开发模式尚未授权/)

    const experiments = await call('virtualcompany_experiments', { project: slug })
    assert.match(experiments.text, /EXP-0/)

    const schedule = await call('virtualcompany_schedule', { project: slug })
    assert.match(schedule.text, /排班表/)
    assert.match(schedule.text, /候选（推荐/)
    assert.match(schedule.text, /脚手架：首次生成/)

    const projectDir = nodePath.join(home, 'projects', slug)
    const scheduleJson = JSON.parse(await readFile(nodePath.join(projectDir, 'schedule', 'schedule.json'), 'utf8'))
    assert.ok(scheduleJson.tasks.length >= 5)
    assert.ok(scheduleJson.blocks.length >= 3)
    for (const task of scheduleJson.tasks) {
      assert.equal(task.recommendations.length, 3, `${task.id} has three recommendations`)
      assert.deepEqual(task.recommendations.map(entry => entry.breakdown.rank), [0.8, 0.6, 0.4])
      const best = Math.max(...task.recommendations.map(entry => entry.score))
      assert.equal(task.chosen.score, best, `${task.id} picks the highest score`)
    }
    assert.ok(scheduleJson.waves.length >= 2, 'tasks are split into waves')
    assert.ok(scheduleJson.totals.costCny > 0)

    const scaffoldFiles = await readdir(nodePath.join(projectDir, 'scaffold'))
    assert.ok(scaffoldFiles.includes('package.json'))
    assert.ok(scaffoldFiles.includes('AGENTS.md'))

    // Re-scheduling reuses the scaffold instead of rewriting it.
    const again = await call('virtualcompany_schedule', { project: slug })
    assert.match(again.text, /脚手架：复用已有/)

    const after = await call('virtualcompany_status', { project: slug })
    assert.match(after.text, /ready/)

    // Continuous mode is refused until the user authorizes it.
    await assert.rejects(
      () => call('virtualcompany_run', { project: slug, mode: 'continuous' }),
      /连续开发模式需要先完成|没有授权/,
    )
  })
})

test('run fails honestly without a subagent service', async () => {
  await withWorkspace(async ({ home, cwd }) => {
    const { ctx, tools } = fakeCtx()
    registerTools(ctx, { home, config: OFFLINE })
    const call = (name, args) => executor(ctx, tools, name, cwd)(args)
    const intake = await call('virtualcompany_intake', { path: 'brief.md' })
    const slug = /slug: ([^\s）)]+)/.exec(intake.text)?.[1]
    assert.ok(slug)
    await call('virtualcompany_clarify', { project: slug, answers: JSON.stringify({ continuous: '是' }) })
    await call('virtualcompany_schedule', { project: slug })
    await call('virtualcompany_keys', { action: 'set', provider: 'deepseek', key: 'sk-test-offline' })
    await assert.rejects(
      () => call('virtualcompany_run', { project: slug }),
      /没有可用的子智能体服务/,
    )
  })
})

test('keys are stored masked and project lookup rejects unknown slugs', async () => {
  await withWorkspace(async ({ home, cwd }) => {
    const { ctx, tools } = fakeCtx()
    registerTools(ctx, { home, config: OFFLINE })
    const call = (name, args) => executor(ctx, tools, name, cwd)(args)

    const set = await call('virtualcompany_keys', { action: 'set', provider: 'deepseek', key: 'sk-abcdef1234567890' })
    assert.match(set.text, /已保存/)
    const list = await call('virtualcompany_keys', { action: 'list' })
    assert.match(list.text, /sk-abc…7890/)
    assert.doesNotMatch(list.text, /sk-abcdef1234567890/)

    await assert.rejects(() => call('virtualcompany_status', { project: 'nope' }), /not found|不存在/)
  })
})
