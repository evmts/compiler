import assert from 'node:assert/strict'
import { test } from 'node:test'
import { register } from '../../bench/harness.mjs'
import { checkFuzzCase } from '../compilation.mjs'

function output(hit, hex = '0x60') {
	const contracts = { F: { creationBytecode: { hex: '0x01' }, deployedBytecode: { hex }, abi: [] } }
	return {
		hasCompilerErrors: () => false,
		artifactsJson: { contracts: hit ? {} : { 'F.sol': contracts } },
		artifacts: { 'F.sol': { contracts } },
	}
}

function replay(warm, reopened) {
	const sources = { 'F.sol': 'contract F {}' }
	const calls = []
	const compiler = (name, ...outputs) => ({
		compileSources(input) {
			assert.deepEqual(input, sources)
			calls.push(name)
			return outputs.shift()
		},
	})
	checkFuzzCase(
		{
			uncached: compiler('uncached', output(false)),
			cached: compiler('cached', output(false), warm),
			reopen: () => compiler('reopened', reopened),
		},
		sources,
		false,
		7,
	)
	assert.deepEqual(calls, ['uncached', 'cached', 'cached', 'reopened'])
}

test('differential checks require cache hits and intact contracts on both replays', () => {
	replay(output(true), output(true))
	assert.throws(() => replay(output(false), output(true)), /Expected a cache hit/)
	assert.throws(() => replay(output(true), output(false)), /Expected a cache hit/)
	assert.throws(() => replay(output(true, '0x61'), output(true)), /warm cache/)
	assert.throws(() => replay(output(true), output(true, '0x61')), /reopened cache/)
})

test('malformed cases compare diagnostics without replaying', () => {
	const failure = (message) => ({
		compileSources: () => ({ hasCompilerErrors: () => true, diagnostics: [{ message }] }),
	})
	const check = (message) =>
		checkFuzzCase({ uncached: failure('syntax'), cached: failure(message) }, { 'F.sol': '}' }, true, 8)
	check('syntax')
	assert.throws(() => check('different'), /case 8/)
})

test('timing excludes verification but rejects changed samples', () => {
	let time = 0
	let checks = 0
	let value = 1
	const operation = () => {
		time += 2
		return { nodes: [value] }
	}
	const inspect = (unit) => {
		checks++
		time += 1000
		return unit
	}
	const workload = register('fixture', 1, 2, operation, inspect, { now: () => time })
	workload.sample()
	workload.sample()
	const report = workload.report()
	assert.equal(checks, 4) // baseline + warmup + two samples
	assert.equal(report.meanMs, 2)
	assert.equal(report.p99Ms, 2)
	assert.equal(report.opsPerSec, 500)
	value++
	assert.throws(workload.sample, /fixture/)
})
