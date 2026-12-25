import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Compiler } from '../../build/index.js'

// Use the solc version that the deployed contract was built with.
export const SOLC_VERSION = '0.8.30'

/** Read every .sol file under `dir` into the source map that `compileSources` takes. */
export function readSources(dir) {
	const paths = readdirSync(dir, { recursive: true }).filter((path) => path.endsWith('.sol'))
	if (paths.length === 0) throw new Error(`No .sol files under ${dir}`)
	return Object.fromEntries(
		paths.sort().map((path) => [path.replaceAll('\\', '/'), readFileSync(join(dir, path), 'utf8')]),
	)
}

/** Compile `sources` in memory and return solc's storage layout of `contractName`. */
export function readLayout(sources, contractName) {
	// With the cache on, `storageLayout` is null.
	const compiler = new Compiler({ solcVersion: SOLC_VERSION, cacheEnabled: false })
	const output = compiler.compileSources(sources, {
		// The default selection leaves storageLayout out, and the layout then comes back empty instead of null.
		solcSettings: { outputSelection: { '*': { '*': ['storageLayout'] } } },
	})
	if (output.hasCompilerErrors()) {
		const errors = output.diagnostics.filter((diagnostic) => diagnostic.severity === 'error')
		throw new Error(errors.map((error) => error.formattedMessage ?? error.message).join('\n'))
	}

	const contracts = Object.values(output.artifacts).flatMap((source) => Object.values(source.contracts))
	const matches = contracts.filter((contract) => contract.name === contractName)
	if (matches.length !== 1) {
		const names = contracts
			.map((contract) => contract.name)
			.sort()
			.join(', ')
		throw new Error(`Expected one contract named ${contractName}, found ${matches.length} among: ${names}`)
	}

	const layout = matches[0].storageLayout
	if (!layout?.storage.length) {
		throw new Error(
			`${contractName} has no storage variables to compare. solc's layout does not list ERC-7201 namespaced storage.`,
		)
	}
	return layout
}

const APPEND = 'Declare new variables after every deployed one.'

/**
 * Compare the layout behind a proxy with the layout of its next implementation. Returns a list of
 * `{ kind, path, detail, fixes }`. `kept` and `added` are safe; `moved`, `removed` and `retyped` have `fixes`.
 */
export function compareLayouts(deployed, candidate) {
	const changes = []
	const gapShifts = readGapShifts(deployed, candidate)

	compareItems('', deployed.storage, candidate.storage, (old, now) => {
		const shift = gapShifts.findLast((gap) => gap.end <= BigInt(old.slot))
		const explained = shift && old.offset === now.offset && BigInt(now.slot) - BigInt(old.slot) === shift.total
		return explained && shift.fixes.length ? shift.fixes : [APPEND]
	})
	return changes

	function compareItems(prefix, oldItems, newItems, fixesForMove, parents = []) {
		const remaining = byName(newItems, candidate.types)
		for (const [name, old] of byName(oldItems, deployed.types)) {
			const path = prefix + old.label
			const now = remaining.get(name)
			remaining.delete(name)
			if (!now) {
				const next = newItems.find((item) => place(item) === place(old))
				changes.push({
					kind: 'removed',
					path,
					detail: `${place(old)} now holds ${next ? next.label : 'nothing'}`,
					fixes: [`Keep ${path} declared where it was, even if nothing reads it.`],
				})
				continue
			}
			if (place(old) === place(now)) {
				changes.push({ kind: 'kept', path, detail: place(old) })
			} else {
				changes.push({ kind: 'moved', path, detail: `${place(old)} -> ${place(now)}`, fixes: fixesForMove(old, now) })
			}
			compareTypes(path, old.type, now.type, parents)
		}
		for (const item of remaining.values()) {
			const { label } = candidate.types[item.type]
			changes.push({ kind: 'added', path: prefix + item.label, detail: `${label} at ${place(item)}` })
		}
	}

	// Type ids contain AST node ids, which change when unrelated code does, and a struct keeps its label when its
	// members change. So follow the ids down to the value types instead of comparing ids or struct labels.
	function compareTypes(path, oldId, newId, parents) {
		const pair = `${oldId} ${newId}`
		if (parents.includes(pair)) return // A struct can contain a mapping to itself.
		const chain = [...parents, pair]
		const old = deployed.types[oldId]
		const now = candidate.types[newId]
		const retyped = (detail) =>
			changes.push({
				kind: 'retyped',
				path,
				detail,
				fixes: [`Leave ${path} as it is and put the new data in a new variable.`],
			})

		if (old.members && now.members) {
			compareItems(`${path}.`, old.members, now.members, () => [`Add new members at the end of ${old.label}.`], chain)
		} else if (old.value && now.value) {
			const oldKey = deployed.types[old.key].label
			const newKey = candidate.types[now.key].label
			if (oldKey !== newKey) retyped(`key ${oldKey} -> ${newKey}`)
			compareTypes(`${path}[]`, old.value, now.value, chain)
		} else if (old.base && now.base && dimension(old) === dimension(now)) {
			const oldSize = deployed.types[old.base].numberOfBytes
			const newSize = candidate.types[now.base].numberOfBytes
			if (oldSize !== newSize) retyped(`each element takes ${oldSize} -> ${newSize} bytes`)
			compareTypes(`${path}[]`, old.base, now.base, chain)
		} else if (old.label !== now.label) {
			retyped(`${old.label} -> ${now.label}`)
		} else if (old.numberOfBytes !== now.numberOfBytes) {
			retyped(`${old.label} takes ${old.numberOfBytes} -> ${now.numberOfBytes} bytes`)
		}
	}
}

const place = (item) => `slot ${item.slot} byte ${item.offset}`
const dimension = (array) => array.label.slice(array.label.lastIndexOf('['))
const isGap = (item, types) => item.label === '__gap' && /^(uint256|bytes32)\[\d+\]$/.test(types[item.type].label)

/** Key the items by name. Base contracts can each have a private variable with the same name, so count repeats. */
function byName(items, types) {
	const named = new Map()
	for (const item of items) {
		if (isGap(item, types)) continue
		let count = 0
		while (named.has(`${item.label} ${count}`)) count++
		named.set(`${item.label} ${count}`, item)
	}
	return named
}

/** Work out how far each `__gap` pushes the variables after it, and the length that would put them back. */
function readGapShifts(deployed, candidate) {
	const [before, after] = [deployed, candidate].map(({ storage, types }) =>
		storage.flatMap((item, index) => {
			if (!isGap(item, types)) return []
			const { label, numberOfBytes } = types[item.type]
			const length = BigInt(numberOfBytes) / 32n
			return { label, length, end: BigInt(item.slot) + length, previous: storage[index - 1]?.label }
		}),
	)
	if (before.length !== after.length) return []

	let total = 0n
	const fixes = []
	return before.map(({ end }, index) => {
		const now = after[index]
		const length = now.length - (now.end - end - total)
		total = now.end - end
		if (length !== now.length && length > 0n) {
			const gap = now.previous ? `the __gap after ${now.previous}` : 'the first __gap'
			fixes.push(`Declare ${gap} as ${now.label.replace(/\d+\]$/, `${length}]`)}, not ${now.label}.`)
		}
		return { end, total, fixes: [...fixes] }
	})
}
