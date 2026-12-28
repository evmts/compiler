'use strict'

// The public JS API only owns snapshots. All compiler sessions, process I/O,
// project configuration and transactional edits live in the Zig module.
const { homedir } = require('node:os')
const { join, resolve } = require('node:path')
const { Worker } = require('node:worker_threads')
const create = require('./native.cjs')
const env = () => ({
	home: homedir(),
	path: process.env.PATH ?? '',
	// Foundry configuration can depend on these.
	variables: Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(FOUNDRY|DAPP)_/.test(name))),
})
const tools = create(JSON.stringify(env()))
// Follow svm-rs. An existing legacy directory always wins.
function svm() {
	const home = homedir()
	const legacy = join(home, '.svm')
	const { existsSync } = require('node:fs')
	if (existsSync(legacy)) return legacy
	const xdg = process.env.XDG_DATA_HOME
	const data =
		process.platform === 'darwin'
			? join(home, 'Library', 'Application Support')
			: process.platform === 'win32'
				? process.env.APPDATA
				: xdg && require('node:path').isAbsolute(xdg)
					? xdg
					: join(home, '.local', 'share')
	return data && existsSync(data) ? join(data, 'svm') : legacy
}
const clone = structuredClone
// Only module-private state may share subtrees. All values exposed by a
// getter or snapshot cross a copy boundary, including byte arrays.
const internal = Symbol('private snapshot')
const present = (obj) => Object.fromEntries(Object.entries(obj).filter(([, v]) => v != null))
const map = (obj, f) => Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, f(v, k)]))
const mixed = 'compileSources does not support mixing inline source strings with AST entries in the same call.'
const messages = {
	FragmentContractNotFound:
		"Failed to locate fragment contract: Parse failed: Fragment contract '__AstFragment' not found",
	InlineAssembly: 'injectShadowAtEdges does not support functions that contain inline assembly.',
	MissingImplementation: 'Cannot instrument a function without an implementation',
	InvalidSelector: "Expected a function name or a signature ending in ')'.",
	AmbiguousContract: 'More than one contract matches the requested name.',
	InvalidSolidity: 'Analysis of the AST failed',
	EmptyHooks: 'injectShadowAtEdges requires a `before` and/or `after` snippet.',
	AmbiguousFunction: 'Function name is ambiguous. Please provide a full function signature.',
	FunctionNotFound: 'Target function not found for injectShadowAtEdges.',
	UnknownLanguage: 'Unable to infer compiler language.',
	InvalidFoundryConfig:
		'Failed to load foundry configuration. Check the syntax and values in foundry.toml and the FOUNDRY_ variables.',
	InvalidFoundryLibrary: 'Failed to load foundry configuration. Write each library as "file:Library:address".',
	FoundryConfigNotFound:
		'Failed to load foundry configuration. The file named by FOUNDRY_CONFIG or by `extends` does not exist.',
	MixedInput: mixed,
	InvalidAstSource: 'JSON sources must contain a Solidity AST object.',
	MixedLanguages:
		'compileFiles requires all non-AST sources to share the same language. Provide language explicitly to disambiguate.',
}

function call(session, req) {
	try {
		return JSON.parse(session(JSON.stringify(req)))
	} catch (err) {
		throw explained(err, req)
	}
}

function start(init) {
	try {
		return create(JSON.stringify(init))
	} catch (err) {
		throw explained(err, {})
	}
}

function explained(err, req) {
	let message = messages[err.code]
	if (err.code === 'EmptySources')
		message =
			req.op === 'files' ? 'compileFiles requires at least one path.' : 'compileSources requires at least one source.'
	if (err.code === 'CompilerProcessFailed')
		message =
			err.message === err.code
				? 'Compiler process failed. Check the installed version and compiler options.'
				: err.message
	if (req.op === 'hex') message = `Invalid hex-encoded bytecode: ${err.message}`
	if (err.code === 'InvalidCompilerVersion') {
		const found = req.target ? `unexpected character '${req.target[0]}' while parsing major version number` : undefined
		message = `Failed to parse solc version: ${found ?? `${req.target === '' ? 'empty string, ' : ''}expected a semver version`}`
	}
	if (err.code === 'FileNotFound' && req.op === 'files') {
		const missing = req.files.find((file) => !require('node:fs').existsSync(file))
		if (missing) message = `Failed to read source file ${missing}: No such file or directory (os error 2)`
	}
	if (err.code === 'ContractNotFound') {
		message =
			req.op === 'contract'
				? `No contract found for ${req.target}`
				: req.name == null
					? 'Invalid contract structure: No contract found in AST'
					: `Invalid contract structure: Contract '${req.name}' not found`
	}
	return message ? Object.assign(new Error(message, { cause: err }), { code: err.code }) : err
}

function enumValue(value, name, choices) {
	if (value == null) return undefined
	const normalized = typeof value === 'string' ? value.toLowerCase() : undefined
	if (!choices.includes(normalized)) throw new TypeError(`Invalid ${name} value \`${value}\``)
	return normalized
}

function optionsObject(opts) {
	if (opts == null) return {}
	if (typeof opts !== 'object') throw new TypeError('Compiler options must be an object or undefined/null.')
	return opts
}

function compilerOptions(opts) {
	opts = optionsObject(opts)
	if (opts.language == null && opts.loggingLevel == null && opts.vyperSettings == null) return opts
	const { language, loggingLevel, vyperSettings } = opts
	return present({
		...opts,
		language: enumValue(language, 'JsCompilerLanguage', ['solidity', 'vyper', 'yul']),
		loggingLevel: enumValue(loggingLevel, 'JsLoggingLevel', ['silent', 'error', 'warn', 'info']),
		vyperSettings:
			vyperSettings &&
			present({
				...vyperSettings,
				optimize: enumValue(vyperSettings.optimize, 'JsVyperOptimizationMode', ['gas', 'codesize', 'none']),
			}),
	})
}

const severityLevel = { error: 0, warning: 1, info: 2, information: 2 }
function checkOptions(opts) {
	if (opts.compilerSeverity != null && !Object.hasOwn(severityLevel, opts.compilerSeverity.toLowerCase()))
		throw new Error(`Unsupported compiler severity filter "${opts.compilerSeverity}"`)
	for (const rules of [opts.remappings, opts.solcSettings?.remappings]) {
		if (rules === undefined) continue
		if (!Array.isArray(rules)) throw new TypeError('Expected a remapping array.')
		for (const rule of rules) {
			const split = typeof rule === 'string' ? rule.indexOf('=') : -1
			if (split <= 0 || !rule.slice(0, split).split(':').at(-1).trim() || !rule.slice(split + 1).trim())
				throw new TypeError(`Invalid remapping "${rule}"`)
		}
	}
	const settings = opts.solcSettings
	if (settings !== undefined && (!settings || typeof settings !== 'object' || Array.isArray(settings))) {
		throw new TypeError('solcSettings override must be provided as an object.')
	}
}

