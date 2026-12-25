// SOLC=<path to solc 0.8.30> node --test test/engine.test.mjs
import assert from 'node:assert/strict'
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { sourceAddress } from '../src/content-address.mjs'
import { DeltaCompiler, execSolc } from '../src/engine.mjs'
import { session } from './differential.mjs'
import { fixture } from './fixture.mjs'
import { cleanBuild, compare } from './oracle.mjs'

const solc = process.env.SOLC
assert.ok(solc, 'set SOLC to a solc 0.8.30 binary')
const settings = { optimizer: { enabled: true, runs: 200 }, evmVersion: 'cancun' }

async function edited(path, from, to, extra = {}) {
	const files = fixture()
	const engine = new DeltaCompiler({ solc, settings, ...extra })
	assert.equal((await engine.update(files)).ok, true)
	assert.ok(files[path].includes(from))
	files[path] = files[path].replace(from, to)
	const result = await engine.update({ [path]: files[path] })
	assert.deepEqual(compare(engine, result, await cleanBuild(solc, settings, files)), [])
	return { engine, files, result, generated: result.stats.generated.map((id) => id.split(':')[1]).sort() }
}

test('comments cost no solc run, and embedded metadata hashes and source maps still move', async () => {
	const { result } = await edited('lib/Ray.sol', '\treturn Ray', '\t// a comment\n\n\treturn Ray')
	assert.equal(result.stats.solcRuns, 0)
})

test('a library function reaches only the contracts that name it, and what embeds them', async () => {
	assert.deepEqual((await edited('lib/Words.sol', 'string.concat(a,', 'string.concat(b, a,')).generated, ['Reader0', 'Reader1', 'Reader2', 'Words'])
	assert.deepEqual((await edited('modules/Vault1.sol', 'amount - FEE', 'amount - 2 * FEE')).generated, ['Factory1', 'Vault1'])
})

test('user defined operators and inherited code are followed', async () => {
	const { generated } = await edited('lib/Ray.sol', 'Ray.unwrap(a) - Ray.unwrap(b)', 'Ray.unwrap(a) - Ray.unwrap(b) - 1')
	for (const name of ['Reader0', 'Reader1', 'Reader2']) assert.ok(generated.includes(name))
	const base = await edited('base/Owned.sol', 'return ++nonce', 'return nonce += 2')
	for (const name of ['Guarded', 'Vault0', 'Factory0']) assert.ok(base.generated.includes(name))
	assert.ok(!base.generated.includes('Reader0'))
})

test('documentation edits are analysed but generate no code', async () => {
	const { result } = await edited('modules/IVault0.sol', 'Deposits for the caller', 'Takes a deposit')
	assert.ok(result.stats.analysedFiles > 0)
	assert.deepEqual(result.stats.generated, [])
})

test('a comment that steers code generation counts as code', async () => {
	const { generated } = await edited('lib/Words.sol', '/// @solidity memory-safe-assembly', '')
	assert.ok(generated.includes('Vault0'))
})

test('errors are reported, hide artifacts, and undo restores them without code generation', async () => {
	const files = fixture()
	const engine = new DeltaCompiler({ solc, settings })
	await engine.update(files)
	const path = 'lib/Ledger.sol'
	const broken = await engine.update({ [path]: files[path].replace('book.total += amount', 'book.total += missing') })
	assert.equal(broken.ok, false)
	assert.match(broken.diagnostics[0].message, /Undeclared identifier/)
	assert.equal(engine.artifact(path, 'Ledger'), null)
	const repaired = await engine.update({ [path]: files[path] })
	assert.deepEqual(repaired.stats.generated, [])
	assert.deepEqual(compare(engine, repaired, await cleanBuild(solc, settings, files)), [])
})

test('contract size warnings survive edits that do and do not reuse the contract', async () => {
	const big = (note) =>
		`// SPDX-License-Identifier: MIT\npragma solidity ^0.8.20;\n${note}contract Big { function f() external pure returns (bytes memory) { return hex"${'ab'.repeat(25000)}"; } }\ncontract Small { uint256 public a = 1; }\n`
	const files = { 'Big.sol': big('') }
	const engine = new DeltaCompiler({ solc, settings })
	await engine.update(files)
	for (const next of [big('// moved\n'), big('// moved\n').replace('a = 1', 'a = 2'), big('/// doc\n')]) {
		files['Big.sol'] = next
		const result = await engine.update(files)
		assert.ok(result.diagnostics.some((d) => d.errorCode === '5574'))
		assert.deepEqual(compare(engine, result, await cleanBuild(solc, settings, files)), [])
	}
})

test('source addresses match solc at chunk boundaries', async () => {
	for (const size of [40, 4096, 4097, 262144, 262145, 524289, 528384]) {
		const content = 'contract A {} //'.padEnd(size, 'x')
		const out = await execSolc(solc, { language: 'Solidity', sources: { a: { content } }, settings: { outputSelection: { '*': { '*': ['metadata'] } } } })
		const { keccak256, urls } = JSON.parse(out.contracts.a.A.metadata).sources.a
		assert.deepEqual(sourceAddress(Buffer.from(content)), { keccak256, urls }, `size ${size}`)
	}
})

for (const [label, extra] of [['legacy pipeline', {}], ['via IR', { viaIR: true }], ['parallel solc', { jobs: 3 }]]) {
	test(`random edit session equals clean builds (${label})`, async () => {
		const { jobs = 1, ...more } = extra
		const tally = await session({ solc, settings: { ...settings, ...more }, files: fixture(2), seed: 7, steps: 40, jobs })
		assert.deepEqual(tally.mismatches, [])
		assert.ok(tally.contractsChecked > 100 && tally.failedBuilds > 0 && tally.failedBuilds < 30)
	})
}

// Negative controls: the comparison must catch an engine whose dependency tracking is broken.
// Rebasing a source map onto code that is gone throws, which counts as caught.
for (const [label, file, from, to] of [
	['library members are ignored', 'engine.mjs', 'if (taken.has(m) ||', 'if (true ||'],
	['reached declarations are ignored', 'engine.mjs', 'enter(decl, full?.has(name) ?? false)', 'void 0'],
	['bases and `new` count as mere type uses', 'engine.mjs', 'full?.has(name) ?? false', 'false'],
	['metadata hashes are not rebased', 'engine.mjs', 'if (hash) object =', 'if (false) object ='],
]) {
	test(`control: detects when ${label}`, async () => {
		const dir = mkdtempSync(join(tmpdir(), 'delta-control-'))
		const source = new URL('../src/', import.meta.url)
		for (const name of ['engine.mjs', 'model.mjs', 'content-address.mjs']) copyFileSync(new URL(name, source), join(dir, name))
		const original = readFileSync(join(dir, file), 'utf8')
		assert.equal(original.split(from).length, 2)
		writeFileSync(join(dir, file), original.replace(from, to))
		const { DeltaCompiler: Engine } = await import(pathToFileURL(join(dir, 'engine.mjs')).href)
		const files = fixture()
		const engine = new Engine({ solc, settings })
		await engine.update(files)
		const changes = {
			'lib/Words.sol': files['lib/Words.sol'].replace('string.concat(a,', 'string.concat(b, a,'),
			'modules/Vault0.sol': files['modules/Vault0.sol'].replace('amount - FEE', 'amount - 2 * FEE'),
		}
		const result = await engine.update(changes)
		const clean = await cleanBuild(solc, settings, { ...files, ...changes })
		let caught
		try {
			caught = compare(engine, result, clean).length > 0
		} catch (error) {
			caught = /cannot rebase/.test(error.message)
		}
		assert.ok(caught)
	})
}
