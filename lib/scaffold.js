/**
 * Engineering scaffold. Generated once per project (and reused by every
 * subagent afterwards) so 128 parallel workers share one shape: same logger,
 * same task contract, same verification command.
 *
 * Reuse rule: <project>/scaffold/.scaffold.json stores the content hash. If the
 * hash matches and every required file exists, the scaffold is left untouched.
 */

import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import nodePath from 'node:path'
import { ensureDir, sha256, writeFileSafe, readJson, writeJson, nowIso } from './util.js'

export const SCAFFOLD_VERSION = 1

const FILES = {
  'package.json': JSON.stringify({
    name: 'vc-workspace',
    private: true,
    type: 'module',
    engines: { node: '>=22' },
    scripts: {
      test: 'node --test --experimental-strip-types tests/*.test.ts',
      typecheck: 'tsc --noEmit',
      verify: 'npm run typecheck && npm test',
      log: 'node scripts/log.mjs',
      task: 'node scripts/task.mjs',
    },
    devDependencies: {
      typescript: '^5.6.0',
    },
  }, null, 2) + '\n',

  'tsconfig.json': JSON.stringify({
    compilerOptions: {
      target: 'ES2022',
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      strict: true,
      noUncheckedIndexedAccess: true,
      exactOptionalPropertyTypes: true,
      noEmit: true,
      allowImportingTsExtensions: true,
      skipLibCheck: true,
      types: ['node'],
    },
    include: ['src/**/*.ts', 'tests/**/*.ts', 'scripts/**/*.mjs'],
  }, null, 2) + '\n',

  '.gitignore': [
    'node_modules/', '.env', '*.log', 'logs/*.jsonl', 'coverage/', '.DS_Store', 'dist/',
  ].join('\n') + '\n',

  '.editorconfig': [
    'root = true', '', '[*]', 'charset = utf-8', 'end_of_line = lf', 'indent_style = space',
    'indent_size = 2', 'insert_final_newline = true', 'trim_trailing_whitespace = true', '',
  ].join('\n'),

  '.env.example': [
    '# Provider keys — copy to .env, never commit.',
    'DEEPSEEK_API_KEY=',
    'ZHIPU_API_KEY=',
    'DASHSCOPE_API_KEY=',
    'MINIMAX_API_KEY=',
    'MINIMAX_PLAN_API_KEY=',
  ].join('\n') + '\n',

  'README.md': [
    '# vc-workspace', '',
    'Virtual Company 工程脚手架。所有子智能体共用这一套约定：', '',
    '- 只改自己任务声明的文件，绝不改别人的文件；',
    '- 每完成一步往 `logs/<taskId>.jsonl` 追加一行（用 `npm run task`）；',
    '- 提交前跑 `npm run verify`；',
    '- 结论写进 `docs/tasks/<taskId>.md`，不要只写在聊天里。', '',
    '## 命令', '', '```bash', 'npm run verify      # typecheck + test', 'npm run task -- --task T001 --event done --tokens 8123',
    'npm run log -- --event checkpoint --note "大节点复盘"', '```', '',
  ].join('\n'),

  'AGENTS.md': [
    '# 子智能体契约', '',
    '1. 你只负责分派给你的 taskId；其他文件只读。',
    '2. 开始前读 `docs/tasks/<taskId>.md`，没有就自己建。',
    '3. 每完成一个可验证步骤，执行一次：',
    '   `node scripts/task.mjs --task <taskId> --event progress --note "<一句话>" --tokens <本次消耗>`',
    '4. 结束前必须给出：结论、证据（链接或文件路径）、置信度、未解决问题。',
    '5. 不修改 `schedule/`、`logs/events.jsonl`、其他任务的 worktree。',
    '6. 遇到 429 或余额不足：记录事件后停下，不要重试超过 3 次。',
    '',
  ].join('\n'),

  'src/index.ts': [
    '/** 入口：子智能体在这里实现任务逻辑。 */',
    'export function run(): string {',
    "  return 'ok'",
    '}',
    '',
    "if (process.argv[1]?.endsWith('index.ts')) {",
    '  console.log(run())',
    '}',
    '',
  ].join('\n'),

  'src/log.ts': [
    "import { appendFile } from 'node:fs/promises'",
    '',
    'export interface LogLine {',
    '  at: string',
    '  task: string',
    '  agent: string',
    '  event: string',
    '  note?: string',
    '  tokens?: number',
    '  data?: Record<string, unknown>',
    '}',
    '',
    'export async function appendLog(file: string, line: LogLine): Promise<void> {',
    "  await appendFile(file, `${JSON.stringify(line)}\\n`, 'utf8')",
    '}',
    '',
  ].join('\n'),

  'src/lib/assert.ts': [
    'export function assert(condition: unknown, message: string): asserts condition {',
    '  if (!condition) throw new Error(message)',
    '}',
    '',
  ].join('\n'),

  'tests/smoke.test.ts': [
    "import test from 'node:test'",
    "import assert from 'node:assert/strict'",
    "import { run } from '../src/index.ts'",
    '',
    "test('smoke', () => {",
    "  assert.equal(run(), 'ok')",
    '})',
    '',
  ].join('\n'),

  'scripts/task.mjs': [
    '#!/usr/bin/env node',
    "import { appendFile, mkdir } from 'node:fs/promises'",
    "import nodePath from 'node:path'",
    '',
    'const args = process.argv.slice(2)',
    'const flag = name => {',
    '  const index = args.indexOf(`--${name}`)',
    '  return index === -1 ? undefined : args[index + 1]',
    '}',
    'const task = flag("task") ?? process.env.VC_TASK_ID',
    "if (!task) { console.error('missing --task'); process.exit(2) }",
    'const line = {',
    '  at: new Date().toISOString(),',
    '  task,',
    '  agent: process.env.VC_AGENT ?? "subagent",',
    '  event: flag("event") ?? "progress",',
    '  note: flag("note"),',
    '  tokens: Number(flag("tokens") ?? 0),',
    '}',
    "const file = nodePath.join('logs', `${task}.jsonl`)",
    "await mkdir('logs', { recursive: true })",
    'await appendFile(file, `${JSON.stringify(line)}\\n`, "utf8")',
    'console.log(`logged ${line.event} -> ${file}`)',
    '',
  ].join('\n'),

  'scripts/log.mjs': [
    '#!/usr/bin/env node',
    "import { appendFile, mkdir } from 'node:fs/promises'",
    "import nodePath from 'node:path'",
    '',
    'const args = process.argv.slice(2)',
    'const flag = name => {',
    '  const index = args.indexOf(`--${name}`)',
    '  return index === -1 ? undefined : args[index + 1]',
    '}',
    'const line = { at: new Date().toISOString(), event: flag("event") ?? "note", note: flag("note"), data: flag("data") }',
    "await mkdir('logs', { recursive: true })",
    'await appendFile(nodePath.join("logs", "events.jsonl"), `${JSON.stringify(line)}\\n`, "utf8")',
    'console.log("logged")',
    '',
  ].join('\n'),

  '.github/workflows/verify.yml': [
    'name: verify',
    'on: [push, pull_request]',
    'jobs:',
    '  verify:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - uses: actions/checkout@v4',
    '      - uses: actions/setup-node@v4',
    '        with:',
    "          node-version: '22'",
    '      - run: npm run typecheck',
    '      - run: npm test',
    '',
  ].join('\n'),

  'docs/tasks/.gitkeep': '',
  'logs/.gitkeep': '',
}

