// End-to-end A/B. Both sides use the same N-API runtime and SVM installation.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { cpus, tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

const require = createRequire(import.meta.url)
const rust = require('../zig-out/oracle/rust.node')
const zig = require('../libs/compiler/build')
const smoke = process.argv.includes('--smoke')
const root = mkdtempSync(join(tmpdir(), 'tevm-bindings-'))
const fixture = (path) => readFileSync(new URL('../libs/compiler/test/fixtures/' + path, import.meta.url), 'utf8')
const single = fixture('contracts/InlineExample.sol')
const pair = { 'Counter.sol': fixture('contracts/Counter.sol'), 'Greeter.sol': fixture('contracts/Greeter.sol') }
const many = Object.fromEntries(
	Array.from({ length: 20 }, (_, i) => [
		'F' + i + '.sol',
		'contract F' + i + ' { function f(uint v) public pure returns(uint){return v+' + i + ';}}',
	]),
)
const fragment = fixture('fragments/function_fragment.sol')
const replacement = fixture('fragments/function_fragment_override.sol')
const version = '0.8.30'
const config = { solcVersion: version, solcSettings: { metadata: { bytecodeHash: 'none' } } }
const workloads = []
const add = (name, prepare, fast = false) => workloads.push({ name, prepare, fast })

function result(out) {
	assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.diagnostics))
	const values = Object.values(out.artifacts).flatMap((src) => Object.values(src.contracts))
	assert.ok(values.length)
	return values
		.map((c) => {
			const deployed = c.deployedBytecode.hex
			assert.match(deployed, /^0x[0-9a-f]+$/)
			return [c.name, c.abi, c.creationBytecode.hex, deployed]
		})
		.sort(([a], [b]) => a.localeCompare(b))
}

for (const [label, sources] of [
	['pair', pair],
	['20 sources', many],
	['optimized', pair],
]) {
	for (const cacheEnabled of [false, true]) {
		add(
			label + (cacheEnabled ? ' warm' : ' uncached'),
			({ Compiler }) => {
				const compiler = Compiler.fromRoot(mkdtempSync(join(root, 'sources-')), {
					...config,
					cacheEnabled,
					solcSettings: { ...config.solcSettings, optimizer: { enabled: label === 'optimized', runs: 200 } },
				})
				return () => result(compiler.compileSources(sources))
			},
			cacheEnabled,
		)
	}
}
add('diagnostics', ({ Compiler }) => {
	const compiler = new Compiler({ ...config, cacheEnabled: false })
	return () => {
		const out = compiler.compileSource('contract Broken {function f() external {uint y = ;}}')
		assert.ok(out.hasCompilerErrors())
		return out.diagnostics.filter((d) => d.severity === 'error').map((d) => [d.errorCode, d.message, d.sourceLocation])
	}
})
add('Yul', ({ Compiler }) => {
	const compiler = new Compiler({ cacheEnabled: false, language: 'yul' })
	const source = fixture('yul/Echo.yul')
	return () => result(compiler.compileSource(source))
})
add('AST import', ({ Compiler, Ast }) => {
	const compiler = new Compiler({ ...config, cacheEnabled: false })
	const unit = new Ast(config).fromSource(single).sourceUnit()
	return () => result(compiler.compileSource(unit))
})
add(
	'stitch and validate',
	({ Ast }) =>
		() =>
			result(
				new Ast(config)
					.fromSource(single)
					.injectShadow(fragment)
					.injectShadow(replacement, { resolveConflictStrategy: 'replace' })
					.validate()
					.compile(),
			),
)
add(
	'edges and validate',
	({ Ast }) =>
		() =>
			result(
				new Ast(config)
					.fromSource(single)
					.injectShadowAtEdges('get()', { before: 'uint256 saved = stored;', after: 'require(stored >= saved);' })
					.validate()
					.compile(),
			),
)
add(
	'repeat validated compile',
	({ Ast }) => {
		const ast = new Ast(config).fromSource(single).validate()
		return () => result(ast.compile())
	},
	true,
)
add(
	'immutable bytecode 4KiB',
	({ Contract }) => {
		const contract = new Contract({ name: 'A' })
		const bytes = Buffer.alloc(4096, 0xab)
		return () => contract.withCreationBytecode(bytes).withAddress('0x1234').creationBytecode.hex
	},
	true,
)
const summarize = (samples) => {
	const sorted = [...samples].sort((a, b) => a - b)
	const p = (q) => sorted[Math.ceil(q * sorted.length) - 1] / 1e6
	return { p50: p(0.5), p95: p(0.95), p99: p(0.99), iqr: p(0.75) - p(0.25), ns: samples }
}
try {
	const report = {
		smoke,
		platform: process.platform,
		arch: process.arch,
		cpu: cpus()[0].model,
		node: process.version,
		solc: version,
		zig: execFileSync('zig', ['version'], { encoding: 'utf8' }).trim(),
		results: [],
	}
	for (const { name, prepare, fast } of workloads) {
		const fns = [prepare(rust), prepare(zig)]
		const reference = fns[0]()
		assert.deepEqual(fns[1](), reference, name)
		const count = smoke ? 2 : fast ? 80 : 24
		const samples = [[], []]
		for (let i = -(smoke ? 1 : 3); i < count; i++) {
			for (const j of i % 2 ? [1, 0] : [0, 1]) {
				const t = process.hrtime.bigint()
				const actual = fns[j]()
				const elapsed = Number(process.hrtime.bigint() - t)
				assert.deepEqual(actual, reference, name)
				if (i >= 0) samples[j].push(elapsed)
			}
		}
		const [old, next] = samples.map(summarize)
		report.results.push({ name, rust: old, zig: next, ratio: old.p50 / next.p50 })
		console.error(name, old.p50.toFixed(3), next.p50.toFixed(3), (old.p50 / next.p50).toFixed(2) + 'x')
	}
	console.log(JSON.stringify(report))
} finally {
	rmSync(root, { recursive: true, force: true })
}
