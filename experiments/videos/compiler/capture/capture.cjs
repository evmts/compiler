// Runs the request both tutorial videos show and records what happened.
// usage: node capture.cjs <checkout>/libs/compiler/build/index.js <output.json>
// Requires a built binding and SOLC_TRACE pointing at a new or empty file that
// solc-shim.cjs appends to. Source, fragment and assertions are those of
// libs/compiler/test/node-smoke.cjs in evmts/compiler.
const assert = require('node:assert/strict')
const { readFileSync, writeFileSync } = require('node:fs')
const { resolve } = require('node:path')

const [entry, target] = process.argv.slice(2)
if (!entry || !target || !process.env.SOLC_TRACE) throw new Error('see usage at the top of this file')
const { Ast, Compiler } = require(resolve(entry))

const SOURCE = 'contract Counter { uint256 private value; }'
const FRAGMENT = 'function readValue() external view returns (uint256) { return value; }'
const BROKEN = 'function readValue() external view returns (uint256) { return missing; }'

const nodesOf = (unit) => {
	const nodes = []
	const walk = (value) => {
		if (value === null || typeof value !== 'object') return
		if (value.nodeType) nodes.push([value.id, value.nodeType])
		Object.values(value).forEach(walk)
	}
	walk(unit)
	return nodes
}
const summary = (output) => {
	const contract = output.artifacts['Counter.sol']?.contracts.Counter
	return {
		hasCompilerErrors: output.hasCompilerErrors(),
		diagnostics: output.diagnostics.map(({ severity, message }) => ({ severity, message })),
		abi: contract?.abi ?? null,
		methodIdentifiers: contract?.methodIdentifiers ?? null,
		deployedBytes: contract?.deployedBytecode ? (contract.deployedBytecode.hex.length - 2) / 2 : null,
		deployedPrefix: contract?.deployedBytecode?.hex.slice(0, 26) ?? null,
	}
}

const compiler = new Compiler({ cacheEnabled: false })
const ast = new Ast().fromSource(SOURCE)
const before = nodesOf(ast.sourceUnit())
ast.injectShadow(FRAGMENT)
const after = nodesOf(ast.sourceUnit())
const stitched = summary(compiler.compileSources({ 'Counter.sol': ast.sourceUnit() }))
const calls = readFileSync(process.env.SOLC_TRACE, 'utf8').trim().split('\n').map((line) => JSON.parse(line))

const original = summary(compiler.compileSources({ 'Counter.sol': SOURCE }))
const brokenAst = new Ast().fromSource(SOURCE).injectShadow(BROKEN)
const broken = summary(compiler.compileSources({ 'Counter.sol': brokenAst.sourceUnit() }))
const brokenText = summary(compiler.compileSources({ 'Counter.sol': SOURCE.replace(/}$/, `${BROKEN} }`) }))

assert.equal(calls.length, 3)
assert.equal(stitched.hasCompilerErrors, false)
assert.match(stitched.deployedPrefix, /^0x[\da-f]+$/)
assert.ok(stitched.abi.some((item) => item.type === 'function' && item.name === 'readValue'))
assert.deepEqual(original.abi, [])
assert.equal(broken.hasCompilerErrors, true)
assert.ok(brokenText.diagnostics.some(({ message }) => /Undeclared identifier/.test(message)))
assert.equal(new Set(after.map(([id]) => id)).size, after.length)

const fragment = calls[1].nodes
writeFileSync(
	target,
	`${JSON.stringify({ source: SOURCE, fragment: FRAGMENT, brokenFragment: BROKEN, before, fragmentNodes: fragment, after, calls: calls.map(({ nodes, ...rest }) => ({ ...rest, nodeCount: nodes.length })), original, stitched, broken, brokenText }, null, '\t')}\n`,
)
