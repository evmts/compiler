// Source model: a byte-accurate Solidity tokenizer and a declaration/member splitter.
// Nothing here type-checks. The model only has to be conservative: whenever it cannot
// describe a file it says so (`opaque`) and the engine falls back to whole-file handling.
import { createHash } from 'node:crypto'
import { isUtf8 } from 'node:buffer'

export const sha = (text) => createHash('sha1').update(text, 'latin1').digest('base64')

// The file is decoded as latin1, so one character is one byte and offsets match solc's.
const TOKEN = new RegExp(
	[
		'[ \\t\\r\\n\\f\\v]+',
		'(//[^\\r\\n]*|/\\*[^]*?\\*/)',
		'((?:hex|unicode)?"(?:[^"\\\\\\r\\n]|\\\\[^])*"|(?:hex|unicode)?\'(?:[^\'\\\\\\r\\n]|\\\\[^])*\')',
		'([A-Za-z_$][\\w$]*)',
		'(0[xX][\\da-fA-F_]*|(?:\\d[\\d_]*(?:\\.\\d[\\d_]*)?|\\.\\d[\\d_]*)(?:[eE]-?[\\d_]+)?)',
		'(>>>=|>>>|>>=|<<=|\\*\\*|>>|<<|=>|->|:=|==|!=|<=|>=|&&|\\|\\||\\+\\+|--|[-+*/%&|^]=|[-+*/%&|^~!<>=?:;,.(){}\\[\\]])',
	].join('|'),
	'y',
)
// solc treats these code points inside comments specially (line ends, bidi controls).
const ODD_COMMENT = /\xe2\x80[\xa8-\xae]|\xe2\x81[\xa6-\xa9]/

const WORD = 1
const PUNCT = 2
const STRING = 3
const NUMBER = 4
const DOC = 5

function tokenize(text) {
	const kind = []
	const start = []
	const end = []
	const value = []
	let at = 0
	let previousWordEnd = -1
	while (at < text.length) {
		TOKEN.lastIndex = at
		const m = TOKEN.exec(text)
		if (!m) return null
		const next = TOKEN.lastIndex
		if (m[1] !== undefined) {
			const c = m[1]
			if (ODD_COMMENT.test(c)) return null
			const doc = c.startsWith('///') || (c.startsWith('/**') && c.length > 4) || c.includes('SPDX-License-Identifier')
			if (doc) {
				kind.push(DOC)
				start.push(at)
				end.push(next)
				value.push(c)
			}
		} else {
			const k = m[2] !== undefined ? STRING : m[3] !== undefined ? WORD : m[4] !== undefined ? NUMBER : m[5] !== undefined ? PUNCT : 0
			if (k) {
				// `1ether` and `1 ether` are not the same program, so gluing is part of the token.
				const glued = k !== PUNCT && previousWordEnd === at
				kind.push(k)
				start.push(at)
				end.push(next)
				value.push(glued ? `\u0001${m[0]}` : m[0])
				if (k !== PUNCT) previousWordEnd = next
			}
		}
		at = next
	}
	return { kind, start, end, value }
}

const FUNCTION_LIKE = new Set(['function', 'modifier', 'constructor', 'fallback', 'receive'])
const OPEN = new Set(['(', '[', '{'])
const CLOSE = new Set([')', ']', '}'])

export class SourceModel {
	constructor(path, content) {
		this.path = path
		this.buffer = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8')
		this.contentHash = createHash('sha256').update(this.buffer).digest('base64')
		this.opaque = true
		this.imports = []
		this.aliases = []
		this.decls = []
		this.prelude = { hash: '', names: [] }
		this.fullHash = this.skeletonHash = this.contentHash
		if (!isUtf8(this.buffer)) return
		const tokens = tokenize(this.buffer.toString('latin1'))
		if (!tokens) return
		this.tokens = tokens
		try {
			this.#split()
			this.opaque = false
		} catch (error) {
			if (!(error instanceof Unparsable)) throw error
			this.decls = []
		}
	}

