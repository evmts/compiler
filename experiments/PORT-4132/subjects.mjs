import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { user } from './evm.mjs'

const require = createRequire(import.meta.url)
const U = (n) => BigInt(user(n).toString())
const read = (p) => readFileSync(p, 'utf8')

export function vault(settings) {
	return {
		name: 'StakingVault', file: 'StakingVault.sol', contract: 'StakingVault', mutate: ['StakingVault.sol'], settings,
		sources: { 'StakingVault.sol': read(new URL('./contracts/StakingVault.sol', import.meta.url)) },
		script: {
			constructorArgs: [500],
			calls: [
				[0, 'feeBps()'], [0, 'owner()'], [1, 'deposit(uint256)', 0], [1, 'deposit(uint256)', 1000], [0, 'reward(uint256)', 500], [1, 'reward(uint256)', 5],
				[2, 'deposit(uint256)', 700], [2, 'withdraw(uint256)', 10], [1, 'withdraw(uint256)', 300], [1, 'withdraw(uint256)', 9999], [1, 'shares(address)', U(1)],
				[2, 'approve(address,uint256)', U(3), 50], [3, 'transferFrom(address,address,uint256)', U(2), U(3), 60], [3, 'transferFrom(address,address,uint256)', U(2), U(3), 20],
				[2, 'allowance(address,address)', U(2), U(3)], [3, 'withdraw(uint256)', 5], [0, 'setPaused(bool)', 1], [1, 'deposit(uint256)', 50], [0, 'paused()'], [0, 'totalAssets()'],
				[0, 'totalShares()'], [0, 'feesAccrued()'], [0, 'project(uint256,uint256,uint256)', 10000, 300, 5], [0, 'project(uint256,uint256,uint256)', 1, 1, 33],
			],
		},
	}
}

/** OpenZeppelin Math behind a small harness: pure code, unchecked blocks and assembly. */
export function ozMath(settings) {
	const root = join(dirname(require.resolve('@openzeppelin/contracts/package.json')), 'utils')
	const f = 'utils/math/Math.sol'
	const max = 2n ** 256n - 1n
	const calls = []
	for (const [a, b] of [[7n, 3n], [3n, 7n], [0n, 5n], [max, 2n], [2n ** 128n, 2n ** 128n], [9n, 0n]]) {
		for (const fn of ['add', 'sub', 'mul', 'max', 'min', 'average', 'ceilDiv', 'inv']) calls.push([0, `${fn}(uint256,uint256)`, a, b])
		for (const fn of ['sqrt', 'log2', 'log10', 'log256']) calls.push([0, `${fn}(uint256)`, a])
		calls.push([0, 'mulDiv(uint256,uint256,uint256)', a, b, 5n], [0, 'mulDivUp(uint256,uint256,uint256)', a, b, 5n])
	}
	return {
		name: 'OpenZeppelin Math', file: 'H.sol', contract: 'H', mutate: [f], settings,
		sources: {
			[f]: read(join(root, 'math/Math.sol')), 'utils/math/SafeCast.sol': read(join(root, 'math/SafeCast.sol')), 'utils/Panic.sol': read(join(root, 'Panic.sol')),
			'H.sol': `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
import {Math} from "./${f}";
contract H {
${['add', 'sub', 'mul'].map((n) => `function ${n}(uint256 a, uint256 b) external pure returns (bool, uint256) { return Math.try${n[0].toUpperCase()}${n.slice(1)}(a, b); }`).join('\n')}
${['max', 'min', 'average', 'ceilDiv'].map((n) => `function ${n}(uint256 a, uint256 b) external pure returns (uint256) { return Math.${n}(a, b); }`).join('\n')}
function inv(uint256 a, uint256 b) external pure returns (uint256) { return Math.invMod(a, b); }
${['sqrt', 'log2', 'log10', 'log256'].map((n) => `function ${n}(uint256 a) external pure returns (uint256) { return Math.${n}(a); }`).join('\n')}
function mulDiv(uint256 a, uint256 b, uint256 c) external pure returns (uint256) { return Math.mulDiv(a, b, c); }
function mulDivUp(uint256 a, uint256 b, uint256 c) external pure returns (uint256) { return Math.mulDiv(a, b, c, Math.Rounding.Ceil); }
}` },
		script: { calls },
	}
}

/** The compiler repository's own ERC721A fixture. Pass the path to its checkout. */
export function erc721a(repo, settings) {
	const f = 'ERC721A.sol'
	return {
		name: 'repo fixture ERC721A', file: 'H.sol', contract: 'H', mutate: [f], settings,
		sources: {
			[f]: read(join(repo, 'libs/compiler/test/fixtures/contracts/ERC721A.sol')),
			'H.sol': `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.4;
import "./ERC721A.sol";
contract H is ERC721A {
constructor() ERC721A("Apes", "APE") {}
function mint(uint256 n) external { _mint(msg.sender, n); }
function burn(uint256 id) external { _burn(id, true); }
}` },
		script: {
			calls: [
				[1, 'name()'], [1, 'mint(uint256)', 0], [1, 'mint(uint256)', 4], [2, 'mint(uint256)', 2], [1, 'balanceOf(address)', U(1)], [1, 'balanceOf(address)', 0], [0, 'ownerOf(uint256)', 3], [0, 'ownerOf(uint256)', 77],
				[1, 'approve(address,uint256)', U(3), 1], [3, 'getApproved(uint256)', 1], [3, 'transferFrom(address,address,uint256)', U(1), U(3), 1], [3, 'transferFrom(address,address,uint256)', U(1), U(3), 2],
				[1, 'setApprovalForAll(address,bool)', U(2), 1], [1, 'isApprovedForAll(address,address)', U(1), U(2)], [2, 'transferFrom(address,address,uint256)', U(1), U(2), 2], [1, 'burn(uint256)', 0], [2, 'burn(uint256)', 3], [3, 'burn(uint256)', 4],
				[0, 'totalSupply()'], [0, 'ownerOf(uint256)', 0], [0, 'ownerOf(uint256)', 1], [0, 'ownerOf(uint256)', 2], [0, 'supportsInterface(bytes4)', 0x80ac58cdn << 224n], [0, 'tokenURI(uint256)', 1],
			],
		},
	}
}
