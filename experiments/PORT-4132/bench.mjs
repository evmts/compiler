// node bench.mjs <vault|vault-ir|math|erc721a> [rounds] [--no-a] [--repo=<compiler checkout>]
// Same subjects, variants, call scripts and executor for every arm; only compilation differs.
import { cpus } from 'node:os'
import { DEFAULT_SELECTION, compileEach, compileOnce, discover, original } from './campaign.mjs'
import { compileJson, makeInput, select } from './variants.mjs'
import { observe } from './evm.mjs'
import { createPool } from './pool.mjs'
import { erc721a, ozMath, vault } from './subjects.mjs'

const flags = process.argv.slice(2).filter((v) => v.startsWith('--'))
const [name = 'vault', rounds = '3'] = process.argv.slice(2).filter((v) => !v.startsWith('--'))
const repo = flags.find((f) => f.startsWith('--repo='))?.slice(7)
const subjects = { vault: () => vault(), 'vault-ir': () => vault({ viaIR: true }), math: () => ozMath(), erc721a: () => erc721a(repo) }
const workers = Math.min(4, cpus().length)
const pool = createPool(workers)
const median = (v) => [...v].sort((a, b) => a - b)[v.length >> 1]
const clock = async (fn) => { const t = performance.now(); const value = await fn(); return { value, ms: performance.now() - t } }
const show = (v) => `${Math.round(median(v))} [${v.map(Math.round).join(', ')}]`
const equal = (a, b) => a.size === b.size && [...a].every(([k, v]) => b.get(k) === v)

{
	const project = subjects[name]()
	const { art, golden } = await original(project)
	// Warm every solc instance so start-up and JIT cost do not favour the candidate.
	const warm = makeInput(project, project.sources)
	for (let i = 0; i < 3; i++) { compileJson(warm); await Promise.all(Array.from({ length: workers }, () => pool.compile(warm))) }
	const mutants = await discover(project)
	const today = [], best = [], once = [], confirmed = [], compileOnly = []
	let a, b, c
	for (let r = 0; r < Number(rounds); r++) {
		if (r === 0 && !flags.includes('--no-a')) { a = await clock(() => compileEach(project, mutants, golden, { selection: DEFAULT_SELECTION })); today.push(a.ms) }
		b = await clock(() => compileEach(project, mutants, golden, { compile: pool.compile, concurrency: workers })); best.push(b.ms)
		const t = performance.now()
		c = await clock(() => compileOnce(project, mutants, golden)); once.push(c.ms)
		// Optional: re-check every survivor with an ordinary, unwoven compile.
		const survivors = mutants.filter((m) => c.value.result.get(m.id) === 'survived')
		await compileEach(project, survivors, golden, { compile: pool.compile, concurrency: workers }); confirmed.push(performance.now() - t)
		compileOnly.push((await clock(() => compileJson(makeInput(project, project.sources)))).ms)
	}
	const image = c.value.built.images[0]
	const v0 = await observe(select(image, 0), image.methods, project.script)
	const patch = await clock(() => { for (let i = 0; i < 1000; i++) select(image, mutants[0].id) })
	console.log(JSON.stringify({
		subject: project.name, settings: project.settings ?? {}, variants: mutants.length,
		'one plain compile ms': show(compileOnly),
		...(a && { 'A today: compile each, sequential, default outputs ms': show(today), 'A/C': +(median(today) / median(once)).toFixed(1) }),
		[`B best current: ${workers} warm solc workers, minimal outputs ms`]: show(best),
		'C one compile ms': show(once), 'C + confirm survivors ms': show(confirmed),
		'B/C': +(median(best) / median(once)).toFixed(1), 'B/(C+confirm)': +(median(best) / median(confirmed)).toFixed(1),
		verdictsEqual: (!a || equal(a.value, c.value.result)) && equal(b.value, c.value.result),
		survived: [...c.value.result.values()].filter((v) => v === 'survived').length,
		solcRuns: c.value.built.compiles, 'select us': +(patch.ms).toFixed(1),
		'creation bytes (plain, first image)': [art.bytecode.length / 2, image.template.length], 'script gas': [Number(golden.gas), Number(v0.gas)],
	}, null, 1))
}
await pool.close()