	// Index one past the end of the construct starting at `i`: a `;` or a closing `}` at depth 0.
	#endOf(i, limit, closesOnBrace) {
		const { value, kind } = this.tokens
		let depth = 0
		for (; i < limit; i++) {
			if (kind[i] !== PUNCT) continue
			const v = value[i]
			if (OPEN.has(v)) depth++
			else if (CLOSE.has(v)) {
				if (--depth < 0) throw new Unparsable()
				if (depth === 0 && v === '}' && closesOnBrace) return i + 1
			} else if (v === ';' && depth === 0) return i + 1
		}
		throw new Unparsable()
	}

	#bodyStart(i, limit) {
		const { value, kind } = this.tokens
		let depth = 0
		for (; i < limit; i++) {
			if (kind[i] !== PUNCT) continue
			const v = value[i]
			if (v === '{' && depth === 0) return i
			if (OPEN.has(v)) depth++
			else if (CLOSE.has(v)) depth--
		}
		return limit
	}

	// Describes tokens [from, to). Doc comments are dropped unless `keepDocs`: inside bodies they
	// can steer code generation (memory-safe-assembly), elsewhere they only feed metadata.
	#chunk(from, to, keepDocs) {
		const { value, kind } = this.tokens
		const names = new Set()
		const full = new Set()
		let text = ''
		for (let i = from; i < to; i++) {
			if (kind[i] === DOC && !keepDocs) continue
			text += `${value[i]}\n`
			if (kind[i] !== WORD) continue
			names.add(value[i])
			if (value[i] === 'new') {
				for (let j = i + 1; j < to && (kind[j] === WORD || value[j] === '.'); j++) if (kind[j] === WORD) full.add(value[j])
			} else if (value[i] === 'type' && value[i + 1] === '(') {
				for (let j = i + 2; j < to && value[j] !== ')'; j++) if (kind[j] === WORD) full.add(value[j])
			}
		}
		return { from, to, hash: sha(text), names: [...names], full }
	}

	#member(i, limit) {
		const { value, kind } = this.tokens
		const head = value[i]
		const callable = FUNCTION_LIKE.has(head) && (head !== 'function' || kind[i + 1] === WORD)
		const end = this.#endOf(i, limit, callable || head === 'struct' || head === 'enum')
		const split = callable ? this.#bodyStart(i, end) : end
		let name = null
		if (callable || ['struct', 'enum', 'event', 'error', 'type'].includes(head)) {
			name = head === 'constructor' || head === 'fallback' || head === 'receive' ? null : value[i + 1]
		} else if (head !== 'using') {
			let depth = 0
			for (let j = i; j < end; j++) {
				if (kind[j] === WORD && depth === 0) name = value[j]
				if (OPEN.has(value[j])) depth++
				else if (CLOSE.has(value[j])) depth--
				if (depth === 0 && (value[j] === '=' || value[j] === ';')) break
			}
		}
		const sig = this.#chunk(i, split, false)
		const body = split < end ? this.#chunk(split, end, true) : null
		return { name, sig, body, end }
	}

	#skipDocs(i, limit) {
		while (i < limit && this.tokens.kind[i] === DOC) i++
		return i
	}

	#split() {
		const { value, kind } = this.tokens
		const n = value.length
		const prelude = []
		const bodies = []
		let i = this.#skipDocs(0, n)
		while (i < n) {
			const head = value[i]
			if (head === 'pragma') {
				const end = value.indexOf(';', i) + 1
				if (!end) throw new Unparsable()
				prelude.push(this.#chunk(i, end, false))
				i = end
			} else if (head === 'using') {
				const end = this.#endOf(i, n, false)
				prelude.push(this.#chunk(i, end, false))
				i = end
			} else if (head === 'import') {
				const end = this.#endOf(i, n, false)
				this.#import(i, end)
				i = end
			} else if (head === 'contract' || head === 'interface' || head === 'library' || head === 'abstract') {
				const at = head === 'abstract' ? i + 1 : i
				if (kind[at + 1] !== WORD) throw new Unparsable()
				const open = this.#bodyStart(i, n)
				const end = this.#endOf(open, n, true)
				const header = this.#chunk(i, open + 1, false)
				for (const name of header.names) header.full.add(name)
				const members = []
				let j = this.#skipDocs(open + 1, end - 1)
				while (j < end - 1) {
					const member = this.#member(j, end - 1)
					members.push(member)
					if (member.body) bodies.push(member.body)
					j = this.#skipDocs(member.end, end - 1)
				}
				const tail = this.#chunk(end - 1, end, false)
				this.decls.push({ file: this, kind: value[at], name: value[at + 1], header, members, tail })
				i = end
			} else {
				const member = this.#member(i, n)
				if (member.body) bodies.push(member.body)
				this.decls.push({ file: this, kind: 'free', name: member.name, member })
				i = member.end
			}
			i = this.#skipDocs(i, n)
		}
		this.prelude = {
			chunks: prelude,
			hash: prelude.map((c) => c.hash).join(),
			names: [...new Set(prelude.flatMap((c) => c.names))],
		}
		let skeleton = ''
		let all = ''
		let b = 0
		for (let t = 0; t < n; t++) {
			all += `${value[t]}\n`
			while (b < bodies.length && t >= bodies[b].to) b++
			if (b < bodies.length && t >= bodies[b].from) {
				if (t === bodies[b].from) skeleton += '{}\n'
			} else skeleton += `${value[t]}\n`
		}
		this.skeletonHash = sha(skeleton)
		this.fullHash = sha(all)
	}

	#import(from, end) {
		const { value, kind } = this.tokens
		let literal
		for (let i = from; i < end; i++) {
			if (kind[i] === STRING) literal = value[i]
			if (value[i] === 'as' && kind[i + 1] === WORD) {
				this.aliases.push([value[i + 1], kind[i - 1] === WORD ? value[i - 1] : null])
			}
		}
		if (!literal || literal.includes('\\')) throw new Unparsable()
		this.imports.push(Buffer.from(literal.replace(/^\u0001/, '').slice(1, -1), 'latin1').toString('utf8'))
	}

	// Every chunk with a stable identity, used to carry source offsets between versions.
	chunkIndex() {
		if (this.index) return this.index
		const index = new Map()
		const add = (owner, chunk) => {
			if (!chunk) return
			for (let k = 0; ; k++) {
				const id = `${owner}|${chunk.hash}|${k}`
				if (index.has(id)) continue
				index.set(id, chunk)
				return
			}
		}
		for (const decl of this.decls) {
			const owner = `${decl.kind}|${decl.name}`
			if (decl.kind === 'free') {
				add(owner, decl.member.sig)
				add(owner, decl.member.body)
				continue
			}
			add(`${owner}|<`, decl.header)
			add(`${owner}|>`, decl.tail)
			for (const m of decl.members) {
				add(owner, m.sig)
				add(owner, m.body)
			}
		}
		for (const chunk of this.prelude.chunks ?? []) add('prelude', chunk)
		this.index = index
		return index
	}
}

