// One compile, N runnable contract variants.
//
// Every variant is a conditional arm in ONE source program. The selector is the
// address of an unlinked library: solc must treat it as opaque, it is legal in
// pure functions, libraries and constructors, and solc reports the byte offset
// of every use. Choosing a variant is therefore a 20-byte memcpy per use.
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const LIB_FILE = '__variant.sol'
const LIB = '__V'
const SWAP = {
	'+': ['-'], '-': ['+'], '*': ['/'], '/': ['*'], '%': ['*'],
	'<': ['<=', '>='], '<=': ['<', '>'], '>': ['>=', '<='], '>=': ['>', '<'],
	'==': ['!='], '!=': ['=='], '&&': ['||'], '||': ['&&'],
	'&': ['|'], '|': ['&'], '^': ['&'], '<<': ['>>'], '>>': ['<<'],
	'+=': ['-='], '-=': ['+='], '*=': ['/='], '/=': ['*='],
}

let solc
export function compileJson(input) {
	solc ??= require('solc')
	return JSON.parse(solc.compile(JSON.stringify(input)))
}

export const errorsOf = (out) => (out.errors ?? []).filter((e) => e.severity === 'error')

export function makeInput(project, sources, selection) {
	return {
		language: 'Solidity',
		sources: Object.fromEntries(Object.entries(sources).map(([f, content]) => [f, { content }])),
		settings: {
			optimizer: { enabled: true, runs: 200 },
			...project.settings,
			metadata: { bytecodeHash: 'none', appendCBOR: false },
			outputSelection: selection ?? {
				[project.file]: { [project.contract]: ['evm.bytecode.object', 'evm.bytecode.linkReferences', 'evm.methodIdentifiers'] },
			},
		},
	}
}

export function artifact(project, out) {
	const evm = out.contracts?.[project.file]?.[project.contract]?.evm
	return evm && { bytecode: evm.bytecode.object, links: evm.bytecode.linkReferences, methods: evm.methodIdentifiers }
}

/** Find every mutation site in the files listed in project.mutate. */
export async function discover(project, compile = compileJson) {
	const out = await compile(makeInput(project, project.sources, { '*': { '': ['ast'] } }))
	if (errorsOf(out).length) throw new Error(errorsOf(out)[0].formattedMessage)
	const mutants = []
	for (const file of project.mutate) {
		const bytes = Buffer.from(project.sources[file])
		const text = (s, e) => bytes.toString('utf8', s, e)
		const range = (n) => { const [s, l] = n.src.split(':').map(Number); return [s, s + l] }
		const add = (kind, start, end, op, replacement) =>
			mutants.push({ id: mutants.length + 1, file, kind, start, end, op, replacement, line: text(0, start).split('\n').length })

		const deletable = (n) => {
			if (n?.nodeType !== 'ExpressionStatement' && n?.nodeType !== 'EmitStatement') return
			const [s, e] = range(n)
			const semi = text(e, bytes.length).match(/^\s*;/)
			if (semi) add('stmt', s, e + Buffer.byteLength(semi[0]), 'delete statement', '{}')
		}
		const visit = (n) => {
			if (Array.isArray(n)) return n.forEach(visit)
			if (!n || typeof n !== 'object') return
			switch (n.nodeType) {
				case 'InlineAssembly': case 'InheritanceSpecifier': case 'ArrayTypeName': return
				case 'VariableDeclaration': if (n.constant) return; break
				case 'Block': case 'UncheckedBlock': n.statements.forEach(deletable); break
				case 'IfStatement': {
					deletable(n.trueBody); deletable(n.falseBody)
					const [s, e] = range(n.condition)
					if (n.condition.nodeType !== 'Literal') for (const v of ['true', 'false']) add('expr', s, e, `condition -> ${v}`, v)
					break
				}
				case 'BinaryOperation': {
					// Constant-folded expressions have rational types that a ternary would change.
					if (n.function || /^t_rational/.test(n.typeDescriptions.typeIdentifier)) break
					const [s, e] = range(n)
					const r = text(...range(n.rightExpression))
					// Keep whatever parentheses the source has around each operand.
					const [, le] = range(n.leftExpression), [rs] = range(n.rightExpression)
					const gap = text(le, rs)
					for (const op of SWAP[n.operator] ?? []) {
						if (gap.split(n.operator).length === 2) add('expr', s, e, `${n.operator} -> ${op}`, text(s, le) + gap.replace(n.operator, op) + text(rs, e))
					}
					const lit = n.rightExpression
					if (lit.nodeType === 'Literal' && lit.kind === 'number' && /^\d+$/.test(r)) {
						add('expr', s, e, `${r} -> ${BigInt(r) + 1n}`, text(s, rs) + (BigInt(r) + 1n) + text(rs + r.length, e))
					}
					break
				}
				case 'Assignment': {
					const [s, e] = range(n), [, le] = range(n.leftHandSide), [rs] = range(n.rightHandSide)
					const gap = text(le, rs)
					for (const op of SWAP[n.operator] ?? []) {
						if (gap.split(n.operator).length === 2) add('expr', s, e, `${n.operator} -> ${op}`, text(s, le) + gap.replace(n.operator, op) + text(rs, e))
					}
					break
				}
				case 'UnaryOperation': {
					const [s, e] = range(n), t = text(s, e)
					if (n.function) break
					if (n.operator === '!') add('expr', s, e, 'drop !', t.slice(1))
					if (n.operator === '++') add('expr', s, e, '++ -> --', t.replace('++', '--'))
					if (n.operator === '--') add('expr', s, e, '-- -> ++', t.replace('--', '++'))
				}
			}
			for (const [k, v] of Object.entries(n)) if (k !== 'typeDescriptions' && v && typeof v === 'object') visit(v)
		}
		visit(out.sources[file].ast.nodes)
	}
	return mutants
}

