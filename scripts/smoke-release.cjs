// Copy this script outside the workspace before running it.
const assert = require('node:assert/strict')
const { Compiler, Ast, Contract } = require('@tevm/compiler-rs')
for (const api of [Compiler, Ast, Contract]) assert.equal(typeof api, 'function')
if (process.argv.includes('--compile')) {
	const compiler = new Compiler({ cacheEnabled: false, solcVersion: '0.8.30' })
	const result = compiler.compileSources({
		'Probe.sol': 'pragma solidity 0.8.30; contract Probe { uint public answer = 42; }',
	})
	assert.equal(result.hasCompilerErrors(), false, JSON.stringify(result.diagnostics))
	const probe = result.artifacts['Probe.sol'].contracts.Probe
	assert.match(probe.deployedBytecode.hex, /^0x[\da-f]+$/)
	assert.ok(probe.abi.some((entry) => entry.name === 'answer'))
}
