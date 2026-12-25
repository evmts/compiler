// Edit-to-artifact latency: @tevm/compiler (warm Foundry cache) against the delta engine.
//   node bench/edits.mjs --solc <path> --tree <dir | fixture:N> --binding <libs/compiler/build/index.js> [--ir] [--rounds 7]
// Every arm receives the same edit, as text, and must hand back the runtime code of every
// contract. Each arm lives in its own process, so none pays for another's garbage. `--tree` is an unpacked @openzeppelin/contracts 5.x or the generated project from
// test/fixture.mjs with N feature modules. Edits are unique per round, so no arm can answer from an older identical state.
import { fork } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { DeltaCompiler } from '../src/engine.mjs'
import { fixture } from '../test/fixture.mjs'
import { readTree } from '../test/differential.mjs'
import { cleanBuild, compare } from '../test/oracle.mjs'

const { values: o } = parseArgs({
	options: {
		solc: { type: 'string' },
		tree: { type: 'string' },
		binding: { type: 'string' },
		rounds: { type: 'string', default: '7' },
		jobs: { type: 'string', default: '1' },
		ir: { type: 'boolean', default: false },
		arm: { type: 'string' },
		json: { type: 'boolean', default: false },
	},
})
const rounds = Number(o.rounds)
const settings = { optimizer: { enabled: true, runs: 200 }, evmVersion: 'cancun', ...(o.ir ? { viaIR: true } : {}) }
// The binding spells this option `viaIr` and ignores `viaIR` without a diagnostic.
const { viaIR, ...common } = settings
const bindingSettings = viaIR ? { ...common, viaIr: true } : common
const LEAN = { '*': { '*': ['abi', 'metadata', 'evm.bytecode.object', 'evm.bytecode.sourceMap', 'evm.bytecode.linkReferences', 'evm.deployedBytecode.object', 'evm.deployedBytecode.sourceMap', 'evm.deployedBytecode.linkReferences', 'evm.deployedBytecode.immutableReferences'] } }
const generatedTree = o.tree.startsWith('fixture:')
const files = generatedTree ? fixture(Number(o.tree.slice(8))) : readTree(o.tree)

const MATH = 'utils/math/Math.sol'
const swap = (path, from, to) => {
	if (!files[path].includes(from)) throw new Error(`${path} has no site for this edit`)
	return { [path]: files[path].replace(from, to) }
}
// Anchors are found by structure, so the benchmark carries no text of the measured tree.
const intoFunction = (path, name, line) => {
	const open = files[path].indexOf('{\n', files[path].indexOf(`function ${name}(`)) + 2
	return { [path]: `${files[path].slice(0, open)}${line}\n${files[path].slice(open)}` }
}
const FIXTURE_SCENARIOS = {
	'comment in shared library': (n) => intoFunction('lib/Ray.sol', 'scale', `// note ${n}`),
	'body edit in one contract': (n) => intoFunction('modules/Vault1.sol', 'bump', `if (by == ${n}) revert();`),
	'body edit in shared library, half the contracts': (n) => intoFunction('lib/Ray.sol', 'scale', `if (amount == ${n}) revert();`),
	'natspec edit in shared library': (n) => swap('lib/Ray.sol', 'library RayLib {', `/// @dev revision ${n}\nlibrary RayLib {`),
	'new function in shared library': (n) => swap('lib/Ray.sol', 'library RayLib {', `library RayLib {\nfunction f${n}() internal pure returns (uint256) { return ${n}; }`),
	'body edit in universal operator (adverse)': (n) => intoFunction('lib/Ray.sol', 'plus', `if (Ray.unwrap(a) == ${n}) revert();`),
	'type error in shared library': (n) => intoFunction('lib/Ray.sol', 'scale', `bool b${n} = ${n};`),
}
const LIBRARY_SCENARIOS = {
	'comment in shared library': (n) => intoFunction(MATH, 'mulDiv', `        // note ${n}`),
	'body edit in shared library, widely used function': (n) => intoFunction(MATH, 'mulDiv', `        if (x == ${n}) revert();`),
	'body edit in shared library, rarely used function': (n) => intoFunction(MATH, 'invMod', `        if (a == ${n}) revert();`),
	'natspec edit in shared library': (n) => swap(MATH, 'library Math {', `/// @dev revision ${n}\nlibrary Math {`),
	'new function in shared library': (n) => swap(MATH, 'library Math {', `library Math {\n    function f${n}() internal pure returns (uint256) { return ${n}; }`),
	'body edit in ERC20': (n) => intoFunction('token/ERC20/ERC20.sol', '_mint', `        if (value == ${n}) revert();`),
	'body edit in universal base (adverse)': (n) => intoFunction('utils/Context.sol', '_msgSender', `        if (gasleft() == ${n}) revert();`),
	'type error in shared library': (n) => intoFunction(MATH, 'mulDiv', `        bool b${n} = ${n};`),
}

