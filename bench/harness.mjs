import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'

function percentile(sorted, p) {
	if (sorted.length === 0) return 0
	const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
	return sorted[idx]
}

export function register(name, warmupRuns, sampleRuns, operation, inspect, options = {}) {
	const { expected = inspect(operation()), now = () => performance.now() } = options
	const verify = (result) => assert.deepEqual(inspect(result), expected, name)

	for (let w = 0; w < warmupRuns; w++) {
		verify(operation())
	}
	const samplesMs = []
	return { sampleRuns, sample, report }
	function sample() {
		const started = now()
		const result = operation()
		const elapsed = now() - started
		verify(result)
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
