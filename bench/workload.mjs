import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'

function percentile(sorted, p) {
	if (sorted.length === 0) return 0
	const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
	return sorted[idx]
}

export function register(name, warmupRuns, sampleRuns, fn, verify, now = () => performance.now()) {
	for (let w = 0; w < warmupRuns; w++) {
		verify(fn())
	}
	const samplesMs = []
	return { sampleRuns, sample, report }
	function sample() {
		const started = now()
		const actual = fn()
		const elapsed = now() - started
		verify(actual)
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

export function checkedBytecode(output) {
	assert.equal(output.hasCompilerErrors(), false, JSON.stringify(output.diagnostics))
	const contracts = Object.assign({}, ...Object.values(output.artifacts).map((artifact) => artifact.contracts))
	const bytecode = [contracts.Counter.deployedBytecode.hex, contracts.Greeter.deployedBytecode.hex]
	for (const hex of bytecode) assert.match(hex, /^0x[\da-f]+$/)
	return bytecode
}
