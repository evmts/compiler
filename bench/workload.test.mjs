import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkedBytecode, register } from './workload.mjs'

test('verification runs on warmups and samples but contributes no time', () => {
	let clock = 0
	let checks = 0
	const workload = register(
		'example',
		1,
		2,
		() => {
			clock += 4
			return { nodes: [42] }
		},
		(unit) => {
			assert.deepEqual(unit, { nodes: [42] })
			checks++
			clock += 100
		},
		() => clock,
	)
	assert.equal(checks, 1)
	workload.sample()
	workload.sample()
	assert.equal(checks, 3)
	const report = workload.report()
	assert.equal(report.meanMs, 4)
	assert.equal(report.p95Ms, 4)
	assert.equal(report.opsPerSec, 250)
})

test('a changed compilation result fails even after a successful warmup', () => {
	const Counter = { deployedBytecode: { hex: '0x01' } }
	const Greeter = { deployedBytecode: { hex: '0x02' } }
	const compile = () => ({
		hasCompilerErrors: () => false,
		artifacts: { fixture: { contracts: { Counter, Greeter } } },
	})
	const reference = checkedBytecode(compile())
	const workload = register('compile', 1, 1, compile, (output) => assert.deepEqual(checkedBytecode(output), reference))
	Greeter.deployedBytecode.hex = '0x03'
	assert.throws(workload.sample, assert.AssertionError)
})
