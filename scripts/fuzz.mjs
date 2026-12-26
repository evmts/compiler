import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import binding from '../libs/compiler/build/index.js'
import { checkFuzzCase } from './compilation.mjs'

const root = mkdtempSync(join(tmpdir(), 'compiler-fuzz-'))
try {
	const open = (cacheEnabled) =>
		binding.Compiler.fromRoot(root, {
			solcVersion: '0.8.30',
			cacheEnabled,
			solcSettings: { metadata: { bytecodeHash: 'none' } },
		})
	const compilers = { uncached: open(false), cached: open(true), reopen: () => open(true) }
	let seed = 0xc0ffee
	for (let i = 0; i < 512; i++) {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
		const expr = '('.repeat(seed % 23) + seed + ')'.repeat(seed % 23)
		const bad = ['', ' +', ' /*', ')'][i % 4]
		const sources = {
			'F.sol': `contract F { function f() public pure returns(uint) { return ${expr}${bad}; } }`,
		}
		checkFuzzCase(compilers, sources, bad !== '', i)
	}
	console.log('512 Solidity cases passed')
} finally {
	rmSync(root, { recursive: true, force: true })
}