const SCENARIOS = generatedTree ? FIXTURE_SCENARIOS : LIBRARY_SCENARIOS

function original(label, outputSelection) {
	const { Compiler } = createRequire(import.meta.url)(o.binding)
	const root = mkdtempSync(join(tmpdir(), 'delta-bench-'))
	const write = (changes) => {
		for (const [p, c] of Object.entries(changes)) {
			mkdirSync(dirname(join(root, p)), { recursive: true })
			writeFileSync(join(root, p), c)
		}
	}
	const compiler = Compiler.fromRoot(root, { solcVersion: '0.8.30', cacheEnabled: true, solcSettings: { ...bindingSettings, ...(outputSelection ? { outputSelection } : {}) } })
	return {
		label,
		async run(changes) {
			write(changes)
			const output = compiler.compileProject()
			const ok = !output.hasCompilerErrors()
			const code = {}
			if (ok) for (const [path, a] of Object.entries(output.artifacts)) for (const [name, c] of Object.entries(a.contracts ?? {})) code[`${path.slice(root.length + 1)}:${name}`] = c.deployedBytecode?.hex
			return { ok, code }
		},
	}
}

function delta(label, granularity) {
	const engine = new DeltaCompiler({ solc: o.solc, settings, granularity, jobs: Number(o.jobs) })
	return {
		label,
		engine,
		async run(changes) {
			const result = await engine.update(changes)
			const code = {}
			if (result.ok) {
				for (const { path, name } of engine.contracts()) {
					const code_ = engine.artifact(path, name).deployedBytecode
					code_?.sourceMap
					code[`${path}:${name}`] = code_?.object
				}
			}
			return { ok: result.ok, code, result }
		},
	}
}

const ARMS = [
	['original, default outputs', (label) => original(label)],
	['original, same outputs', (label) => original(label, LEAN)],
	['per-file cache in memory', (label) => delta(label, 'file')],
	['delta engine', (label) => delta(label, 'semantic')],
]
if (o.arm !== undefined) {
	const arm = ARMS[Number(o.arm)][1]()
	process.on('message', async ({ changes, check }) => {
		try {
			const { result, ...out } = await timed(arm, changes)
			const differences = check ? compare(arm.engine, result, await cleanBuild(o.solc, settings, check)) : undefined
			process.send({ ...out, generated: result?.stats.generated.length, differences })
		} catch (error) {
			process.send({ failure: error.stack })
		}
	})
	await new Promise((resolve) => process.on('disconnect', resolve))
	process.exit()
}
const arms = ARMS.map(([label], i) => {
	const child = fork(import.meta.filename, [...process.argv.slice(2), '--arm', String(i)], { serialization: 'advanced' })
	return {
		label,
		stop: () => child.disconnect(),
		run: (changes, check) =>
			new Promise((resolve, reject) => {
				child.once('message', (m) => (m.failure ? reject(new Error(m.failure)) : resolve(m)))
				child.send({ changes, check })
			}),
	}
})
const rows = []
const table = new Map()
const record = (scenario, arm, ms, extra) => {
	const key = `${scenario}|${arm.label}`
	if (!table.has(key)) table.set(key, { scenario, arm: arm.label, ms: [], stall: [], generated: 0 })
	const row = table.get(key)
	row.ms.push(ms)
	row.stall.push(extra.stall)
	row.generated = extra.generated ?? row.generated
}
async function timed(arm, changes) {
	const loop = monitorEventLoopDelay({ resolution: 1 })
	await sleep(5)
	loop.enable()
	await sleep(5) // a reset here would drop the block that follows it
	const started = performance.now()
	const out = await arm.run(changes)
	const ms = performance.now() - started
	await sleep(5)
	loop.disable()
	return { ...out, ms, stall: loop.max / 1e6 }
}

