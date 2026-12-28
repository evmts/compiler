import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import binding from '../libs/compiler/build/index.js'

const root = mkdtempSync(join(tmpdir(), 'compiler-fuzz-'))
// Sources and projects under one root share a cache, so the project checks need their own to start cold.
const projectRoot = mkdtempSync(join(tmpdir(), 'compiler-fuzz-project-'))
try {
	const open = (cacheEnabled, dir = root) =>
		binding.Compiler.fromRoot(dir, {
			solcVersion: '0.8.30',
			cacheEnabled,
			solcSettings: { metadata: { bytecodeHash: 'none' } },
		})
	const uncached = open(false)
	const cached = open(true)
	const cachedProject = open(true, projectRoot)
	let seed = 0xc0ffee
	for (let i = 0; i < 512; i++) {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
		const expr = '('.repeat(seed % 23) + seed + ')'.repeat(seed % 23)
		const bad = ['', ' +', ' /*', ')'][i % 4]
		const sources = {
			'F.sol': `contract F { function f() public pure returns(uint) { return ${expr}${bad}; } }`,
		}
		const check = (label, out) => {
			assert.equal(out.hasCompilerErrors(), bad !== '', `case ${i}, ${label}`)
			if (bad) return out.diagnostics.map((d) => d.message)
			const { creationBytecode, deployedBytecode, abi } = Object.values(out.artifacts).find((a) => a.contracts.F)
				.contracts.F
			assert.match(creationBytecode.hex, /^0x[\da-f]+$/)
			assert.match(deployedBytecode.hex, /^0x[\da-f]+$/)
			return { creation: creationBytecode.hex, deployed: deployedBytecode.hex, abi }
		}
		const expected = check('uncached', uncached.compileSources(sources))
		const same = (label, out) => assert.deepEqual(check(label, out), expected, `case ${i}, ${label}`)
		same('cold cache', cached.compileSources(sources))
		same('warm cache', cached.compileSources(sources))
		if (bad) continue
		// Only a project output says whether solc ran: artifactsJson lists the contracts this call compiled.
		writeFileSync(join(projectRoot, 'F.sol'), sources['F.sol'])
		const project = (label, compiler, hit) => {
			const out = compiler.compileProject()
			same(label, out)
			assert.equal(Object.keys(out.artifactsJson.contracts).length === 0, hit, `case ${i}, ${label}: cache hit`)
		}
		project('cold project', cachedProject, false)
		project('warm project', cachedProject, true)
		project('reopened project', open(true, projectRoot), true)
	}
	console.log('512 Solidity cases passed')
} finally {
	for (const dir of [root, projectRoot]) rmSync(dir, { recursive: true, force: true })
}
