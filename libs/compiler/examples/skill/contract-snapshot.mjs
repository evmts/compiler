import { Compiler, Contract } from '../../build/index.js'

// One contract entry from solc's standard JSON output. A JSON string works too.
const solcOutput = {
	abi: [
		{ type: 'function', name: 'value', inputs: [], outputs: [{ name: '', type: 'uint256' }], stateMutability: 'view' },
	],
	evm: {
		bytecode: { object: '6080604052', linkReferences: {}, sourceMap: '0:1:0' },
		deployedBytecode: { object: '60806040', linkReferences: {}, immutableReferences: {} },
		methodIdentifiers: { 'value()': '3fa4f245' },
	},
}

const counter = Contract.fromSolcContractOutput('Counter', solcOutput)
console.log(counter.name, counter.creationBytecode.hex) // => Counter 0x6080604052
console.log(counter.methodIdentifiers) // => { 'value()': '3fa4f245' }
console.log(counter.address) // => null

// The with* methods return a new wrapper. The original does not change.
const deployed = counter.withAddress('0x00000000000000000000000000000000000000aa').withDeployedBytecode('0x6001')
console.log(deployed.address) // => 0x00000000000000000000000000000000000000aa
console.log(deployed.deployedBytecode.hex, counter.deployedBytecode.hex) // => 0x6001 0x60806040

// toJson() returns a plain object that JSON.stringify accepts.
console.log(Object.keys(deployed.toJson()).length) // => 10

// Reads the local svm cache and downloads nothing. The answer depends on the machine.
console.log(typeof Compiler.isSolcVersionInstalled('0.8.30')) // => boolean
