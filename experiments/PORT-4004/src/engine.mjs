// Semantic delta compiler for Solidity. Keeps the last good artifact of every contract, works
// out which contracts an edit can reach, asks an unmodified solc for exactly those, and rebases
// source maps and metadata hashes of everything else.
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { posix } from 'node:path'
import { ipfsMultihash, sourceAddress } from './content-address.mjs'
import { SourceModel, rangeMapper, sha } from './model.mjs'

const ANALYSIS = ['abi', 'metadata']
const CODEGEN = [
	...ANALYSIS,
	'evm.bytecode.object',
	'evm.bytecode.sourceMap',
	'evm.bytecode.linkReferences',
	'evm.deployedBytecode.object',
	'evm.deployedBytecode.sourceMap',
	'evm.deployedBytecode.linkReferences',
	'evm.deployedBytecode.immutableReferences',
]
// Contract size warnings come from code generation, so an analysis-only run does not repeat them.
const CODEGEN_CODES = new Set(['5574', '3860'])
// solc emits these once per run, at the first site it meets, not once per site.
const ONCE_PER_RUN = new Set(['2394'])
const IPFS_MARK = /6970667358221220([0-9a-f]{64})/g
const KEPT_VERSIONS = 8

export class DeltaCompiler {
	#files = new Map()
	#units = new Map()
	#diagnostics = new Map()
	#visible = new Map()
	#closures = new Map()
	#pending = new Set()
	#analysed = new Map() // declaration id -> key at the last successful run
	#emitter = new WeakMap() // code generation diagnostic -> contract that produced it
	#mappers = new WeakMap()
	#addresses = new WeakMap()
	#queue = Promise.resolve()
	#order = null

	/**
	 * @param {{solc: string, settings?: object, remappings?: string[], jobs?: number,
	 *   granularity?: 'semantic' | 'file'}} options
	 */
	constructor({ solc, settings = {}, remappings = [], jobs = 1, granularity = 'semantic' }) {
		const mode = settings.metadata?.bytecodeHash ?? 'ipfs'
		if (mode !== 'ipfs' && mode !== 'none') throw new Error(`metadata.bytecodeHash "${mode}" is not supported`)
		if (settings.metadata?.useLiteralContent) throw new Error('metadata.useLiteralContent is not supported')
		this.solc = solc
		this.settings = settings
		this.jobs = jobs
		this.granularity = granularity
		this.remappings = remappings
			.map((r) => [r.slice(0, r.indexOf('=')), r.slice(r.indexOf('=') + 1)])
			.sort((a, b) => b[0].length - a[0].length)
		if (this.remappings.some(([prefix]) => prefix.includes(':'))) throw new Error('context remappings are not supported')
		this.remappingStrings = remappings
	}

	/** Applies `{path: content | null}`; null deletes. Calls are serialized. */
	update(changes) {
		const run = this.#queue.then(() => this.#update(changes))
		this.#queue = run.catch(() => {})
		return run
	}

	async #update(changes) {
		const started = performance.now()
		const structural = new Set()
		const body = new Set()
		const trivia = new Set()
		for (const [path, content] of Object.entries(changes)) {
			const before = this.#files.get(path)
			if (content === null) {
				if (!before) continue
				this.#files.delete(path)
				this.#diagnostics.delete(path)
				structural.add(path)
				continue
			}
			const after = new SourceModel(path, content)
			if (before?.contentHash === after.contentHash) continue
			this.#files.set(path, after)
			if (!before || before.opaque || after.opaque || before.skeletonHash !== after.skeletonHash) structural.add(path)
			else if (before.fullHash !== after.fullHash) body.add(path)
			else trivia.add(path)
		}
		const touched = [...structural, ...body, ...trivia]
		if (structural.size) {
			this.#visible.clear()
			this.#closures.clear()
			this.#order = null
		} else if (touched.length) {
			this.#visible.clear() // holds declarations of replaced models
		}
		const dependents = this.#dependents(touched)
		const structurallyReached = structural.size ? this.#dependents(structural) : new Set()