/** All scaffold files, keyed by relative path. */
export function scaffoldFiles() {
  return { ...FILES }
}

export function scaffoldHash(files = scaffoldFiles()) {
  const digest = Object.keys(files).sort().map(key => `${key}\u0000${files[key]}`).join('\u0001')
  return sha256(digest)
}

/**
 * Materialize the scaffold. Returns {dir, hash, created, reused, files}.
 * @param {string} dir scaffold root
 * @param {{force?:boolean}} options
 */
export async function ensureScaffold(dir, { force = false } = {}) {
  const files = scaffoldFiles()
  const hash = scaffoldHash(files)
  const stampPath = nodePath.join(dir, '.scaffold.json')
  const stamp = await readJson(stampPath, null)
  const required = Object.keys(files)
  const complete = required.every(file => existsSync(nodePath.join(dir, file)))
  if (!force && stamp !== null && stamp.hash === hash && complete) {
    return { dir, hash, created: false, reused: true, files: required }
  }
  await ensureDir(dir)
  for (const [file, content] of Object.entries(files)) {
    await writeFileSafe(nodePath.join(dir, file), content)
  }
  for (const child of ['logs', 'docs/tasks', 'src', 'tests', 'scripts']) {
    await ensureDir(nodePath.join(dir, child))
  }
  await writeJson(stampPath, { version: SCAFFOLD_VERSION, hash, createdAt: nowIso(), files: required.length })
  return { dir, hash, created: true, reused: false, files: required }
}

/** Check the scaffold is present and unmodified; returns missing paths. */
export async function verifyScaffold(dir) {
  const files = scaffoldFiles()
  const stamp = await readJson(nodePath.join(dir, '.scaffold.json'), null)
  const missing = Object.keys(files).filter(file => !existsSync(nodePath.join(dir, file)))
  let currentHash = null
  if (stamp !== null) currentHash = stamp.hash
  return {
    ok: missing.length === 0 && stamp !== null,
    missing,
    hash: currentHash,
    expected: scaffoldHash(files),
    stale: stamp?.hash !== scaffoldHash(files),
  }
}

/** Read one scaffold file (used by tests / docs). */
export async function readScaffoldFile(dir, file) {
  return readFile(nodePath.join(dir, file), 'utf8')
}
