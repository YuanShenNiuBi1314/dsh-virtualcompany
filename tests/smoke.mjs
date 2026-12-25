// Minimal smoke test for the vcflow binary and plugin files.
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const bin = path.join(root, 'bin', process.platform === 'win32' ? 'vcflow.exe' : 'vcflow')
let failed = 0
const check = (name, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ' ' + extra}`)
  if (!ok) failed += 1
}
check('bin exists', existsSync(bin), bin)
if (existsSync(bin)) {
  const r = spawnSync(bin, ['parse', 'rust/tests/sample.vcwf', '--json'], { cwd: root, encoding: 'utf8' })
  let graph = null
  try { graph = JSON.parse(r.stdout) } catch { /* ignore */ }
  check('parse exits 0', r.status === 0, String(r.stderr ?? '').slice(0, 400))
  check('parse returns graph', graph !== null && Array.isArray(graph.nodes), String(r.stdout ?? '').slice(0, 200))
}
for (const file of ['index.js', 'client.js', 'cordis.patch.yml', 'lib/tools.js', 'lib/api.js', 'lib/run-manager.js']) {
  check(`file ${file}`, existsSync(path.join(root, file)))
}
process.exit(failed === 0 ? 0 : 1)
