import { beforeAll, describe, expect, test } from 'bun:test'
import { createMemoryClient } from '@tevm/memory-client'
import { Ast, Compiler } from '../build/index.js'

// `ast.spec.ts` checks the shape of trees produced by `injectShadowAtEdges`. These tests run the
// recompiled bytecode instead, since the promise to callers is about execution: `before` runs once on
// entry, `after` runs once before every return and on fallthrough, and the function still behaves the same.
//
// Contracts append digits to `trace`, so a trace reads as the order in which things ran:
// 1 = `before` hook, 2 = `after` hook, anything else = original body.
const SOLC_VERSION = '0.8.30'
const HOOKS = { before: 'mark(1);', after: 'mark(2);' }

type Hex = `0x${string}`
type Hooks = Parameters<Ast['injectShadowAtEdges']>[1]

const compileContract = (source: string, name: string, edges?: { selector: string; hooks: Hooks }) => {
	const ast = new Ast({ solcVersion: SOLC_VERSION, instrumentedContract: name }).fromSource(source)
	const output = edges
		? ast.injectShadowAtEdges(edges.selector, edges.hooks).compile()
		: new Compiler({ solcVersion: SOLC_VERSION }).compileSource(source)
	if (output.hasCompilerErrors()) {
		throw new Error(`Failed to compile ${name}: ${output.errors.map((e) => e.formattedMessage).join(', ')}`)
	}
	const contract = output.artifact.contracts[name]!
	return {
		abi: contract.abi! as any[],
		creationBytecode: contract.creationBytecode!.hex as Hex,
		deployedBytecode: contract.deployedBytecode!.hex as Hex,
	}
}

type Compiled = ReturnType<typeof compileContract>

/** Put the runtime bytecode at a fresh address with empty storage and return helpers to drive it. */
const install = async (contract: Compiled) => {
	const client = createMemoryClient()
	const to: Hex = `0x${'c0'.repeat(20)}`
	await client.tevmSetAccount({ address: to, deployedBytecode: contract.deployedBytecode })
	const call = async (functionName: string, ...args: unknown[]) => {
		const result = await client.tevmContract({
			to,
			abi: contract.abi,
			functionName,
			args,
			addToBlockchain: true,
			throwOnFail: false,
		} as any)
		return { data: result.data as unknown, reverted: (result.errors?.length ?? 0) > 0 }
	}
	const read = async (functionName: string) => {
		const { data, reverted } = await call(functionName)
		if (reverted) throw new Error(`Reading ${functionName} reverted`)
		return data as bigint
	}
	const send = async (data: Hex, value = 0n) => {
		await client.tevmCall({ to, data, value, skipBalance: true, addToBlockchain: true })
	}
	return { call, read, send }
}

beforeAll(() => {
	if (!Compiler.isSolcVersionInstalled(SOLC_VERSION)) {
		throw new Error(`Solc ${SOLC_VERSION} must be installed before running edge execution tests.`)
	}
})

describe('injectShadowAtEdges execution: control flow', () => {
	const ROUTER = `
		// SPDX-License-Identifier: MIT
		pragma solidity ^0.8.30;
		contract Router {
			uint256 public trace;
			function mark(uint256 digit) internal { trace = trace * 10 + digit; }

			function probe(uint256 mode) external pure returns (uint256) {
				if (mode == 1) revert("probe");
				if (mode == 2) assert(false);
				return 77;
			}

			function route(uint256 path) external returns (uint256 result) {
				mark(3);
				if (path == 0) { mark(4); return 100; }
				if (path == 1) return 101;
				else if (path == 2) return 102;
				else if (path == 3) { { mark(4); return 103; } }
				if (path == 4 || path == 5)
					if (path == 4) return 104;
					else return 105;
				for (uint256 i = 0; i < 3; i++) {
					if (path != 6) break;
					mark(5);
					if (i == 1) return 106;
				}
				for (; path == 7; ) return 107;
				while (path == 8) return 108;
				do { if (path == 9) return 109; } while (false);
				unchecked { if (path == 10) return path - 11 + 111; }
				if (path >= 11 && path <= 13) {
					try this.probe(path - 11) returns (uint256 value) {
						return value;
					} catch Error(string memory) {
						mark(6);
						return 112;
					} catch {
						mark(7);
						return 113;
					}
				}
				if (path == 14) mark(8);
				result = 999;
				if (path == 16) return 116;
			}
		}
	`

	let original: Compiled
	let instrumented: Compiled
	beforeAll(() => {
		original = compileContract(ROUTER, 'Router')
		instrumented = compileContract(ROUTER, 'Router', { selector: 'route(uint256)', hooks: HOOKS })
	})

	// `body` is what the original function traces, written out by hand from the source above.
	const cases: Array<[label: string, path: bigint, value: bigint, body: string]> = [
		['braced if', 0n, 100n, '34'],
		['unbraced if', 1n, 101n, '3'],
		['unbraced else-if', 2n, 102n, '3'],
		['nested bare block', 3n, 103n, '34'],
		['nested unbraced if', 4n, 104n, '3'],
		['dangling else', 5n, 105n, '3'],
		['return on a later for iteration', 6n, 106n, '355'],
		['unbraced for', 7n, 107n, '3'],
		['unbraced while', 8n, 108n, '3'],
		['do-while', 9n, 109n, '3'],
		['unchecked block keeps wrapping arithmetic', 10n, 110n, '3'],
		['try success', 11n, 77n, '3'],
		['catch Error', 12n, 112n, '36'],
		['catch-all', 13n, 113n, '37'],
		['fallthrough after an unbraced non-return branch', 14n, 999n, '38'],
		['fallthrough past a trailing conditional return', 15n, 999n, '3'],
		['trailing conditional return', 16n, 116n, '3'],
	]

	test.each(cases)(
		'%s',
		async (_label, path, value, body) => {
			const plain = await install(original)
			expect(await plain.call('route', path)).toEqual({ data: value, reverted: false })
			expect(String(await plain.read('trace'))).toBe(body)

			const hooked = await install(instrumented)
			expect(await hooked.call('route', path)).toEqual({ data: value, reverted: false })
			expect(String(await hooked.read('trace'))).toBe(`1${body}2`)
		},
		30_000,
	)
})

