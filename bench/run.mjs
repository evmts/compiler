import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(__dirname, '..')
const require = createRequire(import.meta.url)
const { Ast, Compiler } = require(join(repoRoot, 'libs/compiler/build/index.js'))

const args = new Set(process.argv.slice(2))
const smoke = args.has('--smoke') || process.env.BENCH_SMOKE === '1'
const jsonOut = args.has('--json')

const FIXTURES_DIR = join(repoRoot, 'libs/compiler/test/fixtures')
const SOLC_VERSION = '0.8.30'

const sources = {
	'Counter.sol': readFileSync(join(FIXTURES_DIR, 'contracts/Counter.sol'), 'utf8'),
	'Greeter.sol': readFileSync(join(FIXTURES_DIR, 'contracts/Greeter.sol'), 'utf8'),
}
const inlineSource = readFileSync(join(FIXTURES_DIR, 'contracts/InlineExample.sol'), 'utf8')
const functionFragment = readFileSync(join(FIXTURES_DIR, 'fragments/function_fragment.sol'), 'utf8')
const functionFragmentOverride = readFileSync(join(FIXTURES_DIR, 'fragments/function_fragment_override.sol'), 'utf8')

function percentile(sorted, p) {
	if (sorted.length === 0) return 0
	const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
	return sorted[idx]
}

function register(name, warmupRuns, sampleRuns, fn) {
	const expected = fn()
	const run = () => assert.deepEqual(fn(), expected)

	for (let w = 0; w < warmupRuns; w++) {
		run()
	}
	const samplesMs = []
	return { sampleRuns, sample, report }
	function sample() {
		const started = performance.now()
		run()
		const elapsed = performance.now() - started
		samplesMs.push(elapsed)
	}
	function report() {
		const totalMs = samplesMs.reduce((a, b) => a + b, 0)
		samplesMs.sort((a, b) => a - b)
		return {
			name,
			warmupRuns,
			sampleRuns,
			meanMs: totalMs / sampleRuns,
			iqrMs: percentile(samplesMs, 75) - percentile(samplesMs, 25),
			p50Ms: percentile(samplesMs, 50),
			p95Ms: percentile(samplesMs, 95),
			p99Ms: percentile(samplesMs, 99),
			opsPerSec: totalMs > 0 ? (sampleRuns * 1000) / totalMs : 0,
		}
	}
}

function compileAndCheck(compiler) {
	const output = compiler.compileSources(sources)
	assert.equal(output.hasCompilerErrors(), false, JSON.stringify(output.diagnostics))
	const contracts = Object.assign({}, ...Object.values(output.artifacts).map((artifact) => artifact.contracts))
	const bytecode = [contracts.Counter.deployedBytecode.hex, contracts.Greeter.deployedBytecode.hex]
	for (const hex of bytecode) assert.match(hex, /^0x[\da-f]+$/)
	return bytecode
}

const root = mkdtempSync(join(tmpdir(), 'tevm-compiler-bench-'))
try {
	const uncached = Compiler.fromRoot(root, {
		cacheEnabled: false,
		solcVersion: SOLC_VERSION,
		solcSettings: { metadata: { bytecodeHash: 'none' } },
	})
	const cached = Compiler.fromRoot(root, {
		cacheEnabled: true,
		solcVersion: SOLC_VERSION,
		solcSettings: { metadata: { bytecodeHash: 'none' } },
	})
	const expectedUncached = compileAndCheck(uncached)
	assert.deepEqual(compileAndCheck(cached), expectedUncached)

	const workloads = [
		register('Solidity compile (2 files, uncached)', smoke ? 1 : 3, smoke ? 4 : 12, () => {
			assert.deepEqual(compileAndCheck(uncached), expectedUncached)
		}),
		register('Solidity compile (2 files, warm cache)', smoke ? 2 : 5, smoke ? 8 : 30, () => {
			assert.deepEqual(compileAndCheck(cached), expectedUncached)
		}),
		register('AST stitch (Safe + Replace + validate)', smoke ? 1 : 3, smoke ? 4 : 12, () => {
			const ast = new Ast({ solcVersion: SOLC_VERSION })
				.fromSource(inlineSource)
				.injectShadow(functionFragment)
				.injectShadow(functionFragmentOverride, { resolveConflictStrategy: 'replace' })
				.validate()
			const unit = ast.sourceUnit()
			assert.ok(Array.isArray(unit.nodes) && unit.nodes.length > 0)
			return unit
		}),
		register('AST instrument (edge hooks + validate)', smoke ? 1 : 3, smoke ? 4 : 12, () => {
			const ast = new Ast({ solcVersion: SOLC_VERSION })
				.fromSource(inlineSource)
				.injectShadowAtEdges('get()', {
					before: 'uint256 __checkpoint = stored;',
					after: 'require(stored >= __checkpoint);',
				})
				.validate()
			const unit = ast.sourceUnit()
			assert.ok(Array.isArray(unit.nodes) && unit.nodes.length > 0)
			return unit
		}),
	]

	for (let i = 0; i < Math.max(...workloads.map((w) => w.sampleRuns)); i++) {
		for (const w of i % 2 ? [...workloads].reverse() : workloads) {
			if (i < w.sampleRuns) w.sample()
		}
	}
	const results = workloads.map((w) => w.report())
	if (jsonOut) {
		console.log(JSON.stringify({ smoke, solcVersion: SOLC_VERSION, results }, null, 2))
	} else {
		console.log(`@tevm/compiler-rs benchmark suite (solc=${SOLC_VERSION}, mode=${smoke ? 'smoke' : 'full'})`)
		console.log(
			'workload'.padEnd(42) +
				'IQR (ms)'.padStart(12) +
				'p50 (ms)'.padStart(12) +
				'p95 (ms)'.padStart(12) +
				'p99 (ms)'.padStart(12) +
				'ops/sec'.padStart(12) +
				'samples'.padStart(10),
		)
		console.log('-'.repeat(100))
		for (const r of results) {
			console.log(
				r.name.padEnd(42) +
					r.iqrMs.toFixed(2).padStart(12) +
					r.p50Ms.toFixed(2).padStart(12) +
					r.p95Ms.toFixed(2).padStart(12) +
					r.p99Ms.toFixed(2).padStart(12) +
					r.opsPerSec.toFixed(1).padStart(12) +
					String(r.sampleRuns).padStart(10),
			)
		}
	}
} finally {
	rmSync(root, { recursive: true, force: true })
}
