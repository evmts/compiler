import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { artifact, compileJson, compileVariants, discover, errorsOf, makeInput, plainSources, select } from './variants.mjs'
import { observe, same } from './evm.mjs'
import { compileEach, compileOnce, original } from './campaign.mjs'
import { createPool } from './pool.mjs'
import { erc721a, ozMath, vault } from './subjects.mjs'

let pool
before(() => { pool = createPool(4) })
after(() => pool.close())

/** Full observation of every variant (outputs, revert data, logs, storage) vs its own ordinary compile. */
async function differential(project) {
	const mutants = await discover(project)
	const built = await compileVariants(project, mutants)
	const { golden } = await original(project)
	const stats = { variants: mutants.length, solcRuns: built.compiles, compared: 0, invalidAlone: 0, onlyValidAlone: 0, mismatches: [], neighbourTried: 0, neighbourDetected: 0, differFromOriginal: 0 }
	for (const image of built.images) assert.ok(same(await observe(select(image, 0), image.methods, project.script), golden), 'variant 0 is the original')
	const queue = [...mutants]
	await Promise.all(Array.from({ length: 4 }, async () => {
		for (let m; (m = queue.shift()); ) {
			const out = await pool.compile(makeInput(project, plainSources(project, m)))
			const art = !errorsOf(out).length && artifact(project, out)
			const image = built.imageOf(m.id)
			if (!art) { stats.invalidAlone++; if (image) stats.mismatches.push(m); continue }
			if (!image) { stats.onlyValidAlone++; continue }
			const expected = await observe(Buffer.from(art.bytecode, 'hex'), art.methods, project.script)
			const got = await observe(select(image, m.id), image.methods, project.script)
			stats.compared++
			if (!same(expected, got)) stats.mismatches.push(m)
			if (!same(expected, golden)) {
				stats.differFromOriginal++
				// Negative control: patching in the neighbour's id must normally be noticed.
				if (image.ids.has(m.id + 1)) {
					stats.neighbourTried++
					if (!same(expected, await observe(select(image, m.id + 1), image.methods, project.script))) stats.neighbourDetected++
				}
			}
		}
	}))
	return stats
}

const suites = process.env.QUICK ? [vault()] : [vault(), vault({ viaIR: true }), vault({ optimizer: { enabled: false } }), ozMath()]
if (process.env.COMPILER_REPO) suites.push(erc721a(process.env.COMPILER_REPO))
for (const p of suites) {
	test(`every variant equals its own compile: ${p.name} ${JSON.stringify(p.settings ?? {})}`, async (t) => {
		const s = await differential(p)
		t.diagnostic(JSON.stringify({ ...s, mismatches: s.mismatches.map((m) => `${m.line}: ${m.op}`) }))
		assert.deepEqual(s.mismatches, [])
		assert.ok(s.compared > 0 && s.differFromOriginal > 0)
		assert.ok(s.neighbourDetected > s.neighbourTried / 2, 'the comparison can tell variants apart')
	})
}

const tiny = (body, extra = {}) => ({ file: 'T.sol', contract: 'T', mutate: ['T.sol'], sources: { 'T.sol': `pragma solidity ^0.8.20; ${body}` }, script: { calls: [] }, ...extra })

test('invalid variants are blamed, removed and reported; the rest still work', async () => {
	const p = tiny('contract T { function f(uint256 a) external pure returns (uint256) { return a + 7; } }', { script: { calls: [[0, 'f(uint256)', 1]] } })
	const good = await discover(p)
	const bad = { ...good[0], id: 99, op: 'bad', replacement: 'a + "x"' }
	const { golden } = await original(p)
	const { result, built } = await compileOnce(p, [...good, bad], golden)
	assert.deepEqual(built.leftover.map((m) => m.id), [99])
	assert.equal(result.get(99), 'invalid')
	for (const m of good) assert.equal(result.get(m.id), 'killed')
	assert.throws(() => select(built.images[0], 99), RangeError)
})

test('compiler failures without a location split the set instead of losing variants', async () => {
	const p = vault(), mutants = await discover(p), { golden } = await original(p)
	const limited = (input) => ((input.sources['StakingVault.sol'].content.match(/address\(__V\)/g) ?? []).length > 30
		? { errors: [{ severity: 'error', message: 'Stack too deep.' }] } : compileJson(input))
	const split = await compileOnce(p, mutants, golden, limited)
	assert.ok(split.built.images.length > 2)
	assert.equal(split.built.leftover.length, 0)
	assert.deepEqual([...split.result].sort(), [...(await compileOnce(p, mutants, golden)).result].sort())
})

test('constructor and library variants are selectable; constants are not touched', async () => {
	const p = tiny('library L { function g(uint256 a) internal pure returns (uint256) { return a * 3; } } contract T { uint256 constant C = 2 + 3; uint256 public v; constructor(uint256 a) { v = L.g(a) + C; } }', { script: { constructorArgs: [4], calls: [[0, 'v()']] } })
	const mutants = await discover(p)
	assert.ok(!mutants.some((m) => m.replacement.includes('2')))
	const { golden } = await original(p)
	const { result } = await compileOnce(p, mutants, golden)
	assert.ok(mutants.length >= 4 && [...result.values()].every((v) => v === 'killed'))
})

test('unbraced if/else keeps its else branch', async () => {
	const p = tiny('contract T { uint256 public v; function f(uint256 a) external { if (a == 1) v = 1; else v = 2; } }', { script: { calls: [[0, 'f(uint256)', 1], [0, 'v()'], [0, 'f(uint256)', 5], [0, 'v()']] } })
	const mutants = await discover(p), { golden } = await original(p)
	const { result } = await compileOnce(p, mutants, golden)
	assert.deepEqual(result, await compileEach(p, mutants, golden))
})

test('known limit: selection code costs gas, so gasleft() is observable', async () => {
	const p = tiny('contract T { function f(uint256 a) external view returns (uint256) { uint256 g = gasleft(); a = a + 1; return g - gasleft(); } }', { script: { calls: [[0, 'f(uint256)', 1]] } })
	const built = await compileVariants(p, await discover(p)), { golden } = await original(p)
	assert.ok(!same(await observe(select(built.images[0], 0), built.images[0].methods, p.script), golden))
})
