// Run with `node --test smoke.mjs`. Needs the built binding and solc 0.8.30, no network.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { compareLayouts, readLayout } from './storage-layout.mjs'

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8')
const check = (...args) =>
	spawnSync(process.execPath, ['check-upgrade.mjs', ...args], {
		cwd: fileURLToPath(new URL('.', import.meta.url)),
		encoding: 'utf8',
	})

for (const [candidate, status] of [
	['v2-unsafe', 1],
	['v2', 0],
]) {
	test(`v1 -> ${candidate} exits ${status} and prints what the README shows`, () => {
		const run = check('contracts/v1', `contracts/${candidate}`, 'RewardsVault')
		assert.equal(run.stdout, read(`expected/${candidate}.txt`), run.stderr)
		assert.equal(run.status, status)
		assert.ok(read('README.md').includes(`\`\`\`text\n${run.stdout}\`\`\``), `README.md does not show ${candidate}.txt`)
	})
}

test('a check that cannot run exits 2, so CI never takes it for a pass', () => {
	const run = check('contracts/v1', 'contracts/v2', 'Vault')
	assert.equal(run.stdout, '')
	assert.equal(
		run.stderr,
		'Cannot read the layout from contracts/v1: Expected one contract named Vault, found 0 among: RewardsVault, VaultBase\n',
	)
	assert.equal(run.status, 2)
})

// Every case replaces the same deployed contract. The value is the list of unsafe changes that it must report.
const deployed =
	'struct Point { uint128 x; } contract T { uint256 a; uint256 b; Point[] list; mapping(uint256 => Point) map; }'
const cases = {
	'unrelated code that renumbers the AST': [
		'function f() pure returns (uint256) { return 1; } struct Point { uint128 x; } contract T { uint256 a; uint256 b; Point[] list; mapping(uint256 => Point) map; }',
		[],
	],
	'two variables of one type that swap places': [
		'struct Point { uint128 x; } contract T { uint256 b; uint256 a; Point[] list; mapping(uint256 => Point) map; }',
		['moved a', 'moved b'],
	],
	'a type that changes in place': [
		'struct Point { uint128 x; } contract T { uint256 a; int256 b; Point[] list; mapping(uint256 => Point) map; }',
		['retyped b'],
	],
	'a variable that is deleted': [
		'struct Point { uint128 x; } contract T { uint256 a; uint256 c; Point[] list; mapping(uint256 => Point) map; }',
		['removed b'],
	],
	'a struct that grows inside its slot': [
		'struct Point { uint128 x; uint128 y; } contract T { uint256 a; uint256 b; Point[] list; mapping(uint256 => Point) map; }',
		[],
	],
	'a struct that outgrows its array elements': [
		'struct Point { uint128 x; uint256 y; } contract T { uint256 a; uint256 b; Point[] list; mapping(uint256 => Point) map; }',
		['retyped list'],
	],
}

for (const [name, [candidate, expected]] of Object.entries(cases)) {
	test(`${name}: ${expected.length ? expected.join(', ') : 'safe'}`, () => {
		const [before, after] = [deployed, candidate].map((source) => readLayout({ 'T.sol': source }, 'T'))
		const unsafe = compareLayouts(before, after).filter((change) => change.fixes)
		assert.deepEqual(
			unsafe.map(({ kind, path }) => `${kind} ${path}`),
			expected,
		)
	})
}

test('a contract without storage variables is an error, not a safe upgrade', () => {
	assert.throws(() => readLayout({ 'T.sol': 'contract T {}' }, 'T'), /T has no storage variables to compare/)
})