class Unparsable extends Error {}

// Returns a function that maps byte ranges of `before` to the same tokens in `after`,
// or null when a range does not sit on tokens that exist in both versions.
export function rangeMapper(before, after) {
	if (before === after || before.contentHash === after.contentHash) return (start, length) => [start, length]
	if (before.opaque || after.opaque) return () => null
	const target = new Int32Array(before.tokens.start.length).fill(-1)
	const current = after.chunkIndex()
	for (const [id, chunk] of before.chunkIndex()) {
		const match = current.get(id)
		if (!match) continue
		// Doc comments outside bodies are not hashed, so walk both sides skipping them.
		let j = match.from
		for (let i = chunk.from; i < chunk.to; i++) {
			if (before.tokens.kind[i] === DOC && chunk.hash === match.hash && !sameToken(before, i, after, j)) continue
			while (j < match.to && !sameToken(before, i, after, j)) j++
			if (j >= match.to) break
			target[i] = j++
		}
	}
	const locate = (array, offset) => {
		let low = 0
		let high = array.length - 1
		while (low <= high) {
			const mid = (low + high) >> 1
			if (array[mid] === offset) return mid
			if (array[mid] < offset) low = mid + 1
			else high = mid - 1
		}
		return -1
	}
	return (start, length) => {
		const first = locate(before.tokens.start, start)
		const last = locate(before.tokens.end, start + length)
		if (first < 0 || last < 0 || target[first] < 0 || target[last] < 0) return null
		const from = after.tokens.start[target[first]]
		return [from, after.tokens.end[target[last]] - from]
	}
}

const sameToken = (a, i, b, j) => a.tokens.kind[i] === b.tokens.kind[j] && a.tokens.value[i] === b.tokens.value[j]