		const semantic = this.granularity === 'semantic'
		const scope = new Set(this.#pending)
		for (const path of semantic ? [...structurallyReached, ...body] : dependents) scope.add(path)
		if (semantic) {
			// Retained diagnostics must not point into text that moved.
			const moved = new Set(touched)
			for (const [path, list] of this.#diagnostics) {
				if (list.some((d) => locations(d).some((l) => moved.has(l.file)))) scope.add(path)
			}
		}

		// Re-key every declaration that could see a change; trivia cannot change a key.
		const keys = new Map()
		const rekey = semantic ? new Set([...structurallyReached, ...this.#dependents(body), ...this.#pending]) : dependents
		for (const path of this.#pending) rekey.add(path)
		for (const path of rekey) {
			const file = this.#files.get(path)
			if (!file) continue
			for (const [id, key] of this.#unitKeys(file)) {
				keys.set(id, key)
				if (this.#analysed.get(id) !== key) scope.add(path)
			}
		}
		for (const path of [...scope]) if (!this.#files.has(path)) scope.delete(path)

		const wanted = new Map()
		for (const path of scope) {
			const file = this.#files.get(path)
			if (file.opaque) wanted.set(path, ['*'])
			else {
				const names = file.decls
					.filter((d) => d.kind !== 'free')
					.filter((d) => {
						const id = `${path}:${d.name}`
						const key = keys.get(id) ?? this.#units.get(id)?.key
						return !this.#units.get(id)?.versions.has(key)
					})
					.map((d) => d.name)
				// A reused contract whose code generation warning moved has to emit it again.
				if (touched.includes(path) || this.#pending.has(path)) {
					for (const d of this.#diagnostics.get(path) ?? []) {
						const name = this.#emitter.get(d)
						if (name && !names.includes(name) && file.decls.some((c) => c.name === name)) names.push(name)
					}
				}
				if (names.length) wanted.set(path, names)
			}
		}
		const planned = performance.now()

		let stats = { solcRuns: 0, solcMs: 0 }
		if (scope.size) {
			const { outputs, elapsed } = await this.#runSolc(scope, wanted, new Set([...structurallyReached, ...this.#pending]))
			stats = { solcRuns: outputs.length, solcMs: elapsed }
			const failure = this.#absorbDiagnostics(outputs, wanted)
			if (failure) {
				for (const path of [...scope, ...dependents]) this.#pending.add(path)
				return { ...this.#result(false, started, planned, scope, wanted, stats, touched), diagnostics: failure }
			}
			this.#pending.clear()
			this.#absorbContracts(outputs, scope, wanted, keys)
		}
		for (const [id, unit] of this.#units) {
			const file = this.#files.get(unit.path)
			if (!file || (!file.opaque && !file.decls.some((d) => d.name === unit.name))) this.#units.delete(id)
			else if (keys.has(id)) unit.key = keys.get(id)
		}
		for (const [id, key] of keys) this.#analysed.set(id, key)
		return this.#result(true, started, planned, scope, wanted, stats, touched)
	}

	#result(ok, started, planned, scope, wanted, stats, touched) {
		const finished = performance.now()
		return {
			ok,
			diagnostics: this.#reported(),
			stats: {
				...stats,
				changedFiles: touched.length,
				analysedFiles: scope.size,
				generated: [...wanted].flatMap(([path, names]) => names.map((name) => `${path}:${name}`)),
				planMs: planned - started,
				totalMs: finished - started,
			},
		}
	}

	#reported() {
		const once = new Set()
		return [...this.#diagnostics.keys()].sort().flatMap((path) =>
			this.#diagnostics.get(path).filter((d) => {
				if (!ONCE_PER_RUN.has(d.errorCode)) return true
				return !once.has(d.errorCode) && once.add(d.errorCode)
			}),
		)
	}

	// ---- import graph -------------------------------------------------------------------------

	#resolve(from, target) {
		if (target.startsWith('./') || target.startsWith('../')) return posix.normalize(posix.join(posix.dirname(from), target))
		const mapping = this.remappings.find(([prefix]) => target.startsWith(prefix))
		return mapping ? mapping[1] + target.slice(mapping[0].length) : target
	}

	#closure(path) {
		const known = this.#closures.get(path)
		if (known) return known
		const seen = new Set([path])
		for (const at of seen) for (const target of this.#files.get(at)?.imports ?? []) seen.add(this.#resolve(at, target))
		this.#closures.set(path, seen)
		return seen
	}

	#dependents(paths) {
		const wanted = new Set(paths)
		const out = new Set([...wanted].filter((p) => this.#files.has(p)))
		if (!wanted.size) return out
		for (const path of this.#files.keys()) {
			if (out.has(path)) continue
			for (const p of this.#closure(path)) {
				if (wanted.has(p)) {
					out.add(path)
					break
				}
			}
		}
		return out
	}

	// name -> declarations that name may denote anywhere in the import closure of `path`.
	#scopeOf(path) {
		const known = this.#visible.get(path)
		if (known) return known
		const names = new Map()
		const aliases = []
		for (const p of this.#closure(path)) {
			const file = this.#files.get(p)
			if (!file) continue
			for (const decl of file.decls) {
				if (!names.has(decl.name)) names.set(decl.name, [])
				names.get(decl.name).push(decl)
			}
			aliases.push(...file.aliases)
		}
		const targets = new Map()
		for (const [alias, original] of aliases) {
			if (!original) continue
			for (const decl of names.get(original) ?? []) {
				if (!targets.has(alias)) targets.set(alias, new Set(names.get(alias)))
				targets.get(alias).add(decl)
			}
		}
		for (const [alias, decls] of targets) names.set(alias, [...decls])
		this.#visible.set(path, names)
		return names
	}

	// ---- keys ---------------------------------------------------------------------------------

	*#unitKeys(file) {
		if (file.opaque) return
		const closure = [...this.#closure(file.path)]
		const whole =
			this.granularity === 'file' || closure.some((p) => this.#files.get(p)?.opaque)
				? sha(closure.map((p) => `${p}\n${this.#files.get(p)?.contentHash}`).join('\n'))
				: null
		for (const [i, decl] of file.decls.entries()) {
			// Free functions can be overloaded, contracts cannot.
			yield [`${file.path}:${decl.kind === 'free' ? `#${i}:` : ''}${decl.name}`, whole ? sha(`${whole}${decl.name}`) : this.#reach(decl)]
		}
	}

	// Hash of everything the code of `root` can depend on. Names are matched textually against
	// every visible declaration, so the set is an over-approximation of what solc resolves.
	//  - bases, `new X` and `type(X)` pull in all of X;
	//  - other uses of a contract type pull in its signatures;
	//  - libraries contribute the members whose names occur in the reached code.
	#reach(root) {
		const parts = []
		const names = new Set()
		const preludes = new Set()
		const modes = new Map()
		const libraries = new Map()
		const todo = []
		const include = (file, chunk, follow) => {
			parts.push(chunk.hash)
			todo.push([file, chunk.names, follow ? chunk.full : null])
		}
		const enter = (decl, full) => {
			const mode = modes.get(decl) ?? 0
			if (mode >= (full ? 2 : 1)) return
			modes.set(decl, full ? 2 : 1)
			const { file } = decl
			parts.push(`${file.path}:${decl.kind}:${decl.name}:${full}`)
			if (!preludes.has(file)) {
				preludes.add(file)
				parts.push(file.prelude.hash)
				todo.push([file, file.prelude.names, null])
			}
			if (decl.kind === 'free') {
				if (mode) return
				include(file, decl.member.sig, true)
				if (decl.member.body) include(file, decl.member.body, true)
				return
			}
			include(file, decl.header, full)
			if (decl.kind === 'library' && !full) {
				libraries.set(decl, new Set())
				return
			}
			for (const m of decl.members) {
				include(file, m.sig, full)
				if (m.body) {
					if (full) include(file, m.body, true)
					else parts.push('{}')
				}
			}
		}
		enter(root, true)
		for (;;) {
			while (todo.length) {
				const [file, found, full] = todo.pop()
				const visible = this.#scopeOf(file.path)
				for (const name of found) {
					names.add(name)
					for (const decl of visible.get(name) ?? []) enter(decl, full?.has(name) ?? false)
				}
			}
			for (const [decl, taken] of libraries) {
				if (modes.get(decl) === 2) continue
				for (const m of decl.members) {
					if (taken.has(m) || (m.name !== null && !names.has(m.name))) continue
					taken.add(m)
					parts.push(decl.name)
					include(decl.file, m.sig, true)
					if (m.body) include(decl.file, m.body, true)
				}
			}
			if (!todo.length) return sha(parts.join('\n'))
		}
	}

	// ---- solc ---------------------------------------------------------------------------------

	// Once any contract requests bytecode, solc 0.8.30 generates code for every contract listed in
	// outputSelection. So code generation lists only what is wanted, and a parallel run without
	// bytecode covers the files whose ABI, metadata or diagnostics are still missing.
	async #runSolc(scope, wanted, stale) {
		const runs = this.#partition(wanted).map((roots) => ({
			roots,
			outputSelection: Object.fromEntries(roots.map((p) => [p, Object.fromEntries(wanted.get(p).map((name) => [name, CODEGEN]))])),
		}))
		const covered = new Set([...wanted.keys()].flatMap((p) => [...this.#closure(p)]))
		const analysis = [...scope].filter((p) => {
			if (!covered.has(p)) return true
			if (!stale.has(p) || wanted.get(p)?.includes('*')) return false
			return this.#files.get(p).decls.some((d) => d.kind !== 'free' && !wanted.get(p)?.includes(d.name))
		})
		if (analysis.length) {
			runs.push({ roots: analysis, outputSelection: Object.fromEntries(analysis.map((p) => [p, { '*': ANALYSIS }])) })
		}
		const started = performance.now()
		const outputs = await Promise.all(
			runs.map(async ({ roots, outputSelection }) => {
				const sources = {}
				for (const p of new Set(roots.flatMap((root) => [...this.#closure(root)]))) {
					const file = this.#files.get(p)
					if (file) sources[p] = { content: file.buffer.toString('utf8') }
				}
				const settings = { ...this.settings, remappings: this.remappingStrings, outputSelection }
				return { sources, output: await execSolc(this.solc, { language: 'Solidity', sources, settings }) }
			}),
		)
		return { outputs, elapsed: performance.now() - started }
	}

	#partition(wanted) {
		const paths = [...wanted.keys()]
		const jobs = Math.min(this.jobs, Math.ceil(paths.length / 4))
		if (jobs <= 1) return paths.length ? [paths] : []
		// Longest-first onto the least loaded process; earlier code size is the cost estimate.
		const cost = (p) => {
			let total = this.#files.get(p).buffer.length / 8
			for (const name of wanted.get(p)) {
				const versions = this.#units.get(`${p}:${name}`)?.versions
				if (versions) for (const v of versions.values()) total = Math.max(total, v.creation.code.length)
			}
			return total
		}
		const groups = Array.from({ length: jobs }, () => ({ load: 0, paths: [] }))
		for (const [c, p] of paths.map((p) => [cost(p), p]).sort((a, b) => b[0] - a[0])) {
			const group = groups.reduce((a, b) => (b.load < a.load ? b : a))
			group.load += c
			group.paths.push(p)
		}
		return groups.map((g) => g.paths)
	}

	// Returns the diagnostics of a failed run. Those are not retained: solc stops early on errors,
	// so they say nothing about warnings elsewhere.
	#absorbDiagnostics(outputs, wanted) {
		const seen = new Set()
		const analysed = new Set()
		const fresh = new Map()
		let failed = false
		for (const { sources, output } of outputs) {
			for (const p of Object.keys(sources)) analysed.add(p)
			for (const d of output.errors ?? []) {
				if (d.severity === 'error') failed = true
				const identity = JSON.stringify(d)
				if (seen.has(identity)) continue
				seen.add(identity)
				const file = d.sourceLocation?.file ?? ''
				if (!fresh.has(file)) fresh.set(file, [])
				fresh.get(file).push(d)
			}
		}
		if (failed) return [...fresh.values()].flat()
		this.#diagnostics.delete('')
		for (const path of analysed) {
			const old = this.#diagnostics.get(path) ?? []
			const list = fresh.get(path) ?? []
			const regenerated = wanted.get(path)
			for (const d of old) {
				const name = this.#emitter.get(d)
				if (name && !regenerated?.includes(name) && !regenerated?.includes('*')) list.push(d)
			}
			if (list.length) this.#diagnostics.set(path, list)
			else this.#diagnostics.delete(path)
		}
		if (fresh.has('')) this.#diagnostics.set('', fresh.get(''))
		for (const [path, list] of fresh) {
			for (const d of list) {
				if (CODEGEN_CODES.has(d.errorCode)) this.#emitter.set(d, this.#declAt(path, d.sourceLocation))
			}
		}
		return null
	}

	#declAt(path, location) {
		const file = this.#files.get(path)
		if (!file || file.opaque) return null
		return file.decls.find((d) => d.header && file.tokens.start[d.header.from] === location.start)?.name
	}

	#absorbContracts(outputs, scope, wanted, keys) {
		const files = new Map(this.#files)
		for (const { output } of outputs) {
			const byId = []
			for (const [path, { id }] of Object.entries(output.sources ?? {})) byId[id] = path
			for (const [path, contracts] of Object.entries(output.contracts ?? {})) {
				if (!scope.has(path)) continue
				if (wanted.get(path)?.includes('*')) {
					for (const [id, unit] of this.#units) if (unit.path === path && !(unit.name in contracts)) this.#units.delete(id)
				}
				for (const [name, contract] of Object.entries(contracts)) {
					const id = `${path}:${name}`
					let unit = this.#units.get(id)
					if (!unit) this.#units.set(id, (unit = { path, name, key: undefined, versions: new Map() }))
					unit.abi = contract.abi
					unit.metadata = { text: contract.metadata, files }
					if (!contract.evm?.bytecode) continue
					const key = keys.get(id) ?? unit.key ?? 'opaque'
					unit.versions.delete(key)
					unit.versions.set(key, {
						files,
						creation: codeRecord(contract.evm.bytecode, byId),
						deployed: codeRecord(contract.evm.deployedBytecode, byId),
					})
					unit.key = key
					while (unit.versions.size > KEPT_VERSIONS) unit.versions.delete(unit.versions.keys().next().value)
				}
			}
		}
		// Hashes embedded in code belong to whichever contract has that metadata now.
		let owners
		const ownerOf = (unit, hash) => {
			if (this.#metadataHash(unit) === hash) return unit
			owners ??= new Map([...this.#units.values()].map((u) => [this.#metadataHash(u), u]))
			return owners.get(hash)
		}
		for (const unit of this.#units.values()) {
			const version = unit.versions.get(unit.key)
			if (version?.files !== files) continue
			for (const record of [version.creation, version.deployed]) {
				for (const m of record.code.matchAll(IPFS_MARK)) {
					const owner = ownerOf(unit, m[1])
					if (owner) record.hashes.push([m.index + 16, owner.path, owner.name])
				}
			}
		}
	}

	// ---- materialization ----------------------------------------------------------------------

	contracts() {
		return [...this.#units.values()].map(({ path, name }) => ({ path, name }))
	}

	/** Artifact of one contract in the current sources; null if unknown or compilation is failing. */
	artifact(path, name) {
		const unit = this.#units.get(`${path}:${name}`)
		if (!unit || this.#pending.size) return null
		const version = unit.versions.get(unit.key)
		return {
			abi: unit.abi,
			metadata: this.#metadata(unit),
			bytecode: version && this.#code(version.creation, version.files),
			deployedBytecode: version && this.#code(version.deployed, version.files),
		}
	}

	#address(file) {
		let address = this.#addresses.get(file)
		if (!address) this.#addresses.set(file, (address = sourceAddress(file.buffer)))
		return address
	}

	#metadata(unit) {
		const record = unit.metadata
		if (!record.text || record.files === this.#files) return record.text
		let { text } = record
		for (const path of this.#closure(unit.path)) {
			const before = record.files.get(path)
			const after = this.#files.get(path)
			if (before === after || before?.contentHash === after?.contentHash) continue
			const from = this.#address(before)
			const to = this.#address(after)
			const at = text.indexOf(`${JSON.stringify(path)}:{"keccak256":"${from.keccak256}"`)
			if (at < 0) throw new Error(`metadata of ${unit.path}:${unit.name} does not list ${path}`)
			let tail = text.slice(at).replace(from.keccak256, to.keccak256)
			for (const i of [0, 1]) tail = tail.replace(from.urls[i], to.urls[i])
			text = text.slice(0, at) + tail
		}
		if (text !== record.text) unit.metadata = { text, files: new Map(this.#files) }
		return text
	}

	#metadataHash(unit) {
		const text = this.#metadata(unit)
		if (!text) return null
		if (unit.hashed !== text) {
			unit.hashed = text
			unit.hash = ipfsMultihash(Buffer.from(text)).toString('hex', 2)
		}
		return unit.hash
	}

	#code(record, files) {
		let object = record.code
		for (const [at, path, name] of record.hashes) {
			const owner = this.#units.get(`${path}:${name}`)
			const hash = owner && this.#metadataHash(owner)
			if (hash) object = object.slice(0, at) + hash + object.slice(at + 64)
		}
		const engine = this
		return {
			object,
			linkReferences: record.linkReferences,
			immutableReferences: record.immutableReferences,
			get sourceMap() {
				return engine.#sourceMap(record, files)
			},
		}
	}

	#mapper(before, path) {
		const after = this.#files.get(path)
		if (!after) return () => null
		let byTarget = this.#mappers.get(before)
		if (!byTarget) this.#mappers.set(before, (byTarget = new WeakMap()))
		let mapper = byTarget.get(after)
		if (!mapper) byTarget.set(after, (mapper = rangeMapper(before, after)))
		return mapper
	}

	#sourceMap(record, files) {
		if (!record.sourceMap) return record.sourceMap
		if (!this.#order) {
			const paths = [...this.#files.keys()].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
			this.#order = new Map(paths.map((p, i) => [p, i]))
		}
		const mappers = new Map()
		const previous = ['', '', '', '', '']
		const current = ['', '', '', '', '']
		const out = []
		for (const entry of record.sourceMap.split(';')) {
			if (entry) {
				const fields = entry.split(':')
				for (let i = 0; i < fields.length; i++) if (fields[i] !== '') current[i] = fields[i]
			}
			let [start, length, index, jump, depth] = current
			if (index !== '-1') {
				const path = record.byId[index]
				if (path === undefined) index = String(this.#order.size + Number(index) - record.byId.length)
				else {
					let map = mappers.get(path)
					if (!map) mappers.set(path, (map = this.#mapper(files.get(path), path)))
					if (start !== '-1') {
						const range = map(Number(start), Number(length))
						if (!range) throw new Error(`cannot rebase ${path}:${start}:${length}`)
						start = String(range[0])
						length = String(range[1])
					}
					index = String(this.#order.get(path))
				}
			}
			const next = [start, length, index, jump, depth]
			let last = -1
			for (let i = 0; i < 5; i++) if (next[i] !== previous[i]) last = i
			let text = ''
			for (let i = 0; i <= last; i++) {
				if (i) text += ':'
				if (next[i] !== previous[i]) text += next[i]
				previous[i] = next[i]
			}
			out.push(text)
		}
		return out.join(';')
	}
}

function codeRecord(evm, byId) {
	return {
		code: evm.object,
		sourceMap: evm.sourceMap,
		linkReferences: evm.linkReferences,
		immutableReferences: evm.immutableReferences,
		hashes: [],
		byId,
	}
}

const locations = (d) => [d.sourceLocation, ...(d.secondarySourceLocations ?? [])].filter(Boolean)

export function execSolc(solc, input) {
	return new Promise((resolve, reject) => {
		const child = spawn(solc, ['--no-import-callback', '--standard-json'], { cwd: tmpdir(), stdio: ['pipe', 'pipe', 'pipe'] })
		const out = []
		let err = ''
		child.on('error', reject)
		child.stdin.on('error', () => {})
		child.stdout.on('data', (chunk) => out.push(chunk))
		child.stderr.on('data', (chunk) => (err += chunk))
		child.on('close', (code) => {
			try {
				resolve(JSON.parse(Buffer.concat(out).toString('utf8')))
			} catch {
				reject(new Error(`solc exited with ${code}: ${err.slice(0, 2000)}`))
			}
		})
		child.stdin.end(JSON.stringify(input))
	})
}
