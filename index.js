/**
 * Virtual Company v2 — Host plugin entry.
 *
 * Workflows written in the `.vcwf` language are parsed and executed by the Rust
 * `vcflow` interpreter (bin/vcflow.exe). Every workflow node is run by a real
 * DSH subagent through the host `subagents` service; the panel watches the run
 * and can pause / retry / inject messages.
 */

import nodeOs from 'node:os'
import nodePath from 'node:path'

import { registerApi } from './lib/api.js'
import { createRunManager } from './lib/run-manager.js'
import { registerTools } from './lib/tools.js'
import { createOwnerManager } from './lib/owner.js'
import { createClarifyStore } from './lib/clarify.js'
import { createQuotaStore } from './lib/quota.js'
import { createProviderIntel } from './lib/provider-intel.js'
import { createMessageStore } from './lib/messages.js'

export const name = 'virtualcompany-v2'

/** `subagents` / `agents` are reached lazily through ctx.get so the plugin loads without them. */
export const inject = ['tools', 'webServer']

export function apply(ctx, config = {}) {
  const home =
    typeof config.dataDir === 'string' && config.dataDir.length > 0
      ? config.dataDir
      : typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.length > 0
        ? process.env.DSH_HOME
        : nodePath.join(nodeOs.homedir(), '.dsh')

  const log = (...parts) => {
    try {
      console.log('[virtualcompany-v2]', ...parts)
    } catch {
      // logging is best-effort
    }
  }

  const quota = createQuotaStore({ home, log })
  const providerIntel = createProviderIntel({ ctx, home, log })
  const manager = createRunManager({ ctx, home, log, quota })
  const owner = createOwnerManager(ctx, { home, defaultCwd: process.cwd(), log })
  const clarify = createClarifyStore({ home, owner, log })
  const messages = createMessageStore({ home, log })
  registerTools(ctx, { home, manager, owner, clarify, quota, providerIntel, messages, log })
  registerApi(ctx, { home, manager, owner, clarify, quota, providerIntel, messages, log })

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      void manager.dispose()
    }, 'virtualcompany-v2: dispose run manager')
  }
}
