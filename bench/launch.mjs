// Isolate uncached process startup from code generation and cache hits.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { cpus } from 'node:os'

const require = createRequire(import.meta.url)
const smoke = process.argv.includes('--smoke')
const bindings = [require('../zig-out/oracle/rust.node'), require('../libs/compiler/build')]
const solcVersion = '0.8.30'
const compilers = bindings.map(({ Compiler }) => new Compiler({ cacheEnabled: false, solcVersion }))
const source = 'contract Broken { function f() external { uint y = ; } }'
const count = smoke ? 4 : 40

function compile(compiler) {
	const out = compiler.compileSource(source)
	assert.ok(out.hasCompilerErrors())
	return out.diagnostics.filter((d) => d.severity === 'error').map(({ errorCode, message }) => [errorCode, message])
}

function stats(ns) {
	const sorted = [...ns].sort((a, b) => a - b)
	const ms = (p) => sorted[Math.ceil(ns.length * p) - 1] / 1e6
	return { p50: ms(0.5), p95: ms(0.95), p99: ms(0.99), ns }
}

const expected = compile(compilers[0])
assert.ok(expected.length)
const results = []
const pages = []
let size = 0
for (const mib of smoke ? [0, 16] : [0, 128, 512, 768]) {
	// Touch every page. A virtual reservation alone does not exercise fork.
	pages.push(Buffer.alloc((mib - size) * 1024 * 1024, 0x49))
	size = mib
	const rss = process.memoryUsage().rss
	const samples = [[], []]
	for (let i = -3; i < count; i++) {
		for (const j of i % 2 ? [1, 0] : [0, 1]) {
			const start = process.hrtime.bigint()
			const result = compile(compilers[j])
			const elapsed = Number(process.hrtime.bigint() - start)
			assert.deepEqual(result, expected)
			if (i >= 0) samples[j].push(elapsed)
		}
	}
	const [rust, zig] = samples.map(stats)
	results.push({ mib, rss, rust, zig })
	console.error(mib, 'MiB added, Rust and Zig p50 (ms)', rust.p50.toFixed(3), zig.p50.toFixed(3))
}
assert.equal(
	pages.reduce((n, buffer) => n + buffer.length, 0),
	size * 1024 * 1024,
)
console.log(
	JSON.stringify({
		smoke,
		node: process.version,
		platform: process.platform,
		arch: process.arch,
		cpu: cpus()[0].model,
		solcVersion,
		results,
	}),
)
