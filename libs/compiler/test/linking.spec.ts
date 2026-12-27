import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { createMemoryClient } from '@tevm/memory-client'
import { Compiler, Contract } from '../build/index.js'

const CONTRACTS_DIR = join(__dirname, 'fixtures', 'contracts')
const CONSUMER_PATH = join(CONTRACTS_DIR, 'LibraryConsumer.sol')
const MATH_PATH = join(CONTRACTS_DIR, 'MathLib.sol')
const FILES = [CONSUMER_PATH, MATH_PATH] as const
const ADDRESS = '0x00112233445566778899aabbccddeeff00112233'

// Compile-time linking changes the metadata hash, so bytecode can only be compared without it.
const NO_METADATA = { metadata: { bytecodeHash: 'none', cborMetadata: false } } as const

// Two libraries that share a name, one of which only the constructor calls.
const AMBIGUOUS_SOURCES = {
	'a/Lib.sol': 'pragma solidity ^0.8.0; library Lib { function f() external pure returns (uint256) { return 1; } }',
	'b/Lib.sol': 'pragma solidity ^0.8.0; library Lib { function f() external pure returns (uint256) { return 2; } }',
	'Both.sol': `pragma solidity ^0.8.0;
		import { Lib as A } from "a/Lib.sol";
		import { Lib as B } from "b/Lib.sol";
		contract Both {
			uint256 public initial = A.f();
			function g() external pure returns (uint256) { return B.f(); }
		}`,
} as const

const compileConsumer = (compiler = new Compiler({ cacheEnabled: false })) => {
	const output = compiler.compileFiles(FILES)
	if (output.hasCompilerErrors()) throw new Error(JSON.stringify(output.errors))
	return {
		output,
		library: output.artifacts[MATH_PATH].contracts.MathLib,
		consumer: output.artifacts[CONSUMER_PATH].contracts.LibraryConsumer,
	}
}

const compileBoth = (libraries?: Record<string, Record<string, string>>) => {
	const compiler = new Compiler({ cacheEnabled: false, solcSettings: { ...NO_METADATA, libraries } })
	const output = compiler.compileSources(AMBIGUOUS_SOURCES)
	if (output.hasCompilerErrors()) throw new Error(JSON.stringify(output.errors))
	return output.artifacts['Both.sol'].contracts.Both
}

