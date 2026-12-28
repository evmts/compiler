// node demo.mjs   -> bugs the StakingVault call script would miss, with source lines
import { compileOnce, discover, original } from './campaign.mjs'
import { vault } from './subjects.mjs'

const project = vault()
const { golden } = await original(project) // also warms solc
const start = performance.now()
const mutants = await discover(project)
const { result, built } = await compileOnce(project, mutants, golden)
const ms = performance.now() - start
const lines = project.sources[project.file].split('\n')
const missed = mutants.filter((m) => result.get(m.id) === 'survived')
console.log(`${mutants.length} variants, ${built.compiles} solc run(s), ${ms.toFixed(0)} ms, ${missed.length} not noticed by the script:`)
for (const m of missed) console.log(`  line ${String(m.line).padStart(3)}  ${m.op.padEnd(18)} ${lines[m.line - 1].trim()}`)
