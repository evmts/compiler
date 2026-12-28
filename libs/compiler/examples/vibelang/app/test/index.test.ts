import { expect, mock, test } from 'bun:test'

// Stub the plugin-provided module so these tests cover only argument encoding.
const selector = '0x3fb5c1cb'
mock.module('../src/Counter.sol', () => ({
	Counter: {
		selectors: { 'setNumber(uint256)': selector, 'increment()': '0xd09de08a' },
		bytecode: '0x',
	},
}))

const { setNumber } = await import('../src/index.ts')

test('setNumber encodes the uint256 bounds as one 32-byte word', () => {
	expect(setNumber(0n)).toBe(`${selector}${'0'.repeat(64)}`)
	expect(setNumber(2n ** 256n - 1n)).toBe(`${selector}${'f'.repeat(64)}`)
})

test('setNumber rejects negative values', () => {
	expect(() => setNumber(-1n)).toThrow(RangeError)
})

test('setNumber rejects 2n ** 256n', () => {
	expect(() => setNumber(2n ** 256n)).toThrow(RangeError)
})

test('setNumber rejects values that would encode as 33 bytes', () => {
	expect(() => setNumber(2n ** 260n)).toThrow(RangeError)
})
