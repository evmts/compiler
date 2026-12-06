import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import binding from '../libs/compiler/build/index.js'

const root = mkdtempSync(join(tmpdir(), 'compiler-fuzz-'))
try {
	const compilers = [false, true].map((cacheEnabled) =>
		binding.Compiler.fromRoot(root, { solcVersion: '0.8.30', cacheEnabled, solcSettings: { metadata: { bytecodeHash: 'none' } } }),
	)
	let seed = 0xc0ffee
	for (let i = 0; i < 512; i++) {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
		const expr = '('.repeat(seed % 23) + seed + ')'.repeat(seed % 23)
		const bad = ['', ' +', ' /*', ')'][i % 4]
		const sources = {
			'F.sol': `contract F { function f() public pure returns(uint) { return ${expr}${bad}; } }`,
		}
		const results = compilers.map((compiler) => {
			const out = compiler.compileSources(sources)
			assert.equal(out.hasCompilerErrors(), bad !== '', `case ${i}`)
			if (bad) return out.diagnostics.map((d) => d.message)
			const hex = Object.values(out.artifacts).find((a) => a.contracts.F).contracts.F.deployedBytecode.hex
			assert.match(hex, /^0x[\da-f]+$/)
			return hex
		})
		assert.deepEqual(results[0], results[1], `case ${i}`)
	}
	console.log('512 Solidity cases passed')
} finally {
	rmSync(root, { recursive: true, force: true })
}