for (const arm of arms) {
	const cold = await arm.run(files)
	if (!cold.ok) throw new Error(`${arm.label}: cold build failed`)
	record('cold build', arm, cold.ms, cold)
	record('no change', arm, (await arm.run({})).ms, { stall: 0 })
}
const normalise = (hex) => (hex ?? '').replace(/^0x/, '').replace(/6970667358221220[0-9a-f]{64}/g, 'H').replace(/__\$[0-9a-f]{34}\$__/g, 'L')
let agreements = 0
const withheld = new Set()
const disagreements = new Set()
let tag = 1000
for (let round = 0; round < rounds; round++) {
	for (const [scenario, edit] of Object.entries(SCENARIOS)) {
		const changes = edit(++tag)
		const seen = []
		for (const arm of round % 2 ? [...arms].reverse() : arms) {
			const out = await arm.run(changes)
			if (out.ok === scenario.startsWith('type error')) throw new Error(`${arm.label}: unexpected status for ${scenario}`)
			record(scenario, arm, out.ms, { stall: out.stall, generated: out.generated })
			seen[arms.indexOf(arm)] = out
			await arm.run(Object.fromEntries(Object.keys(changes).map((p) => [p, files[p]]))) // untimed undo
		}
		for (const id of Object.keys(seen[0].code)) {
			// Metadata hashes and link placeholders cover source paths, and the arms name paths differently.
			// It also returns no bytecode for contracts with unlinked libraries.
			if (seen.slice(0, 2).every((s) => !s.code[id]) && seen.slice(2).every((s) => s.code[id]?.includes('__$'))) {
				withheld.add(id)
				continue
			}
			const variants = new Set(seen.map((s) => normalise(s.code[id])))
			if (variants.size === 1) agreements++
			else disagreements.add(`${scenario} ${id}`)
		}
	}
}
// The engine must also equal a clean build byte for byte, metadata included, after all of this.
const last = Object.values(SCENARIOS)[2](7)
const { differences } = await arms.at(-1).run(last, { ...files, ...last })
for (const arm of arms) arm.stop()

const quantile = (list, q) => [...list].sort((a, b) => a - b)[Math.min(list.length - 1, Math.floor(q * list.length))]
for (const row of table.values()) {
	rows.push({ scenario: row.scenario, arm: row.arm, n: row.ms.length, p50: +quantile(row.ms, 0.5).toFixed(1), max: +Math.max(...row.ms).toFixed(1), stallP50: +quantile(row.stall, 0.5).toFixed(1), generated: row.generated })
}
const summary = { ir: o.ir, rounds, files: Object.keys(files).length, codeAgreements: agreements, codeDisagreements: [...disagreements], unlinkedCodeMissingFromOriginal: withheld.size, finalDifferencesFromCleanBuild: differences }
if (o.json) console.log(JSON.stringify({ summary, rows }))
else {
	console.log(JSON.stringify(summary))
	console.log(`${'scenario'.padEnd(52)}${'arm'.padEnd(28)}${'p50 ms'.padStart(9)}${'max ms'.padStart(9)}${'stall ms'.padStart(10)}${'codegen'.padStart(9)}`)
	for (const r of rows) console.log(`${r.scenario.padEnd(52)}${r.arm.padEnd(28)}${String(r.p50).padStart(9)}${String(r.max).padStart(9)}${String(r.stallP50).padStart(10)}${String(r.generated || '').padStart(9)}`)
}
if (differences.length || disagreements.size) process.exitCode = 1