describe('injectShadowAtEdges execution: invariants', () => {
	// `mint` over-credits on its early-return path only, which is what an invariant hook is meant to catch.
	const TOKEN = `
		// SPDX-License-Identifier: MIT
		pragma solidity ^0.8.30;
		contract Token {
			uint256 public totalSupply;
			function mint(uint256 amount, bool bonus) external returns (bool) {
				if (bonus) {
					totalSupply += amount + 1;
					return true;
				}
				totalSupply += amount;
				return true;
			}
		}
	`

	test('runs the exit hook once even when the entry hook returns early', async () => {
		const source = 'contract Early { uint public trace; function f(uint x) external returns (uint) { return x; } }'
		const c = await install(
			compileContract(source, 'Early', {
				selector: 'f(uint256)',
				hooks: { before: 'if (x == 0) return 7;', after: 'trace++;' },
			}),
		)
		expect(await c.call('f', 0n)).toEqual({ data: 7n, reverted: false })
		expect(await c.read('trace')).toBe(1n)
		expect(await c.call('f', 5n)).toEqual({ data: 5n, reverted: false })
		expect(await c.read('trace')).toBe(2n)
	}, 30_000)

	test('after hooks see before locals and parameters, and a failed check rolls the call back', async () => {
		const token = await install(
			compileContract(TOKEN, 'Token', {
				selector: 'mint(uint256, bool)',
				hooks: {
					before: ['uint256 __before = totalSupply;', 'uint256 __expected = __before + amount;'],
					after: 'require(totalSupply == __expected, "supply");',
				},
			}),
		)

		expect(await token.call('mint', 5n, false)).toEqual({ data: true, reverted: false })
		expect(await token.read('totalSupply')).toBe(5n)

		expect((await token.call('mint', 7n, true)).reverted).toBe(true)
		expect(await token.read('totalSupply')).toBe(5n)
	}, 30_000)
})

describe('injectShadowAtEdges execution: selectors', () => {
	const ENTRY = `
		// SPDX-License-Identifier: MIT
		pragma solidity ^0.8.30;
		contract Entry {
			uint256 public trace;
			function mark(uint256 digit) internal { trace = trace * 10 + digit; }
			constructor() { mark(3); }
			receive() external payable { mark(4); }
			fallback() external payable { mark(5); }
			function run(uint256) external { mark(6); }
			function run(address) external { mark(7); }
			function run(uint256[] calldata) external { mark(8); }
		}
	`
	const ADDRESS: Hex = `0x${'11'.repeat(20)}`
	const uninstrumented = { receive: '4', fallback: '5', uint: '6', address: '7', array: '8' }

	const cases: Array<[selector: string, hooked: Partial<typeof uninstrumented>]> = [
		['receive', { receive: '142' }],
		['fallback', { fallback: '152' }],
		['run(uint)', { uint: '162' }],
		['run(address)', { address: '172' }],
		['run(uint256[])', { array: '182' }],
	]

	test.each(cases)(
		'%s instruments that entry point and no other',
		async (selector, hooked) => {
			const contract = compileContract(ENTRY, 'Entry', { selector, hooks: HOOKS })
			// Pick overloads by ABI entry so that the call itself cannot be ambiguous.
			const overload = (type: string): Compiled => ({
				...contract,
				abi: contract.abi.filter((item) => item.name !== 'run' || item.inputs[0].type === type),
			})
			const traceOf = async (
				target: Compiled,
				act: (entry: Awaited<ReturnType<typeof install>>) => Promise<unknown>,
			) => {
				const entry = await install(target)
				await act(entry)
				return String(await entry.read('trace'))
			}

			expect({
				receive: await traceOf(contract, (entry) => entry.send('0x', 1n)),
				fallback: await traceOf(contract, (entry) => entry.send('0xdeadbeef')),
				uint: await traceOf(overload('uint256'), (entry) => entry.call('run', 1n)),
				address: await traceOf(overload('address'), (entry) => entry.call('run', ADDRESS)),
				array: await traceOf(overload('uint256[]'), (entry) => entry.call('run', [1n, 2n])),
			}).toEqual({ ...uninstrumented, ...hooked })
		},
		30_000,
	)

	test('constructor hooks run during deployment', async () => {
		const deployTrace = async (contract: Compiled) => {
			const client = createMemoryClient()
			const { createdAddress } = await client.tevmDeploy({
				abi: contract.abi,
				bytecode: contract.creationBytecode,
				addToBlockchain: true,
			} as any)
			const { data } = await client.tevmContract({
				to: createdAddress!,
				abi: contract.abi,
				functionName: 'trace',
			} as any)
			return String(data)
		}

		expect(await deployTrace(compileContract(ENTRY, 'Entry'))).toBe('3')
		expect(await deployTrace(compileContract(ENTRY, 'Entry', { selector: 'constructor', hooks: HOOKS }))).toBe('132')
	}, 30_000)
})