// Standard JSON objects merge by field. A selection is a complete replacement.
function mergeSettings(base, patch) {
	// An empty debug tag list leaves the inherited selection in effect.
	if (Array.isArray(patch?.debug?.debugInfo) && !patch.debug.debugInfo.length) {
		patch = { ...patch, debug: { ...patch.debug } }
		delete patch.debug.debugInfo
	}
	if (!base || !patch) return patch ?? base
	return Object.fromEntries(
		Object.entries({ ...base, ...patch }).map(([key, v]) => {
			const prior = Object.hasOwn(base, key) ? base[key] : undefined
			if (v === undefined) return [key, prior]
			if (
				key !== 'outputSelection' &&
				v &&
				typeof v === 'object' &&
				!Array.isArray(v) &&
				prior &&
				typeof prior === 'object' &&
				!Array.isArray(prior)
			) {
				return [key, mergeSettings(prior, v)]
			}
			return [key, v]
		}),
	)
}

// Preserve the public binding's case-insensitive enums. Keep unrecognized
// standard JSON values intact for newer compilers and their diagnostics.
function canonicalEnum(value, choices) {
	if (typeof value !== 'string' || choices.includes(value)) return value
	const lower = value.toLowerCase()
	return choices.find((choice) => choice.toLowerCase() === lower) ?? value
}

const forks = [
	'homestead',
	'tangerineWhistle',
	'spuriousDragon',
	'byzantium',
	'constantinople',
	'petersburg',
	'istanbul',
	'berlin',
	'london',
	'paris',
	'shanghai',
	'cancun',
	'prague',
	'osaka',
]

function normalizeSettings(extra) {
	if (Array.isArray(extra.debug?.debugInfo) && !extra.debug.debugInfo.length) {
		extra.debug = { ...extra.debug }
		delete extra.debug.debugInfo
	}
	if (extra.metadata?.bytecodeHash != null)
		extra.metadata = {
			...extra.metadata,
			bytecodeHash: canonicalEnum(extra.metadata.bytecodeHash, ['ipfs', 'none', 'bzzr1']),
		}
	if (extra.debug?.revertStrings != null)
		extra.debug = {
			...extra.debug,
			revertStrings: canonicalEnum(extra.debug.revertStrings, ['default', 'strip', 'debug', 'verboseDebug']),
		}
	if (extra.modelChecker) {
		const checker = { ...extra.modelChecker }
		if (checker.engine != null) checker.engine = canonicalEnum(checker.engine, ['bmc', 'none', 'all', 'chc'])
		for (const [field, choices] of Object.entries({
			targets: ['assert', 'require'],
			invariants: ['contract', 'reentrancy'],
			solvers: ['chc', 'eld', 'bmc', 'allz3', 'cvc4', 'z3'],
		})) {
			if (Array.isArray(checker[field])) checker[field] = checker[field].map((v) => canonicalEnum(v, choices))
		}
		extra.modelChecker = checker
	}
}

function settings(opts, language, { requireAst = false, withMetadata = false, virtual = false } = {}) {
	if (language === 'vyper') {
		if (!opts.vyperSettings && !opts.includePaths && !opts.libraryPaths) return {}
		const { path, searchPaths, ...options } = opts.vyperSettings ?? {}
		if (options.evmVersion != null) options.evmVersion = canonicalEnum(options.evmVersion, forks)
		const paths = [...(searchPaths ?? []), ...(opts.includePaths ?? []), ...(opts.libraryPaths ?? [])]
		if (paths.length) {
			// compileFiles supplies canonical unit names. Vyper resolves
			// package imports against the corresponding canonical roots.
			const { realpathSync } = require('node:fs')
			options.search_paths = [
				...new Set(
					paths.map((dir) => {
						const absolute = resolve(opts.root ?? '.', dir)
						try {
							return realpathSync(absolute)
						} catch (error) {
							if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return absolute
							throw error
						}
					}),
				),
			]
			// Setting search_paths disables Vyper's implicit virtual root.
			// Keep package-relative keys supplied to compileSources visible.
			if (virtual) options.search_paths.unshift('.')
		}
		options.outputSelection ??= {
			'*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object', 'evm.methodIdentifiers', 'ast'],
		}
		return { json: JSON.stringify(options) }
	}
	const { viaIr, evmVersion: fork, remappings = opts.remappings, optimizer, ...extra } = opts.solcSettings ?? {}
	// The oracle defaults to Prague, capped by the selected solc release
	// in Compatibility.zig. AST helpers leave the target to solc.
	const evmVersion = canonicalEnum(fork ?? (requireAst ? undefined : 'prague'), forks)
	if (!withMetadata && !Object.keys(extra).length && !optimizer?.details) {
		return { via_ir: viaIr, evm_version: evmVersion, optimizer, remappings }
	}
	normalizeSettings(extra)
	if (extra.metadata) {
		const { cborMetadata, ...fields } = extra.metadata
		extra.metadata = cborMetadata === undefined ? fields : { ...fields, appendCBOR: cborMetadata }
	}
	if (!requireAst && extra.stopAfter === 'parsing' && extra.outputSelection == null)
		extra.outputSelection = { '*': { '': ['ast'] } }
	if (
		!Object.values(extra.outputSelection ?? {}).some((group) =>
			Object.values(group).some((items) => items.some((item) => typeof item !== 'string' || item.trim().length > 0)),
		)
	) {
		extra.outputSelection = {
			'*': {
				'': ['ast'],
				'*': [
					'abi',
					'evm.bytecode.object',
					'evm.bytecode.sourceMap',
					'evm.bytecode.linkReferences',
					'evm.deployedBytecode.object',
					'evm.deployedBytecode.sourceMap',
					'evm.deployedBytecode.linkReferences',
					'evm.deployedBytecode.immutableReferences',
					'evm.methodIdentifiers',
					...(withMetadata ? ['metadata'] : []),
				],
			},
		}
	}
	if (requireAst) {
		delete extra.stopAfter
		const selection = extra.outputSelection
		const files = selection['*'] ?? {}
		extra.outputSelection = { ...selection, '*': { ...files, '': [...new Set([...(files[''] ?? []), 'ast'])] } }
	}
	return { json: JSON.stringify({ viaIR: viaIr, evmVersion, remappings, optimizer, ...extra }) }
}

