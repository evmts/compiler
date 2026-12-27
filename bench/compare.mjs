import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
const { Compiler } = createRequire(import.meta.url)('../zig-out/oracle/rust.node')

const smoke = process.argv.includes('--smoke')
const differential = process.argv.includes('--differential')
const binary = fileURLToPath(new URL('../zig-out/bin/compiler-probe', import.meta.url))
const version = '0.8.30'
const solc = process.env.TEVM_SOLC || 'solc'
assert.match(spawnSync(solc, ['--version'], { encoding: 'utf8' }).stdout, /Version: 0\.8\.30\+/)
assert.ok(Compiler.isSolcVersionInstalled(version))
const root = mkdtempSync(join(tmpdir(), 'tevm-diff-'))

function zig(jobs) {
	const run = spawnSync(binary, [], {
		input: JSON.stringify(jobs),
		encoding: 'utf8',
		maxBuffer: 64 << 20,
		timeout: 120_000,
	})
	if (run.error) throw run.error
	assert.equal(run.status, 0, run.stderr)
	const lines = run.stdout.trim().split('\n')
	assert.equal(lines.length, jobs.length)
	return lines.map((line) => JSON.parse(line))
}

function rust(job) {
	const compiler = Compiler.fromRoot(mkdtempSync(join(root, 'job-')), {
		solcVersion: version,
		cacheEnabled: job.cached,
		solcSettings: {
			metadata: { bytecodeHash: 'none' },
			optimizer: { enabled: job.optimize, runs: 200 },
		},
	})
	const sources = Object.fromEntries(job.sources.map(({ path, content }) => [path, content]))
	const ns = []
	let result
	for (let i = -job.warmup - 1; i < job.samples; i++) {
		const start = process.hrtime.bigint()
		const out = compiler.compileSources(sources)
		const elapsed = Number(process.hrtime.bigint() - start)
		if (i >= 0) ns.push(elapsed)
		const errors = out.diagnostics.filter((d) => d.severity === 'error').map((d) => d.message)
		const contracts = Object.values(out.artifacts ?? {}).flatMap((file) =>
			Object.values(file.contracts).map((contract) => ({
				name: contract.name,
				creation: contract.creationBytecode?.hex ?? null,
				deployed: contract.deployedBytecode?.hex ?? null,
				abi: contract.abi ?? null,
			})),
		)
		contracts.sort((a, b) => a.name.localeCompare(b.name))
		if (result) assert.deepEqual({ contracts, errors }, result)
		else result = { contracts, errors }
	}
	return { result, ns }
}

function compare(a, b, label, expectError = false) {
	const byName = (x, y) => x.name.localeCompare(y.name)
	for (const { result } of [a, b]) {
		result.contracts.sort(byName)
		assert.equal(result.errors.length > 0, expectError, label)
		if (!expectError) assert.ok(result.contracts.some((c) => /^0x[0-9a-f]+$/i.test(c.deployed)), label)
	}
	assert.deepEqual(a.result, b.result, label)
}

function fuzz() {
	let seed = 0xc0ffee
	const count = smoke ? 24 : 1024
	for (let offset = 0; offset < count; offset += 32) {
		const jobs = Array.from({ length: Math.min(32, count - offset) }, (_, i) => {
			seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
			const n = seed % 32
			const expr = '('.repeat(n) + seed + ')'.repeat(n)
			const suffix = ['', ' +', '', ' /*', '', ')', '', ' @'][i % 8]
			const content = 'contract F { function f() public pure returns(uint) { return ' + expr + suffix + '; } }'
			return { sources: [{ path: 'F.sol', content }], optimize: i % 4 < 2, cached: false, samples: 0, warmup: 0 }
		})
		const outputs = zig(jobs)
		for (const [i, job] of jobs.entries()) compare(rust(job), outputs[i], 'seed 0xc0ffee case ' + (offset + i), i % 2 === 1)
	}
	console.log(count + ' Zig/Rust differential cases passed')
}

function stats(samples) {
	const xs = [...samples].sort((a, b) => a - b)
	const ms = (p) => xs[Math.ceil(xs.length * p) - 1] / 1e6
	return { p50: ms(0.5), p95: ms(0.95), p99: ms(0.99), iqr: ms(0.75) - ms(0.25), ns: samples }
}

function bench() {
	const fixtures = new URL('../libs/compiler/test/fixtures/contracts/', import.meta.url)
	const report = []
	for (const [name, paths, optimize] of [
		['counter', ['Counter.sol'], false],
		['pair', ['Counter.sol', 'Greeter.sol'], false],
		['optimized pair', ['Counter.sol', 'Greeter.sol'], true],
		['multi-contract', ['MultiContract.sol'], false],
		['uniswap v3', ['UniswapV3Pool.sol'], true],
	]) {
		const sources = paths.map((path) => ({ path, content: readFileSync(new URL(path, fixtures), 'utf8') }))
		for (const cached of [false, true]) {
			const job = { sources, optimize, cached, samples: smoke ? 2 : cached ? 25 : 6, warmup: smoke ? 1 : 3 }
			const rustNs = []
			const zigNs = []
			let reference
			for (let round = 0; round < (smoke ? 1 : 4); round++) {
				const left = round % 2 ? zig([job])[0] : rust(job)
				const right = round % 2 ? rust(job) : zig([job])[0]
				compare(left, right, name)
				if (reference) assert.deepEqual(left.result, reference)
				reference = left.result
				rustNs.push(...(round % 2 ? right : left).ns)
				zigNs.push(...(round % 2 ? left : right).ns)
			}
			report.push({ name, cached, rust: stats(rustNs), zig: stats(zigNs) })
		}
	}
	console.log(JSON.stringify({ solc: version, node: process.version, smoke, milliseconds: report }, null, 2))
}

try {
	if (differential) fuzz()
	else bench()
} finally {
	rmSync(root, { recursive: true, force: true })
}