describe('Library linking', () => {
	test('reports unlinked bytecode instead of losing it', () => {
		const { consumer, library } = compileConsumer()

		expect(consumer.creationBytecode).toBeNull()
		expect(consumer.deployedBytecode).toBeNull()
		for (const bytecode of [consumer.unlinkedCreationBytecode, consumer.unlinkedDeployedBytecode]) {
			expect(bytecode?.linkReferences).toEqual({
				[MATH_PATH]: { MathLib: [{ start: expect.any(Number), length: 20 }] },
			})
			const [{ start }] = bytecode!.linkReferences[MATH_PATH].MathLib
			expect(bytecode?.object.slice(2 + start * 2, 2 + (start + 20) * 2)).toMatch(/^__\$[\da-f]{34}\$__$/)
		}

		expect(library.creationBytecode?.hex).toMatch(/^0x[\da-f]+$/)
		expect(library.unlinkedCreationBytecode).toBeNull()
		expect(Object.keys(library.toJson())).not.toContain('unlinkedCreationBytecode')
	})

	test('matches the bytecode solc emits when it is given the same addresses', () => {
		const compiler = new Compiler({ cacheEnabled: false, solcSettings: NO_METADATA })
		const { consumer } = compileConsumer(compiler)
		const libraries = { [MATH_PATH]: { MathLib: ADDRESS } } as const
		const { consumer: bySolc } = compileConsumer(
			new Compiler({ cacheEnabled: false, solcSettings: { ...NO_METADATA, libraries } }),
		)

		expect(bySolc.creationBytecode?.hex).toContain(ADDRESS.slice(2))
		for (const linked of [
			consumer.linkLibraries(libraries),
			consumer.linkLibraries({ MathLib: ADDRESS }),
			consumer.linkLibraries({ [`${MATH_PATH}:MathLib`]: ADDRESS }),
		]) {
			expect(linked.creationBytecode?.hex).toBe(bySolc.creationBytecode!.hex)
			expect(linked.deployedBytecode?.hex).toBe(bySolc.deployedBytecode!.hex)
			expect(linked.unlinkedCreationBytecode).toBeNull()
			expect(linked.unlinkedDeployedBytecode).toBeNull()
		}

		// The source contract can be linked again for another chain.
		expect(consumer.creationBytecode).toBeNull()
		const other = `0x${'ff'.repeat(20)}` as const
		const relinked: string = consumer.linkLibraries({ MathLib: other }).creationBytecode!.hex
		expect(relinked).toBe(bySolc.creationBytecode!.hex.replaceAll(ADDRESS.slice(2), other.slice(2)))
	})

	test('keeps same-named libraries and constructor-only references apart', () => {
		const first = `0x${'aa'.repeat(20)}` as const
		const second = `0x${'bb'.repeat(20)}` as const
		const both = compileBoth()
		expect(Object.keys(both.unlinkedCreationBytecode!.linkReferences)).toEqual(['a/Lib.sol', 'b/Lib.sol'])
		expect(Object.keys(both.unlinkedDeployedBytecode!.linkReferences)).toEqual(['b/Lib.sol'])

		const libraries = { 'a/Lib.sol': { Lib: first }, 'b/Lib.sol': { Lib: second } }
		const bySolc = compileBoth(libraries)
		const linked = both.linkLibraries(libraries)
		expect(linked.creationBytecode?.hex).toBe(bySolc.creationBytecode!.hex)
		expect(linked.deployedBytecode?.hex).toBe(bySolc.deployedBytecode!.hex)
		expect(linked.deployedBytecode?.hex).not.toContain(first.slice(2))
	})

	test('links a contract that came from the cache', () => {
		const source = `pragma solidity ^0.8.0;
			library Seven { function f() external pure returns (uint256) { return 7; } }
			contract UsesSeven { function g() external pure returns (uint256) { return Seven.f(); } }`
		const [, cached] = [new Compiler(), new Compiler()].map((compiler) => compiler.compileSource(source))
		if (cached.hasCompilerErrors()) throw new Error(JSON.stringify(cached.errors))

		// A cache hit has no raw solc output to fall back on, so the wrapper is the only source.
		expect(cached.artifactsJson.contracts).toEqual({})
		const linked = cached.artifact.contracts.UsesSeven.linkLibraries({ Seven: ADDRESS })
		expect(linked.creationBytecode?.hex).toContain(ADDRESS.slice(2))
		expect(linked.deployedBytecode?.hex).toContain(ADDRESS.slice(2))
	})

	test('survives a JSON round trip and accepts solc output directly', () => {
		const { consumer, output } = compileConsumer()
		const expected = consumer.linkLibraries({ MathLib: ADDRESS }).creationBytecode!.hex
		const persisted = JSON.parse(JSON.stringify(consumer.toJson()))
		const raw = output.artifactsJson.contracts as Record<string, Record<string, object>>

		for (const contract of [
			new Contract(persisted),
			Contract.fromSolcContractOutput('LibraryConsumer', raw[CONSUMER_PATH].LibraryConsumer),
		]) {
			expect(contract.linkLibraries({ MathLib: ADDRESS }).creationBytecode?.hex).toBe(expected)
		}
	})

	test('runs against a library deployed after compilation', async () => {
		const { consumer, library } = compileConsumer()
		const client = createMemoryClient()
		const deploy = async (contract: { abi: unknown; creationBytecode: { hex: `0x${string}` } | null }) => {
			const { createdAddress } = await client.tevmDeploy({
				abi: contract.abi as any,
				bytecode: contract.creationBytecode!.hex,
				addToBlockchain: true,
			})
			return createdAddress as `0x${string}`
		}
		const double = async (address: `0x${string}`) =>
			client.tevmContract({
				to: address,
				abi: consumer.abi as any,
				functionName: 'double',
				args: [21n],
				throwOnFail: false,
			})

		const libraryAddress = await deploy(library)
		const linked = await deploy(consumer.linkLibraries({ MathLib: libraryAddress }))
		expect((await double(linked)).data).toBe(42n)

		// Negative control: the same code linked to an address without a library must not work.
		const wrong = await deploy(consumer.linkLibraries({ MathLib: ADDRESS }))
		const result = await double(wrong)
		expect(result.data).toBeUndefined()
		expect(result.errors?.length).toBeGreaterThan(0)
	}, 30_000)

	test('rejects incomplete, unknown, ambiguous, and malformed libraries', () => {
		const { consumer, library } = compileConsumer()
		const both = compileBoth()

		expect(() => consumer.linkLibraries({})).toThrow(
			`Cannot link LibraryConsumer: no address was provided for ${MATH_PATH}:MathLib.`,
		)
		expect(() => consumer.linkLibraries({ MathLib: ADDRESS, Other: ADDRESS })).toThrow(
			`Library Other is not referenced by LibraryConsumer. It references ${MATH_PATH}:MathLib.`,
		)
		expect(() => consumer.linkLibraries({ 'other/MathLib.sol': { MathLib: ADDRESS } })).toThrow('is not referenced by')
		expect(() => both.linkLibraries({ Lib: ADDRESS })).toThrow(
			'Library name Lib is ambiguous in Both. Use one of a/Lib.sol:Lib, b/Lib.sol:Lib.',
		)
		expect(() => library.linkLibraries({ MathLib: ADDRESS })).toThrow('has no unresolved library references')
		for (const address of ['0x1234', ADDRESS.slice(2), `${ADDRESS}00`, `0x${'zz'.repeat(20)}`, '']) {
			expect(() => consumer.linkLibraries({ MathLib: address as `0x${string}` })).toThrow(
				'Invalid address for library MathLib: expected 0x followed by 40 hexadecimal digits.',
			)
		}
		expect(library.linkLibraries({}).creationBytecode?.hex).toBe(library.creationBytecode!.hex)
	})

	test('explains bytecode compiled without link references', () => {
		const compiler = new Compiler({
			cacheEnabled: false,
			solcSettings: { outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object'] } } },
		})
		const { consumer } = compileConsumer(compiler)
		expect(consumer.unlinkedCreationBytecode?.linkReferences).toEqual({})
		expect(() => consumer.linkLibraries({ MathLib: ADDRESS })).toThrow(
			'Request evm.bytecode.linkReferences and evm.deployedBytecode.linkReferences in outputSelection.',
		)
	})

	test('replacing bytecode by hand discards the unlinked version', () => {
		const { consumer } = compileConsumer()
		const replaced = consumer.withCreationBytecode('0x6000')
		expect(replaced.unlinkedCreationBytecode).toBeNull()
		expect(replaced.unlinkedDeployedBytecode).not.toBeNull()
		expect(replaced.linkLibraries({ MathLib: ADDRESS }).creationBytecode?.hex).toBe('0x6000')
	})
})