/** The ordinary way: rewrite the source for one variant. */
export function plainSources(project, m) {
	const b = Buffer.from(project.sources[m.file])
	const wrap = m.kind === 'expr' ? `(${m.replacement})` : m.replacement
	return { ...project.sources, [m.file]: b.toString('utf8', 0, m.start) + wrap + b.toString('utf8', m.end) }
}

/** Merge many variants into one program. Also returns output ranges, used to blame solc errors on variants. */
export function weave(project, mutants) {
	const sources = { ...project.sources, [LIB_FILE]: `// SPDX-License-Identifier: MIT\npragma solidity >=0.8.0;\nlibrary ${LIB} {}\n` }
	const ranges = {}
	for (const file of project.mutate) {
		const input = Buffer.from(project.sources[file])
		const sites = new Map()
		for (const m of mutants) if (m.file === file) {
			const key = `${m.start}:${m.end}`
			if (!sites.has(key)) sites.set(key, { start: m.start, end: m.end, kind: m.kind, arms: [] })
			sites.get(key).arms.push(m)
		}
		const order = [...sites.values()].sort((a, b) => a.start - b.start || b.end - a.end)
		const chunks = []; let pos = 0, next = 0
		const spans = (ranges[file] = [])
		const emit = (s) => { const b = Buffer.isBuffer(s) ? s : Buffer.from(s); chunks.push(b); pos += b.length }
		// Mutated arms hold untouched text (only one variant is ever active), so size
		// grows with nesting depth, not exponentially.
		const copy = (from, to) => {
			while (next < order.length && order[next].start < to) {
				const site = order[next++]
				emit(input.subarray(from, site.start))
				const begin = pos
				if (site.kind === 'stmt') {
					emit(`{if(${site.arms.map((m) => `address(${LIB})!=address(${m.id})`).join('&&')}){`)
					copy(site.start, site.end)
					emit('}}')
				} else {
					emit('(')
					for (const m of site.arms) {
						emit(`address(${LIB})==address(${m.id})?(`)
						const armStart = pos
						emit(m.replacement)
						spans.push({ start: armStart, end: pos, ids: [m.id] })
						emit('):')
					}
					emit('('); copy(site.start, site.end); emit('))')
				}
				spans.push({ start: begin, end: pos, ids: site.arms.map((m) => m.id) })
				from = site.end
			}
			emit(input.subarray(from, to))
		}
		copy(0, input.length)
		emit(`\nimport {${LIB}} from "${LIB_FILE}";\n`)
		sources[file] = Buffer.concat(chunks).toString('utf8')
	}
	return { sources, ranges }
}

/**
 * Compile all variants with few solc runs. Selection code costs gas on every
 * execution, so dense programs run faster as several images of `perImage` variants. Variants solc rejects
 * are located by error position and removed; unlocatable failures (for example
 * stack too deep) split the set. Returns images plus variants needing a normal compile.
 */
export async function compileVariants(project, mutants, compile = compileJson, perImage = 100) {
	const images = [], leftover = []
	let compiles = 0
	const build = async (set) => {
		while (set.length) {
			const { sources, ranges } = weave(project, set)
			const out = await compile(makeInput(project, sources))
			compiles++
			const errors = errorsOf(out)
			const art = !errors.length && artifact(project, out)
			if (art) {
				const offsets = (art.links?.[LIB_FILE]?.[LIB] ?? []).map((l) => l.start)
				const template = Buffer.from(art.bytecode.replace(/__\$[0-9a-f]{34}\$__/g, '0'.repeat(40)), 'hex')
				images.push({ template, offsets, methods: art.methods, ids: new Set(set.map((m) => m.id)) })
				return
			}
			const blamed = new Set()
			for (const e of errors) {
				const at = e.sourceLocation
				const hit = (ranges[at?.file] ?? []).filter((r) => r.start <= at.start && at.end <= r.end).sort((a, b) => a.end - a.start - (b.end - b.start))[0]
				hit?.ids.forEach((id) => blamed.add(id))
			}
			if (blamed.size && blamed.size < set.length) {
				leftover.push(...set.filter((m) => blamed.has(m.id)))
				set = set.filter((m) => !blamed.has(m.id))
			} else if (set.length === 1) { leftover.push(set[0]); return } else {
				const half = set.length >> 1
				await build(set.slice(0, half))
				set = set.slice(half)
			}
		}
	}
	for (let i = 0; i < mutants.length; i += perImage) await build(mutants.slice(i, i + perImage))
	const byId = new Map(images.flatMap((im) => [...im.ids].map((id) => [id, im])))
	return { images, leftover, compiles, imageOf: (id) => byId.get(id) }
}

/** Produce the creation bytecode of one variant; id 0 is the unmodified program. */
export function select(image, id) {
	if (id !== 0 && !image.ids.has(id)) throw new RangeError(`variant ${id} is not in this image`)
	const code = Buffer.from(image.template)
	for (const o of image.offsets) code.writeUInt32BE(id, o + 16)
	return code
}