// Hardhat build info may list just the units of an earlier compilation.
// Such a list would silently suppress every artifact for an unrelated request.
function selectsInput(selection, req, root) {
	if (Object.hasOwn(selection, '*')) return true
	if (req.op === 'compile') return req.sources.some(({ path }) => Object.hasOwn(selection, path))
	const canonical = (file) => {
		try {
			return require('node:fs').realpathSync(file)
		} catch {
			// Let the native file loader report missing or unreadable inputs.
			return resolve(file)
		}
	}
	const names = new Set(req.files.map(canonical))
	return Object.keys(selection).some((name) => names.has(canonical(resolve(root, name))))
}

let contractLogging
function open(opts, project, { overrideVersion = false, requireSolc = opts.language !== 'vyper' } = {}) {
	checkOptions(opts)
	const version = opts.solcVersion?.trim().replace(/^v/, '')
	const preflight = version ?? '0.8.30'
	// Validate explicit versions even when a project pin takes precedence.
	const available = version == null ? undefined : Compiler.isSolcVersionInstalled(version)
	const check = (release) => {
		if (requireSolc && !(release === version ? available : Compiler.isSolcVersionInstalled(release))) {
			throw new Error(`Solc ${release} is not installed. Call installSolcVersion first.`)
		}
	}
	if (!project || project.layout === 'synthetic') check(preflight)
	const session = start({
		...env(),
		svm: svm(),
		version: project ? version : preflight,
		override_version: overrideVersion,
		vyper: opts.vyperSettings?.path,
		...project,
		cache: opts.cacheEnabled,
		paths: {
			include: opts.includePaths,
			allow: opts.allowPaths,
			libraries: opts.libraryPaths,
			ignore: opts.ignoredPaths,
		},
	})
	if (project && project.layout !== 'synthetic') check(call(session, { op: 'defaults' }).version)
	return session
}

class Compiler {
	#memo
	#options
	#project
	#session
	static isSolcVersionInstalled(target) {
		return call(tools, { op: 'installed', svm: svm(), target })
	}
	static async installSolcVersion(target) {
		if (Compiler.isSolcVersionInstalled(target)) return
		await new Promise((resolve, reject) => {
			const worker = new Worker(join(__dirname, 'install.cjs'), { workerData: { op: 'install', svm: svm(), target } })
			worker.once('error', reject)
			worker.once('exit', (code) => (code ? reject(new Error('solc installation failed')) : resolve()))
		})
	}
	constructor(opts = {}, root = process.cwd(), layout = 'synthetic') {
		opts = compilerOptions(opts)
		this.#options = clone(opts)
		if (opts.allowPaths) this.#options.allowPaths = opts.allowPaths.map((p) => resolve(p))
		let absolute
		try {
			absolute = require('node:fs').realpathSync(root)
		} catch (error) {
			if (error.code !== 'ENOENT' || layout !== 'synthetic') throw error
			absolute = resolve(root)
		}
		this.#project = { root: absolute, layout }
		this.#session = open(this.#options, this.#project)
		contractLogging = opts.loggingLevel
	}
	static fromFoundryRoot(root, opts) {
		return new Compiler(opts, root, 'foundry')
	}
	static fromHardhatRoot(root, opts) {
		return new Compiler(opts, root, 'hardhat')
	}
	static fromRoot(root, opts) {
		return new Compiler(opts, root)
	}
	getPaths() {
		const paths = call(this.#session, { op: 'paths' })
		return Object.fromEntries(
			Object.entries(paths).map(([key, value]) => [key.replace(/_([a-z])/g, (_, ch) => ch.toUpperCase()), value]),
		)
	}
	#run(req, opts = {}) {
		checkOptions(opts)
		const base = this.#options
		const options = {
			...base,
			...present(opts),
			root: this.#project.root,
			solcSettings: mergeSettings(base.solcSettings, opts.solcSettings),
			vyperSettings: mergeSettings(base.vyperSettings, opts.vyperSettings),
		}
		const projectBuild = req.op === 'project' || req.op === 'contract'
		if (projectBuild && options.language && options.language !== 'solidity')
			throw new Error('Project builds support Solidity only. Use compileFiles for other languages.')
		if (opts.allowPaths) options.allowPaths = opts.allowPaths.map((p) => resolve(p))
		const session =
			opts.solcVersion != null ||
			['cacheEnabled', 'vyperSettings', 'includePaths', 'allowPaths', 'libraryPaths', 'ignoredPaths'].some(
				(key) => opts[key] != null && opts[key] !== base[key],
			)
				? open(options, this.#project, {
						overrideVersion: opts.solcVersion != null,
						// For disk inputs Zig infers the backend from the file.
						requireSolc: req.op !== 'files' && req.language !== 'vyper',
					})
				: this.#session
		if (this.#project.layout !== 'synthetic') {
			const { settings: profile, standard, libraries } = call(session, { op: 'defaults' })
			options.libraryPaths ??= libraries
			const { viaIR, ...rest } = standard ?? {}
			if (!projectBuild && rest.outputSelection && !selectsInput(rest.outputSelection, req, options.root))
				delete rest.outputSelection
			// Merge using the public option names. Translate to solc keys
			// only after resolving constructor, project and call precedence.
			if (rest.metadata?.appendCBOR != null) {
				const { appendCBOR, ...fields } = rest.metadata
				rest.metadata = { ...fields, cborMetadata: appendCBOR }
			}
			const defaults = present({
				...rest,
				optimizer: rest.optimizer ?? profile.optimizer,
				evmVersion: profile.evm_version,
				viaIr: viaIR ?? profile.via_ir,
				remappings: profile.remappings?.length ? profile.remappings : undefined,
			})
			// Foundry supplies the complete optimizer profile, even if
			// the constructor supplied additional optimizer details.
			const configured =
				this.#project.layout === 'foundry'
					? { ...base.solcSettings, ...defaults }
					: mergeSettings(base.solcSettings, defaults)
			options.solcSettings = mergeSettings(configured, opts.solcSettings)
		}
		if (opts.remappings !== undefined && opts.solcSettings?.remappings === undefined)
			options.solcSettings = { ...options.solcSettings, remappings: opts.remappings }
		const language = req.language ?? (req.op === 'files' ? 'solidity' : options.language) ?? 'solidity'
		const canReuse = session === this.#session && req.op === 'compile'
		const memo =
			canReuse &&
			this.#memo?.severity === options.compilerSeverity &&
			this.#memo?.noArtifacts === options.noArtifacts &&
			this.#memo?.inline === req.inline &&
			this.#memo?.ignored === options.ignoredErrorCodes
				? this.#memo
				: undefined
		const response = call(session, {
			...req,
			// A serialized AST always needs Solidity settings, even if ordinary
			// files in the request were explicitly assigned to Vyper.
			// Foundry exposes metadata on direct compilations. Project
			// builds return compact artifacts by default.
			settings: settings(options, req.op === 'files' ? 'solidity' : language, {
				withMetadata: !projectBuild && this.#project.layout === 'foundry',
				virtual: req.op === 'compile',
			}),
			vyper_settings: req.op === 'files' ? settings(options, 'vyper') : undefined,
			no_artifacts: options.noArtifacts,
			build_info: options.buildInfoEnabled,
			token: memo?.token,
		})
		if (response === null) return new CompileOutput(memo.output, internal)
		const output = new CompileOutput(response, {
			...options,
			language,
			listed: req.op === 'files',
			primary: req.inline ? req.sources[0]?.path : undefined,
			select: req.op === 'contract' ? req.target : undefined,
		})
		if (canReuse && response.token != null)
			this.#memo = {
				token: response.token,
				output,
				severity: options.compilerSeverity,
				inline: req.inline,
				noArtifacts: options.noArtifacts,
				ignored: options.ignoredErrorCodes?.length ? [...options.ignoredErrorCodes] : undefined,
			}
		return output
	}
	compileSource(target, opts) {
		opts = compilerOptions(opts)
		const language = opts?.language ?? this.#options.language ?? 'solidity'
		const path = `__VIRTUAL__.${{ solidity: 'sol', yul: 'yul', vyper: 'vy' }[language]}`
		return this.#sources({ [path]: target }, opts, true)
	}
	compileSources(sources, opts) {
		opts = compilerOptions(opts)
		return this.#sources(sources, opts, false)
	}
	#sources(values, opts, inline) {
		const sources = Object.entries(values)
		const ast = typeof sources[0]?.[1] === 'object'
		if (sources.some(([, value]) => (typeof value === 'object') !== ast)) throw new Error(mixed)
		let language = opts?.language ?? (inline ? this.#options.language : undefined)
		if (!ast && !language && !inline) {
			for (const [path] of sources) {
				const ext = require('node:path').extname(path).toLowerCase()
				const inferred = { '.vy': 'vyper', '.vyi': 'vyper', '.yul': 'yul', '.sol': 'solidity', '': 'solidity' }[ext]
				if (!inferred) throw new Error(messages.UnknownLanguage)
				if (language && language !== inferred)
					throw new Error(
						'compileSources requires all entries to share the same language. Provide language explicitly to disambiguate.',
					)
				language = inferred
			}
		}
		language ??= 'solidity'
		if (ast && language !== 'solidity') throw new Error('AST compilation is only supported for Solidity sources.')
		return this.#run(
			{
				op: 'compile',
				inline,
				language: ast ? 'solidity_ast' : language,
				sources: sources.map(([path, value]) => ({ path, content: ast ? JSON.stringify(value) : value })),
			},
			opts,
		)
	}
	compileFiles(files, opts) {
		opts = compilerOptions(opts)
		const level = opts?.loggingLevel ?? this.#options.loggingLevel
		if (level === 'info') console.log('compiling filesystem sources', files)
		try {
			const language = opts?.language
			return this.#run({ op: 'files', files, language, override: !!language }, opts)
		} catch (err) {
			if (level && level !== 'silent') console.error('failed to read source file', err.message)
			throw err
		}
	}
	compileProject(opts) {
		opts = compilerOptions(opts)
		return this.#run({ op: 'project' }, opts)
	}
	compileContract(target, opts) {
		opts = compilerOptions(opts)
		return this.#run({ op: 'contract', target }, opts)
	}
}

