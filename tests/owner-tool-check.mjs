import { loadProject } from '../lib/project.js'
import { executeOwnerTool } from '../lib/owner-tools.js'
import { seedResidents, loadTeam } from '../lib/team.js'

const home = process.env.VC_HOME ?? `${process.env.USERPROFILE ?? process.env.HOME}/.dsh`
const slug = '背单词软件-全本地'
const state = await loadProject(home, slug)
const team = await loadTeam(home)
const roster = seedResidents(team, slug, state).filter((e) => e.kind !== 'temporary')

const status = await executeOwnerTool('vc_status', {}, { home, slug, state, roster, log: () => {} })
console.log('STATUS:', status.text.slice(0, 900))
console.log('---')
const plan = await executeOwnerTool('vc_plan', {}, { home, slug, state, roster, log: () => {} })
console.log('PLAN:', plan.text.slice(0, 500))
