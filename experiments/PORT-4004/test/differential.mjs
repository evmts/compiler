// Random edit sessions, each step compared with a clean solc build of the same tree.
//   node test/differential.mjs --solc <path> [--tree dir] [--seed 1] [--steps 100] [--focus regex] [--ir] [--jobs 1]
import { readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { parseArgs } from 'node:util'
import { DeltaCompiler } from '../src/engine.mjs'
import { fixture } from './fixture.mjs'
import { mutate, random } from './mutate.mjs'
import { cleanBuild, compare } from './oracle.mjs'

export function readTree(root, only = '') {
	const walk = (d) =>
		readdirSync(d, { withFileTypes: true }).flatMap((e) =>
			e.isDirectory() ? walk(join(d, e.name)) : e.name.endsWith('.sol') ? [join(d, e.name)] : [],
		)
	const files = Object.fromEntries(walk(root).sort().map((f) => [relative(root, f), readFileSync(f, 'utf8')]))
	return only ? Object.fromEntries(Object.entries(files).filter(([p]) => new RegExp(only).test(p))) : files
}

export async function session({ solc, settings, files, seed, steps, jobs = 1, focus = null, Engine = DeltaCompiler, onStep }) {
	const rnd = random(seed)
	const engine = new Engine({ solc, settings, jobs })
	const history = []
	const tally = { steps: 0, failedBuilds: 0, contractsChecked: 0, generated: 0, mismatches: [], kinds: {} }
	let changes = files
	let kind = 'cold'
	files = {}
	for (let step = 0; step <= steps; step++) {
		for (const [p, c] of Object.entries(changes)) {
			if (c === null) delete files[p]
			else files[p] = c
		}
		const result = await engine.update(changes)
		const clean = await cleanBuild(solc, settings, files)
		let differences
		try {
			differences = compare(engine, result, clean)
		} catch (error) {
			differences = [`threw ${error.stack}`]
		}
		tally.steps++
		tally.kinds[kind] = (tally.kinds[kind] ?? 0) + 1
		if (result.ok) {
			tally.contractsChecked += engine.contracts().length
			if (step) tally.generated += result.stats.generated.length
		} else {
			tally.failedBuilds++
			if (history.length) history.at(-1).failed = true
		}
		if (differences.length) tally.mismatches.push({ step, kind, paths: Object.keys(changes).slice(0, 3), differences })
		onStep?.({ step, kind, result, differences })
		;({ kind, changes } = mutate(files, rnd, history, focus))
	}
	return tally
}

if (process.argv[1] === import.meta.filename) {
	const { values: o } = parseArgs({
		options: {
			solc: { type: 'string' },
			tree: { type: 'string' },
			only: { type: 'string', default: '' },
			focus: { type: 'string', default: '' },
			seed: { type: 'string', default: '1' },
			steps: { type: 'string', default: '100' },
			jobs: { type: 'string', default: '1' },
			ir: { type: 'boolean', default: false },
			plain: { type: 'boolean', default: false },
		},
	})
	const settings = { optimizer: { enabled: !o.plain, runs: 200 }, evmVersion: 'cancun', ...(o.ir ? { viaIR: true } : {}) }
	const files = o.tree ? readTree(o.tree, o.only) : fixture()
	const tally = await session({ solc: o.solc, settings, files, seed: Number(o.seed), steps: Number(o.steps), jobs: Number(o.jobs), focus: o.focus ? new RegExp(o.focus) : null })
	const { mismatches, ...rest } = tally
	console.log(JSON.stringify({ ...o, solc: undefined, ...rest, mismatchedSteps: mismatches.length }))
	for (const m of mismatches.slice(0, 5)) console.log(m.step, m.kind, m.paths.join(), m.differences.slice(0, 4).map((d) => d.slice(0, 500)))
	process.exitCode = mismatches.length ? 1 : 0
}