function checkAstLanguage(opts) {
	if (opts.solcLanguage && opts.solcLanguage.toLowerCase() !== 'solidity')
		throw new Error('Ast helpers only support solcLanguage "Solidity".')
}

class Ast {
	#defaults
	#compiled
	#options
	#session
	#unit
	constructor(opts) {
		opts = optionsObject(opts)
		checkAstLanguage(opts)
		this.#options = clone(opts)
		this.#session = open(opts)
		this.#defaults = { options: this.#options, session: this.#session }
	}
	#edit(op, request, opts) {
		checkOptions(optionsObject(opts))
		if (op !== 'parse' && !this.#unit) throw new Error('Ast has no target AST. Call from_source first.')
		const parse = op === 'parse'
		const base = parse ? this.#defaults.options : this.#options
		const options = {
			...base,
			...present(opts ?? {}),
			solcSettings: mergeSettings(base.solcSettings, opts?.solcSettings),
		}
		checkAstLanguage(options)
		const session = opts?.solcVersion != null ? open(options) : parse ? this.#defaults.session : this.#session
		const unit = call(session, {
			op,
			settings:
				parse && options.solcSettings
					? settings(
							{ ...options, solcSettings: { ...options.solcSettings, outputSelection: { '*': { '': ['ast'] } } } },
							'solidity',
							{ requireAst: true },
						)
					: undefined,
			name: options.instrumentedContract,
			strategy: enumValue(options.resolveConflictStrategy, 'JsResolveConflictStrategy', ['safe', 'replace']),
			ast: op === 'parse' ? undefined : JSON.stringify(this.#unit),
			...request,
		})
		if (unit.parseError)
			throw Object.assign(new Error(`Analysis of the AST failed: ${unit.parseError}`), { code: 'InvalidSolidity' })
		if (parse) {
			this.#options = clone(options)
			this.#session = session
		}
		this.#compiled = undefined
		this.#unit = unit
		return this
	}
	fromSource(source, opts) {
		if (typeof source !== 'string') return this.#edit('parse', { ast: JSON.stringify(source) }, opts)
		if ((opts?.loggingLevel ?? this.#defaults.options.loggingLevel)?.toLowerCase() === 'info')
			console.log('loading AST from source text')
		return this.#edit('parse', { target: source }, opts)
	}
	injectShadow(fragment, opts) {
		const ast = typeof fragment !== 'string'
		return this.#edit('shadow', { target: ast ? JSON.stringify(fragment) : fragment, fragment_ast: ast }, opts)
	}
	injectShadowAtEdges(target, opts) {
		opts = optionsObject(opts)
		// Blank array entries are not hooks. A blank string is a hook without statements.
		const list = (value) =>
			Array.isArray(value) ? value.filter((item) => item != null && !/^\s*$/.test(item)) : value == null ? [] : [value]
		return this.#edit('edges', { target, before: list(opts.before), after: list(opts.after) }, opts)
	}
	exposeInternalVariables(opts) {
		return this.#edit('variables', {}, opts)
	}
	exposeInternalFunctions(opts) {
		return this.#edit('functions', {}, opts)
	}
	#build() {
		if (!this.#unit) throw new Error('Ast has no target AST. Call from_source first.')
		if (!this.#compiled) {
			const path = '__VIRTUAL__.sol'
			const response = call(this.#session, {
				op: 'compile',
				language: 'solidity_ast',
				settings: settings(this.#options, 'solidity', { requireAst: true }),
				sources: [{ path, content: JSON.stringify(this.#unit) }],
			})
			// Retain the unmodified source unit before JS artifact normalization.
			const ast = response.raw.sources?.[path]?.ast
			const unit = ast ? clone(ast) : undefined
			const output = new CompileOutput(response, this.#options)
			if (output.hasCompilerErrors()) return { output }
			this.#compiled = { output, unit }
		}
		return this.#compiled
	}
	validate() {
		const { unit, output } = this.#build()
		if (!unit)
			throw new Error(
				'Analysis of the AST failed: ' +
					(output.diagnostics
						.filter((d) => d.severity === 'error')
						.map((d) => d.formattedMessage ?? d.message)
						.join('\n') || 'missing AST output'),
			)
		this.#unit = unit
		return this
	}
	compile() {
		return new CompileOutput(this.#build().output, internal)
	}
	sourceUnit() {
		if (!this.#unit) throw new Error('Ast has no target unit. Call from_source first.')
		return clone(this.#unit)
	}
}

function bytecode(value) {
	if (value == null) return
	if (typeof value === 'string') {
		const hex = call(tools, { op: 'hex', target: value })
		return { hex, bytes: Array.from(Buffer.from(hex.slice(2), 'hex')) }
	}
	if (typeof value.hex === 'string') return bytecode(value.hex)
	const bytes = value instanceof Uint8Array ? value : value.type === 'Buffer' ? value.data : value.bytes
	if (
		!(bytes instanceof Uint8Array) &&
		(!Array.isArray(bytes) || !Array.from(bytes).every((n) => Number.isInteger(n) && n >= 0 && n <= 255))
	) {
		throw new TypeError('Bytecode must contain bytes in the range 0 to 255.')
	}
	const copy = Buffer.from(bytes)
	return { hex: '0x' + copy.toString('hex'), bytes: Array.from(copy) }
}

function linked(code) {
	// A linker may retain relocation offsets after substituting addresses.
	if (
		!code ||
		/__.{38}/s.test(code.object) ||
		(code.object?.includes('__') && Object.keys(code.linkReferences ?? {}).length)
	)
		return
	return bytecode(code.object)
}

function snapshot(name, value, sourcePath, sourceId, project) {
	const evm = value.evm ?? {}
	const creation = evm.bytecode
	const deployed = evm.deployedBytecode
	const data = present({
		name,
		sourcePath,
		sourceId: project ? sourceId : undefined,
		abi: value.abi,
		creationBytecode: linked(creation),
		deployedBytecode: linked(deployed?.bytecode ?? deployed),
		creationSourceMap: creation?.sourceMap,
		metadata: value.metadata,
		userdoc: value.userdoc,
		devdoc: value.devdoc,
		storageLayout: value.storageLayout && {
			...value.storageLayout,
			storage: value.storageLayout.storage ?? [],
			types: value.storageLayout.types ?? {},
		},
		immutableReferences: Object.keys(deployed?.immutableReferences ?? {}).length
			? deployed.immutableReferences
			: undefined,
		methodIdentifiers: project || Object.keys(evm.methodIdentifiers ?? {}).length ? evm.methodIdentifiers : undefined,
		functionDebugData: creation?.functionDebugData,
		gasEstimates: evm.gasEstimates && {
			creation: evm.gasEstimates.creation,
			internal: evm.gasEstimates.internal ?? {},
			external: evm.gasEstimates.external ?? {},
		},
		assembly: evm.assembly,
		legacyAssembly: evm.legacyAssembly,
		opcodes: creation?.opcodes,
		ir: value.ir,
		irOptimized: value.irOptimized,
		ewasm: value.ewasm,
	})
	if (!project) {
		data.userdoc ??= {}
		data.devdoc ??= {}
		data.storageLayout ??= { storage: [], types: {} }
	}
	return data
}

function checkContractOutput(value) {
	const record = (v) => v != null && typeof v === 'object' && !Array.isArray(v)
	const isString = (v) => typeof v === 'string'
	const parameters = (params, event = false) =>
		Array.isArray(params) &&
		Array.from(params).every(
			(param) =>
				record(param) &&
				isString(param.type) &&
				/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?(?:\[\d*\])*$/.test(param.type) &&
				(!param.components?.length || /^tuple(?:\[\d*\])*$/.test(param.type)) &&
				(param.name == null || isString(param.name)) &&
				(param.internalType == null || isString(param.internalType)) &&
				(param.indexed == null || (event && typeof param.indexed === 'boolean')) &&
				(!Object.hasOwn(param, 'components') || parameters(param.components)),
		)
	const unique = new Set()
	const validAbiKind = (item) => {
		if (!abiKinds.includes(item.type)) return false
		if (['constructor', 'receive', 'fallback'].includes(item.type)) {
			if (unique.has(item.type)) return false
			unique.add(item.type)
		}
		if (item.payable != null && typeof item.payable !== 'boolean') return false
		if (item.constant != null && typeof item.constant !== 'boolean') return false
		return !(item.stateMutability == null && item.payable && item.constant)
	}
	if (!record(value)) throw new TypeError('Expected a contract object.')
	if (
		value.abi != null &&
		(!Array.isArray(value.abi) ||
			!Array.from(value.abi).every(
				(item) =>
					record(item) &&
					validAbiKind(item) &&
					(!['function', 'error', 'event'].includes(item.type) || typeof item.name === 'string') &&
					(['fallback', 'receive'].includes(item.type) || parameters(item.inputs, item.type === 'event')) &&
					(item.type !== 'function' || parameters(item.outputs)) &&
					(item.type !== 'event' || typeof item.anonymous === 'boolean') &&
					(item.stateMutability == null || ['pure', 'view', 'payable', 'nonpayable'].includes(item.stateMutability)),
			))
	)
		throw new TypeError('Expected an array of ABI entries.')
	for (const field of ['evm', 'userdoc', 'devdoc', 'storageLayout', 'ewasm']) {
		if (value[field] != null && !record(value[field])) throw new TypeError(`Expected ${field} to be an object.`)
	}
	const isMap = (v, check) => record(v) && Object.values(v).every(check)
	// Foundry accepts the exact serialized metadata string (including
	// whitespace) so callers can compare it with the compiler's output.
	if (value.metadata != null && value.metadata !== '') {
		if (!isString(value.metadata)) throw new TypeError('Expected serialized contract metadata.')
		const meta = JSON.parse(value.metadata)
		if (
			!record(meta) ||
			!record(meta.compiler) ||
			!isString(meta.compiler.version) ||
			!isString(meta.language) ||
			!record(meta.output) ||
			!Array.isArray(meta.output.abi) ||
			!meta.output.abi.every((item) => record(item) && isString(item.type)) ||
			!record(meta.settings) ||
			!record(meta.settings.optimizer) ||
			!isMap(meta.sources, (source) => record(source) && isString(source.keccak256)) ||
			!Number.isInteger(meta.version)
		)
			throw new TypeError('Invalid contract metadata.')
	}
	const isOffset = (v) => Number.isInteger(v) && v >= 0 && v <= 0xffffffff
	const debugEntry = (entry) =>
		record(entry) &&
		['entryPoint', 'id', 'parameterSlots', 'returnSlots'].every((key) => entry[key] == null || isOffset(entry[key]))
	const slots = (v) =>
		Array.isArray(v) && v.every((item) => record(item) && isOffset(item.start) && isOffset(item.length))
	const evm = value.evm ?? {}
	const { bytecode, deployedBytecode, methodIdentifiers, gasEstimates } = evm
	if (methodIdentifiers != null && !isMap(methodIdentifiers, isString))
		throw new TypeError('Invalid method identifiers.')
	if (gasEstimates != null) {
		if (
			!record(gasEstimates) ||
			!['codeDepositCost', 'executionCost', 'totalCost'].every((key) => isString(gasEstimates.creation?.[key]))
		)
			throw new TypeError('Invalid gas estimates.')
		for (const name of ['creation', 'internal', 'external']) {
			if (gasEstimates[name] !== undefined && !isMap(gasEstimates[name], isString))
				throw new TypeError('Invalid gas estimates.')
		}
	}
	const layout = value.storageLayout
	const storageEntry = (entry) =>
		record(entry) &&
		isOffset(entry.astId) &&
		isString(entry.contract) &&
		isString(entry.label) &&
		isOffset(entry.offset) &&
		isString(entry.slot) &&
		isString(entry.type)
	const storageList = (items) => Array.isArray(items) && Array.from(items).every(storageEntry)
	const storageType = (t) =>
		record(t) &&
		isString(t.encoding) &&
		isString(t.label) &&
		isString(t.numberOfBytes) &&
		(t.members == null || storageList(t.members))
	if ((layout != null && !storageList(layout.storage)) || (layout?.types != null && !isMap(layout.types, storageType)))
		throw new TypeError('Invalid storage layout.')
	if (value.ewasm != null && (!isString(value.ewasm.wasm) || (value.ewasm.wast != null && !isString(value.ewasm.wast))))
		throw new TypeError('Invalid WebAssembly output.')
	for (const ir of [value.ir, value.irOptimized])
		if (ir != null && !isString(ir)) throw new TypeError('Invalid IR output.')
	if (evm.assembly != null && !isString(evm.assembly)) throw new TypeError('Invalid assembly.')
	if (deployedBytecode?.immutableReferences != null && !isMap(deployedBytecode.immutableReferences, slots))
		throw new TypeError('Invalid immutable references.')
	for (const code of [bytecode, deployedBytecode, deployedBytecode?.bytecode]) {
		if (code?.functionDebugData != null && !isMap(code.functionDebugData, debugEntry))
			throw new TypeError('Invalid function debug data.')
		if (code?.linkReferences != null && !isMap(code.linkReferences, (libs) => isMap(libs, slots)))
			throw new TypeError('Invalid link references.')
		if ((code?.sourceMap != null && !isString(code.sourceMap)) || (code?.opcodes != null && !isString(code.opcodes)))
			throw new TypeError('Invalid bytecode metadata.')
		if (
			code != null &&
			(!record(code) ||
				(code.object !== undefined
					? !isString(code.object)
					: code !== deployedBytecode || (code.bytecode != null && !record(code.bytecode))))
		)
			throw new TypeError('Invalid bytecode object.')
	}
}

function importedAbi(abi) {
	const parameter = ({ components, ...p }, event = false) => ({
		...p,
		name: p.name ?? '',
		...(event ? { indexed: p.indexed ?? false } : {}),
		...(components?.length ? { components: components.map((c) => parameter(c)) } : {}),
	})
	return abi.map((item) => {
		const entry = { ...item }
		if (Array.isArray(item.inputs)) entry.inputs = item.inputs.map((p) => parameter(p, item.type === 'event'))
		if (Array.isArray(item.outputs)) entry.outputs = item.outputs.map((p) => parameter(p))
		if (['constructor', 'function', 'fallback', 'receive'].includes(item.type)) {
			entry.stateMutability ??= item.payable ? 'payable' : item.constant ? 'view' : 'nonpayable'
			delete entry.constant
			delete entry.payable
		}
		return entry
	})
}

class Contract {
	#state
	constructor(state, owner) {
		if (typeof state?.name !== 'string') throw new TypeError('A contract name is required.')
		if (owner === internal) this.#state = present(state)
		else
			this.#state = clone(
				present({
					...state,
					creationBytecode: bytecode(state.creationBytecode),
					deployedBytecode: bytecode(state.deployedBytecode),
				}),
			)
	}
	static fromSolcContractOutput(name, value) {
		try {
			if (typeof value === 'string') value = JSON.parse(value)
			checkContractOutput(value)
			const normalized = { ...value }
			if (value.abi != null) normalized.abi = importedAbi(value.abi)
			if (value.metadata === '') delete normalized.metadata
			return new Contract(snapshot(name, normalized))
		} catch (cause) {
			throw new Error(`Failed to parse contract JSON: ${cause.message}`, { cause })
		}
	}
	withAddress(address) {
		if (contractLogging === 'info') console.log('setting contract address')
		return new Contract({ ...this.#state, address }, internal)
	}
	withCreationBytecode(value) {
		return new Contract({ ...this.#state, creationBytecode: bytecode(value) }, internal)
	}
	withDeployedBytecode(value) {
		return new Contract({ ...this.#state, deployedBytecode: bytecode(value) }, internal)
	}
	toJson() {
		return clone(this.#state)
	}
	static {
		for (const key of [
			'name',
			'address',
			'creationBytecode',
			'deployedBytecode',
			'abi',
			'metadata',
			'userdoc',
			'devdoc',
			'storageLayout',
			'immutableReferences',
			'methodIdentifiers',
			'functionDebugData',
			'gasEstimates',
			'assembly',
			'legacyAssembly',
			'opcodes',
			'ir',
			'irOptimized',
			'ewasm',
			'creationSourceMap',
		]) {
			Object.defineProperty(Contract.prototype, key, {
				get() {
					const field = this.#state[key]
					if (field == null) return null
					if ((key === 'creationBytecode' || key === 'deployedBytecode') && field.bytes) {
						return { hex: field.hex, bytes: Uint8Array.from(field.bytes) }
					}
					return typeof field === 'object' ? clone(field) : field
				},
			})
		}
	}
}

class SourceArtifacts {
	#data
	constructor(data = {}, owner) {
		this.#data = owner === internal ? data : clone(data)
	}
	get sourcePath() {
		return this.#data.sourcePath ?? null
	}
	get sourceId() {
		return this.#data.sourceId ?? null
	}
	get solcVersion() {
		return this.#data.solcVersion ?? null
	}
	get ast() {
		return this.#data.ast ? new Ast({ solcVersion: this.solcVersion }).fromSource(this.#data.ast) : undefined
	}
	get contracts() {
		return map(this.#data.contracts ?? {}, (state) => new Contract(state, internal))
	}
	toJson() {
		return clone(this.#data)
	}
}

function normalizeNodes(node) {
	node.nodes ??= []
	if (node.body) normalizeNodes(node.body)
	for (const child of node.nodes) normalizeNodes(child)
}

const abiKinds = ['constructor', 'fallback', 'receive', 'function', 'event', 'error']
function byAbiKind(a, b) {
	const order = abiKinds.indexOf(a.type) - abiKinds.indexOf(b.type)
	return order || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
}

function vyperDiagnostic({ message, formattedMessage, severity, sourceLocation: location }) {
	const vyperSourceLocation =
		location &&
		present({
			file: location.file,
			line: location.lineno,
			column: location.col_offset,
		})
	return present({ message, formattedMessage, severity, component: 'vyper', errorType: 'Vyper', vyperSourceLocation })
}

function diagnostic({ type, errorCode, ...rest }) {
	return present({ ...rest, errorType: type, errorCode: errorCode == null ? undefined : Number(errorCode) })
}

function displayPath(file, slashPaths) {
	if (process.platform !== 'win32') return file
	return slashPaths === false ? file.replaceAll('/', '\\') : file.replaceAll('\\', '/')
}

// The disk resolver encodes a drive as "/@drive/C/" inside solc's input.
function decodeDrives(text) {
	return process.platform === 'win32' ? text.replace(/\/@drive\/([A-Za-z])\//g, '$1:/') : text
}

// solc derives each placeholder from "<source unit>:<library>". Rename both
// so that linkers can use either the offsets or the qualified name. Without
// selected offsets, look for a library declaration that matches a placeholder.
function renameLinks(codes, files, rename) {
	const names = new Set()
	let searched = false
	for (const code of codes) {
		if (code.linkReferences) {
			const references = {}
			for (const [unit, libraries] of Object.entries(code.linkReferences)) {
				const group = (references[rename(unit)] ??= {})
				for (const [name, slots] of Object.entries(libraries)) {
					group[name] = [...(group[name] ?? []), ...slots]
					names.add(`${unit}:${name}`)
				}
			}
			code.linkReferences = references
		} else if (!searched && code.object?.includes('__')) {
			searched = true
			for (const [unit, file] of files) {
				for (const [, name] of sourceText(file).matchAll(/\blibrary\s+([A-Za-z_$][\w$]*)/g))
					names.add(`${unit}:${name}`)
			}
		}
	}
	if (!names.size) return
	// Releases before 0.5.0 embed the start of the name instead of its hash.
	const placeholders = (files) => [
		...call(tools, { op: 'placeholders', files }),
		...files.map((name) => ('__' + name.slice(0, 36)).padEnd(40, '_')),
	]
	const from = placeholders([...names])
	const to = placeholders([...names].map((name) => renameContract(name, rename)))
	const holes = new Map(from.map((hole, i) => [hole, to[i]]))
	for (const code of codes) {
		if (code.object) code.object = code.object.replace(/__.{38}/gs, (hole) => holes.get(hole) ?? hole)
	}
}

function sourceText(file) {
	try {
		return require('node:fs').readFileSync(file, 'utf8')
	} catch {
		return ''
	}
}

function renameContract(name, rename) {
	const colon = name.lastIndexOf(':')
	return rename(name.slice(0, colon)) + name.slice(colon)
}

function renameLayout(layout, rename) {
	const members = Object.values(layout?.types ?? {}).flatMap((type) => type.members ?? [])
	for (const slot of [...(layout?.storage ?? []), ...members]) {
		if (slot.contract) slot.contract = renameContract(slot.contract, rename)
	}
}

function projectSource(paths, name, slashPaths) {
	name = decodeDrives(name)
	// Import callbacks return logical source names even for files loaded
	// from an include directory. Follow the same base and include order.
	let file = resolve(paths.root, name)
	const { existsSync } = require('node:fs')
	if (!existsSync(file)) {
		for (const dir of [...paths.include_paths, ...paths.libraries]) {
			const candidate = resolve(dir, name)
			if (existsSync(candidate)) {
				file = candidate
				break
			}
		}
	}
	return displayPath(file, slashPaths)
}

class CompileOutput {
	#primary
	#raw
	#artifacts
	#diagnostics
	constructor(response = {}, opts = {}) {
		if (opts === internal) {
			this.#primary = response.#primary
			this.#raw = response.#raw
			this.#artifacts = response.#artifacts
			this.#diagnostics = response.#diagnostics
			return
		}
		const { raw = {}, selected, cacheHit, project, language } = response
		const virtual = response.virtual && displayPath(response.virtual, opts.slashPaths)
		const vyper = (language ?? opts.language) === 'vyper'
		const sourcePathFor = (path) => {
			if (virtual && path === response.virtualKey) return virtual
			if (response.projectPaths) return projectSource(response.projectPaths, path, opts.slashPaths)
			return opts.listed ? displayPath(decodeDrives(path), opts.slashPaths) : path
		}
		// Preserve byte offsets and solc's original message, but expose one
		// consistent identity for artifact keys and diagnostic locations.
		if (response.projectPaths || virtual || opts.listed) {
			for (const item of raw.errors ?? []) {
				for (const field of ['message', 'formattedMessage']) {
					if (item[field]) item[field] = decodeDrives(item[field])
				}
				for (const location of [item.sourceLocation, ...(item.secondarySourceLocations ?? [])]) {
					if (location?.file) location.file = sourcePathFor(location.file)
				}
			}
		}
		this.#diagnostics = (raw.errors ?? []).map(vyper ? vyperDiagnostic : diagnostic)
		if (opts.compilerSeverity != null || opts.ignoredErrorCodes?.length) {
			const threshold = severityLevel[opts.compilerSeverity?.toLowerCase() ?? 'info']
			const ignored = new Set(opts.ignoredErrorCodes)
			// Warnings may be suppressed. Never report a failed compile as successful.
			this.#diagnostics = this.#diagnostics.filter(
				(item) =>
					item.severity === 'error' ||
					(!ignored.has(item.errorCode) && (severityLevel[item.severity] ?? 2) <= threshold),
			)
		}
		if (vyper && raw.errors)
			raw.errors = raw.errors.map(({ message, formattedMessage, severity, sourceLocation }) =>
				present({
					message,
					formattedMessage,
					severity,
					sourceLocation: sourceLocation && { lineno: null, col_offset: null, ...sourceLocation },
				}),
			)
		raw.sources ??= {}
		raw.contracts ??= {}
		if (vyper) delete raw.compiler
		if (project) raw.errors ??= []
		else if (!raw.errors?.length) delete raw.errors
		const sources = []
		const paths = new Map()
		for (const path of [...Object.keys(raw.sources), ...Object.keys(raw.contracts)]) {
			if (!paths.has(path)) paths.set(path, sourcePathFor(path))
		}
		// Foundry 0.19.5 compiles listed files under absolute names, which also
		// appear in ASTs and link references. Project and virtual builds use
		// relative names there and only publish absolute source and contract keys.
		// An encoded drive is internal, so every build publishes the file instead.
		const rename = (unit) =>
			opts.listed || decodeDrives(unit) !== unit ? (paths.get(unit) ?? sourcePathFor(unit)) : unit
		const renamed = !vyper && [...paths.keys()].some((unit) => rename(unit) !== unit)
		if (renamed) {
			const outputs = Object.values(raw.contracts).flatMap((items) => Object.values(items))
			renameLinks(
				outputs.flatMap(({ evm }) => [evm?.bytecode, evm?.deployedBytecode].filter(Boolean)),
				paths,
				rename,
			)
			for (const item of outputs) {
				renameLayout(item.storageLayout, rename)
				renameLayout(item.transientStorageLayout, rename)
			}
		}
		for (const [path, sourcePath] of paths) {
			const file = Object.hasOwn(raw.sources, path) ? raw.sources[path] : {}
			const items = Object.hasOwn(raw.contracts, path) ? raw.contracts[path] : {}
			const ast = vyper ? undefined : file.ast
			if (ast) normalizeNodes(ast)
			// Parsing alone omits imported units, so inspect the nodes themselves.
			if (ast) {
				for (const node of [ast, ...ast.nodes]) {
					if (node.absolutePath) node.absolutePath = rename(node.absolutePath)
				}
			}
			if (vyper) file.ast = {}
			if (sourcePath !== path) {
				for (const obj of [raw.contracts, raw.sources]) {
					if (Object.hasOwn(obj, path)) {
						obj[sourcePath] = obj[path]
						delete obj[path]
					}
				}
			}
			const contracts = []
			for (const [name, item] of Object.entries(items)) {
				const deployed = item.evm?.deployedBytecode
				if (deployed?.immutableReferences && !Object.keys(deployed.immutableReferences).length)
					delete deployed.immutableReferences
				// solc before 0.6 also emits the flags that stateMutability replaced.
				if (item.abi?.some(({ constant, payable }) => constant != null || payable != null))
					item.abi = importedAbi(item.abi)
				item.abi?.sort(byAbiKind)
				for (const code of [item.evm?.bytecode, deployed]) {
					if (!code?.object) continue
					if (vyper) code.object = code.object.replace(/^0x/, '')
					code.linkReferences ??= {}
				}
				if (!selected || (selected === path && name === opts.select))
					contracts.push([name, snapshot(name, item, sourcePath, file.id, project)])
				item.userdoc ??= {}
				item.devdoc ??= {}
				item.abi ??= null
			}
			if (!selected || selected === path) {
				sources.push([
					sourcePath,
					present({
						sourcePath,
						sourceId: file.id,
						solcVersion: vyper ? undefined : (response.solcVersion ?? opts.solcVersion ?? '0.8.30'),
						ast,
						contracts: Object.fromEntries(contracts),
					}),
				])
			}
		}
		this.#artifacts = Object.fromEntries(sources)
		if (opts.primary != null) this.#primary = virtual ?? sourcePathFor(opts.primary)
		this.#raw = project && cacheHit && !opts.noArtifacts ? { contracts: {}, sources: {}, errors: [] } : raw
	}
	get artifactsJson() {
		return clone(this.#raw)
	}
	get artifacts() {
		return map(this.#artifacts, (data) => new SourceArtifacts(data, internal))
	}
	get artifact() {
		if (this.#primary && Object.hasOwn(this.#artifacts, this.#primary))
			return new SourceArtifacts(this.#artifacts[this.#primary], internal)
		const sources = Object.values(this.#artifacts)
		return sources.length === 1 ? new SourceArtifacts(sources[0], internal) : undefined
	}
	get errors() {
		return this.hasCompilerErrors() ? this.diagnostics : undefined
	}
	get diagnostics() {
		return clone(this.#diagnostics)
	}
	hasCompilerErrors() {
		return this.#diagnostics.some((d) => d.severity === 'error')
	}
	toJson() {
		return present({
			artifact: this.artifact?.toJson(),
			artifacts: Object.keys(this.#artifacts).length ? clone(this.#artifacts) : undefined,
			errors: this.#diagnostics.length ? this.diagnostics : undefined,
			rawArtifacts: this.artifactsJson,
		})
	}
}

exports.Ast = exports.JsAst = Ast
exports.Compiler = exports.JsCompiler = Compiler
exports.CompileOutput = exports.JsCompileOutput = CompileOutput
exports.Contract = exports.JsContract = Contract
exports.SourceArtifacts = exports.JsSourceArtifacts = SourceArtifacts
