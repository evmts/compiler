// In-process execution of a declarative call script.
import { Common, Mainnet, Hardfork } from '@ethereumjs/common'
import { createEVM } from '@ethereumjs/evm'
import { SimpleStateManager } from '@ethereumjs/statemanager'
import { createAccount, createAddressFromString } from '@ethereumjs/util'

const common = new Common({ chain: Mainnet, hardfork: Hardfork.Cancun })
const word = (v) => BigInt.asUintN(256, BigInt(v)).toString(16).padStart(64, '0')
export const user = (n) => createAddressFromString(`0x${(0x1000 + n).toString(16).padStart(40, '0')}`)
const hex = (b) => Buffer.from(b).toString('hex')

/** Returns [deploy, ...calls, storage]. `golden` stops at the first difference. */
export async function observe(creation, methods, script, golden) {
	const stateManager = new SimpleStateManager({ common })
	const evm = await createEVM({ common, stateManager, allowUnlimitedContractSize: true, allowUnlimitedInitCodeSize: true })
	for (let i = 0; i < 4; i++) await stateManager.putAccount(user(i), createAccount({ balance: 10n ** 24n }))
	const trace = []
	trace.gas = 0n
	const note = (r) => {
		const { exceptionError, returnValue, logs, executionGasUsed } = r.execResult
		trace.gas += executionGasUsed
		trace.push(`${exceptionError?.error ?? 'ok'}|${r.createdAddress ? '' : hex(returnValue)}|${(logs ?? []).map((l) => `${l[1].map(hex)}:${hex(l[2])}`)}`)
		return !golden || golden[trace.length - 1] === trace.at(-1)
	}
	const env = (n) => ({ header: { number: 1n + BigInt(n), coinbase: user(9), timestamp: 1000n + 100n * BigInt(n), difficulty: 0n, prevRandao: new Uint8Array(32), gasLimit: 30_000_000n, baseFeePerGas: 0n, getBlobGasPrice: () => 1n } })
	const args = (script.constructorArgs ?? []).map(word).join('')
	const made = await evm.runCall({ caller: user(0), origin: user(0), data: Buffer.concat([creation, Buffer.from(args, 'hex')]), gasLimit: 200_000_000n, block: env(0) })
	if (!note(made)) return trace
	if (made.execResult.exceptionError) return trace
	let n = 1
	for (const [from, sig, ...a] of script.calls) {
		if (!methods[sig]) throw new Error(`no method ${sig}`)
		const r = await evm.runCall({ caller: user(from), origin: user(from), to: made.createdAddress, data: Buffer.from(methods[sig] + a.map(word).join(''), 'hex'), gasLimit: script.gas ?? 2_000_000n, block: env(n++) })
		if (!note(r)) return trace
	}
	const store = stateManager.storageStack.at(-1)
	trace.push([...store].filter(([, v]) => v?.some((b) => b)).map(([k, v]) => `${k}=${BigInt(`0x${hex(v)}`).toString(16)}`).sort().join())
	return trace
}

export const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i])
