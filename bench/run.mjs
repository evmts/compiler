import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkedBytecode, register } from './workload.mjs'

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

function registerAst(name, fn) {
	const expected = fn()
	assert.ok(Array.isArray(expected.nodes) && expected.nodes.length > 0)
	return register(name, smoke ? 1 : 3, smoke ? 4 : 12, fn, (unit) => assert.deepEqual(unit, expected))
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
	const expectedUncached = checkedBytecode(uncached.compileSources(sources))
	const verifyCompile = (output) => assert.deepEqual(checkedBytecode(output), expectedUncached)
	verifyCompile(cached.compileSources(sources))

	const workloads = [
		register(
			'Solidity compile (2 files, uncached)',
			smoke ? 1 : 3,
			smoke ? 4 : 12,
			() => uncached.compileSources(sources),
			verifyCompile,
		),
		register(
			'Solidity compile (2 files, warm cache)',
			smoke ? 2 : 5,
			smoke ? 8 : 30,
			() => cached.compileSources(sources),
			verifyCompile,
		),
		registerAst('AST stitch (Safe + Replace + validate)', () => {
			const ast = new Ast({ solcVersion: SOLC_VERSION })
				.fromSource(inlineSource)
				.injectShadow(functionFragment)
				.injectShadow(functionFragmentOverride, { resolveConflictStrategy: 'replace' })
				.validate()
			return ast.sourceUnit()
		}),
		registerAst('AST instrument (edge hooks + validate)', () => {
			const ast = new Ast({ solcVersion: SOLC_VERSION })
				.fromSource(inlineSource)
				.injectShadowAtEdges('get()', {
					before: 'uint256 __checkpoint = stored;',
					after: 'require(stored >= __checkpoint);',
				})
				.validate()
			return ast.sourceUnit()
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
