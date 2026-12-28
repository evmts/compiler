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

test('a partial compilation run cannot report the requested sample count', () => {
	let clock = 0
	const workload = register(
		'compile',
		0,
		2,
		() => ++clock,
		(n) => assert.ok(n > 0),
		() => clock,
	)
	workload.sample()
	assert.throws(workload.report, /compile.*1 of 2/)
	workload.sample()
	assert.equal(workload.report().meanMs, 1)
	assert.throws(workload.sample, /compile.*2 samples/)
	assert.equal(clock, 2)
})

test('reject clock regressions and half bytes before scoring', () => {
	const clock = [9, 8]
	const workload = register(
		'stitch',
		0,
		1,
		() => 7,
		(n) => assert.equal(n, 7),
		() => clock.shift(),
	)
	assert.throws(workload.sample, /stitch.*duration/)
	const Counter = { deployedBytecode: { hex: '0xabc' } }
	const Greeter = { deployedBytecode: { hex: '0xab' } }
	assert.throws(() =>
		checkedBytecode({
			hasCompilerErrors: () => false,
			artifacts: { fixture: { contracts: { Counter, Greeter } } },
		}),
	)
})
