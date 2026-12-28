import { Counter } from './Counter.sol'

const word = (value: bigint) => {
	if (value < 0n || value >= 2n ** 256n) {
		throw new RangeError(`uint256 out of range: ${value}`)
	}
	return value.toString(16).padStart(64, '0')
}

// Renaming a function or changing its parameters in Counter.sol makes these
// lookups a type error here.
export const setNumber = (value: bigint) => `${Counter.selectors['setNumber(uint256)']}${word(value)}`
export const increment = () => Counter.selectors['increment()']
export const creationCode = Counter.bytecode
