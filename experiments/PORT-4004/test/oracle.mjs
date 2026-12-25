// Ground truth: one clean, unmodified solc run over the whole tree.
import { execSolc } from '../src/engine.mjs'

const OUTPUTS = ['abi', 'metadata', 'evm.bytecode', 'evm.deployedBytecode']

export async function cleanBuild(solc, settings, files, remappings = []) {
	const sources = Object.fromEntries(Object.entries(files).map(([p, content]) => [p, { content }]))
	return execSolc(solc, { language: 'Solidity', sources, settings: { ...settings, remappings, outputSelection: { '*': { '*': OUTPUTS } } } })
}

const text = (v) => JSON.stringify(v)
// AST ids are renumbered by every clean build, so immutables are compared by position.
const immutables = (v) => Object.values(v ?? {}).map(text).sort().join()

// Entries that point into solc's own generated Yul (index = number of sources) are compared by
// index only: that text embeds source ids, so its offsets shift with the number of files given
// to solc, not with the user's code. All entries that point into user files are compared exactly.
function expand(map, sources) {
	const current = ['', '', '', '', '']
	return (map ?? '')
		.split(';')
		.map((entry) => {
			if (entry) entry.split(':').forEach((v, i) => v !== '' && (current[i] = v))
			return current[2] === String(sources) ? `generated:${current.slice(2)}` : current.join(':')
		})
		.join(';')
}

/** Returns a list of differences between the engine's state and a clean build. */
export function compare(engine, result, clean) {
	const differences = []
	const failed = (clean.errors ?? []).some((e) => e.severity === 'error')
	if (failed !== !result.ok) return [`ok: engine ${result.ok}, clean build ${!failed}`]
	// 2394 (transient storage) is emitted once per run at whichever site solc meets first, so
	// only its presence is comparable.
	const say = (list) => [...new Set(list.map((d) => (d.errorCode === '2394' ? '2394' : `${d.errorCode} ${d.formattedMessage}`)))].sort()
	const ours = say(result.diagnostics)
	const theirs = say(clean.errors ?? [])
	if (!failed && text(ours) !== text(theirs)) {
		differences.push(`diagnostics: missing ${text(theirs.filter((d) => !ours.includes(d)))} extra ${text(ours.filter((d) => !theirs.includes(d)))}`)
	}
	if (failed) return differences
	const known = new Set(engine.contracts().map(({ path, name }) => `${path}:${name}`))
	let count = 0
	const sources = Object.keys(clean.sources).length
	for (const [path, contracts] of Object.entries(clean.contracts ?? {})) {
		for (const [name, expected] of Object.entries(contracts)) {
			count++
			const id = `${path}:${name}`
			const actual = engine.artifact(path, name)
			if (!actual) {
				differences.push(`${id}: missing`)
				continue
			}
			if (text(actual.abi) !== text(expected.abi)) differences.push(`${id}: abi`)
			if (actual.metadata !== expected.metadata) differences.push(`${id}: metadata`)
			for (const kind of ['bytecode', 'deployedBytecode']) {
				if (expand(actual[kind]?.sourceMap, sources) !== expand(expected.evm[kind]?.sourceMap, sources)) {
					differences.push(`${id}: ${kind}.sourceMap`)
				}
				for (const part of ['object', 'linkReferences']) {
					if (text(actual[kind]?.[part]) !== text(expected.evm[kind]?.[part])) differences.push(`${id}: ${kind}.${part}`)
				}
			}
			const refs = [actual.deployedBytecode, expected.evm.deployedBytecode].map((c) => immutables(c?.immutableReferences))
			if (refs[0] !== refs[1]) differences.push(`${id}: immutableReferences`)
		}
	}
	if (known.size !== count) differences.push(`contract count: engine ${known.size}, clean build ${count}`)
	return differences
}
