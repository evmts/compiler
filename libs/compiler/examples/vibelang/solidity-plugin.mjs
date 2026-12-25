// A VibeLang language plugin backed by this package. It lowers
//   import { Counter } from './Counter.sol'
// to a constant that holds the compiled ABI, bytecode and selectors, so the
// VibeLang type checker holds the TypeScript caller to the Solidity source.
import { createHash } from 'node:crypto'
import { dirname, relative, resolve, sep } from 'node:path'
import { Compiler } from '../../build/index.js'

const OPTION_KEYS = ['solcVersion', 'digests']

const toPosix = (path) => path.split(sep).join('/')
const firstLine = (text) => text.split('\n', 1)[0]

function readOptions(options) {
	const { solcVersion, digests = {}, ...rest } = options ?? {}
	const unknown = Object.keys(rest)
	if (unknown.length) {
		throw new Error(`solidity: unknown option ${unknown.join(', ')}; expected ${OPTION_KEYS.join(', ')}`)
	}
	if (typeof solcVersion !== 'string' || !/^\d+\.\d+\.\d+$/.test(solcVersion)) {
		throw new Error('solidity: set options.solcVersion to an exact version such as 0.8.30')
	}
	if (!digests || typeof digests !== 'object' || Array.isArray(digests)) {
		throw new Error('solidity: options.digests must map "path/File.sol:Contract" to a sha256')
	}
	return { solcVersion, digests }
}

function compile(path, root, solcVersion) {
	// Checked first so that a missing compiler is a diagnostic and never a download.
	if (!Compiler.isSolcVersionInstalled(solcVersion)) {
		return { error: `solc ${solcVersion} is not installed` }
	}
	let output
	try {
		output = new Compiler({
			solcVersion,
			offlineMode: true,
			cacheEnabled: false,
			// The default metadata hash covers source paths, so the same contract
			// would get different bytecode in another checkout directory.
			solcSettings: { metadata: { bytecodeHash: 'none' } },
		}).compileFiles([path])
	} catch (error) {
		return { error: firstLine(error.message) }
	}
	if (output.hasCompilerErrors()) {
		const failures = output.errors.filter((issue) => issue.severity === 'error')
		const messages = failures.map(({ message, sourceLocation }) => {
			const where = sourceLocation && toPosix(relative(root, resolve(root, sourceLocation.file)))
			return `${where ? `${where}@${sourceLocation.start}: ` : ''}${firstLine(message)}`
		})
		return { error: messages.join('; ') || 'solc failed without a message' }
	}
	const artifact = output.artifacts[path]
	if (!artifact) return { error: 'solc returned no artifact for this file' }
	if (artifact.solcVersion !== solcVersion) {
		return { error: `compiled with solc ${artifact.solcVersion}, expected ${solcVersion}` }
	}
	return { contracts: artifact.contracts }
}

function toValue(contract, solcVersion) {
	const selectors = Object.entries(contract.methodIdentifiers ?? {}).sort(([a], [b]) => (a < b ? -1 : 1))
	return {
		name: contract.name,
		solcVersion,
		abi: contract.abi,
		bytecode: contract.creationBytecode?.hex ?? null,
		deployedBytecode: contract.deployedBytecode?.hex ?? null,
		selectors: Object.fromEntries(selectors.map(([signature, id]) => [signature, `0x${id.replace(/^0x/, '')}`])),
	}
}

export default {
	name: 'solidity',
	forms: ['solidity import'],
	transform({ fileName, source, typescript: ts, options, configFileName }) {
		const { solcVersion, digests } = readOptions(options)
		const edits = []
		const diagnostics = []
		// The TypeScript parser finds the imports, so strings and comments that
		// only look like one are left alone.
		const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true)
		const root = configFileName ? dirname(configFileName) : dirname(fileName)
		for (const statement of file.statements) {
			if (!ts.isImportDeclaration(statement)) continue
			const specifier = statement.moduleSpecifier
			if (!/^\.\.?\/.*\.sol$/.test(specifier.text)) continue
			const report = (node, message) =>
				diagnostics.push({ start: node.getStart(file), length: node.getWidth(file), message })

			const clause = statement.importClause
			const named = clause?.namedBindings
			if (!named || !ts.isNamedImports(named) || clause.name || clause.phaseModifier) {
				report(statement, `import contracts by name: import { Name } from '${specifier.text}'`)
				continue
			}
			const path = resolve(dirname(fileName), specifier.text)
			const { contracts, error } = compile(path, root, solcVersion)
			if (error) report(specifier, error)
			const declarations = []
			for (const element of named.elements) {
				const name = (element.propertyName ?? element.name).text
				if (error || !Object.hasOwn(contracts, name)) {
					// VibeLang does not emit when a plugin reports a diagnostic. Typing the
					// name as any leaves that diagnostic without follow-on type errors.
					declarations.push(`declare const ${element.name.text}: any;`)
					if (!error)
						report(
							element,
							`${specifier.text} has no contract ${name}; found ${Object.keys(contracts).sort().join(', ')}`,
						)
					continue
				}
				const json = JSON.stringify(toValue(contracts[name], solcVersion))
				const digest = createHash('sha256').update(json).digest('hex')
				const key = `${toPosix(relative(root, path))}:${name}`
				if (Object.hasOwn(digests, key) && digests[key] !== digest) {
					report(element, `${key} changed: digest is ${digest}, vibe.config.json pins ${digests[key]}`)
				}
				declarations.push(`const ${element.name.text} = ${json} as const;`)
			}
			// `export {}` keeps the file a module when this was its only import.
			edits.push({
				start: statement.getStart(file),
				end: statement.getEnd(),
				text: `${declarations.join(' ')} export {};`,
			})
		}
		return { edits, diagnostics }
	},
}
