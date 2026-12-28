// Seeded source edits. They are textual on purpose: many break the build, which is part of the test.
export function random(seed) {
	let state = seed >>> 0
	return () => {
		state = (state + 0x6d2b79f5) >>> 0
		let t = Math.imul(state ^ (state >>> 15), 1 | state)
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296
	}
}

export function mutate(files, rnd, history, focus = null) {
	const pick = (list) => list[Math.floor(rnd() * list.length)]
	const paths = Object.keys(files).sort()
	const aimed = focus ? paths.filter((p) => focus.test(p)) : []
	const path = pick(aimed.length ? aimed : paths)
	const source = files[path]
	const lines = source.split('\n')
	const at = (test) => {
		const found = lines.flatMap((l, i) => (test(l, i) ? [i] : []))
		return found.length ? pick(found) : -1
	}
	const edit = (i, ...replacement) => (i < 0 ? null : { [path]: [...lines.slice(0, i), ...replacement, ...lines.slice(i + 1)].join('\n') })
	const statement = (l) => /^\s+[\w.[\]]+ .*;$|^\s+return .*;$|^\s+\w.*\);$/.test(l)
	const tag = Math.floor(rnd() * 1e6)
	const kinds = {
		comment: () => {
			const i = at((l) => statement(l) || l.endsWith('{'))
			return edit(i, `\t// note ${tag}`, lines[i])
		},
		blank: () => {
			const i = at(() => true)
			return edit(i, '', lines[i])
		},
		indent: () => ({ [path]: source.replaceAll('\n\t', '\n\t\t') }),
		number: () => {
			const i = at((l) => /\b\d+\b/.test(l) && !l.includes('pragma') && !l.includes('//'))
			return i < 0 ? null : edit(i, lines[i].replace(/\b\d+\b/, String(1 + (tag % 7))))
		},
		operator: () => {
			const i = at((l) => / [-+*/] /.test(l) && !/^\s*(\*|\/)/.test(l))
			return i < 0 ? null : edit(i, lines[i].replace(/ [-+*/] /, pick([' + ', ' - ', ' * ', ' / '])))
		},
		dropLine: () => edit(at(statement)),
		dupLine: () => {
			const i = at(statement)
			return i < 0 ? null : edit(i, lines[i], lines[i])
		},
		swapLines: () => {
			const i = at((l, k) => statement(l) && statement(lines[k + 1] ?? ''))
			return i < 0 ? null : { [path]: [...lines.slice(0, i), lines[i + 1], lines[i], ...lines.slice(i + 2)].join('\n') }
		},
		doc: () => {
			const i = at((l) => /^\s*(function|contract|modifier|error|event) /.test(l))
			return edit(i, `/// @dev revision ${tag}`, lines[i])
		},
		dropDoc: () => edit(at((l) => /^\s*\/\/\/ /.test(l))),
		addFunction: () => {
			const i = at((l) => /^\s+function .*\{$/.test(l))
			return edit(i, `\tfunction extra${tag}(uint256 a) ${pick(['internal', 'public'])} pure returns (uint256) { return a * ${tag}; }`, lines[i])
		},
		dropFunction: () => {
			const i = at((l) => /^\s+function .*\{$/.test(l))
			if (i < 0) return null
			const indent = lines[i].match(/^\s+/)[0]
			const end = lines.indexOf(`${indent}}`, i)
			return end < 0 ? null : { [path]: [...lines.slice(0, i), ...lines.slice(end + 1)].join('\n') }
		},
		addState: () => {
			const i = at((l) => /^(abstract )?contract .*\{$/.test(l))
			return i < 0 ? null : edit(i, lines[i], `\tuint256 private pad${tag};`)
		},
		addFree: () => ({ [path]: `${source}\nfunction free${tag % 5}(uint256 a) pure returns (uint256) { return a + ${tag}; }\n` }),
		shadow: () => ({ [path]: `${source}\n${pick(['library', 'contract', 'interface'])} ${pick(['Words', 'Strings', 'Fresh', 'Ledger', 'Math'])} {}\n` }),
		visibility: () => {
			const i = at((l) => /\b(internal|public|external|private)\b/.test(l))
			return i < 0 ? null : edit(i, lines[i].replace(/\b(internal|public|external|private)\b/, pick(['internal', 'public', 'external', 'private'])))
		},
		dropImport: () => edit(at((l) => l.startsWith('import'))),
		dropFile: () => ({ [path]: null }),
		addFile: () => ({
			[path.replace(/[^/]+$/, `Added${tag % 9}.sol`)]:
				`// SPDX-License-Identifier: MIT\npragma solidity ^0.8.20;\nimport "./${path.split('/').pop()}";\ncontract Added${tag % 9} { function f() external pure returns (uint256) { return ${tag}; } }\n`,
		}),
		typo: () => {
			const i = Math.floor(rnd() * source.length)
			return { [path]: source.slice(0, i) + pick(['{', '}', '"', '/*', 'x', ';', '']) + source.slice(i + 1) }
		},
		license: () => ({ [path]: source.replace(/SPDX-License-Identifier: \S+/, `SPDX-License-Identifier: ${pick(['MIT', 'BSD-3-Clause'])}`) }),
		unicode: () => {
			const i = at(statement)
			return edit(i, '\t/* déjà vu ✓ */', lines[i])
		},
	}
	// Broken trees are usually repaired by an undo, like a person would.
	const last = history.at(-1)
	if (last && rnd() < (last.failed ? 0.8 : 0.12)) {
		history.pop()
		return { kind: 'undo', changes: last.undo }
	}
	const kind = pick(Object.keys(kinds))
	const changes = kinds[kind]()
	if (!changes) return { kind: `${kind} (no site)`, changes: {} }
	const undo = Object.fromEntries(Object.keys(changes).map((p) => [p, files[p] ?? null]))
	history.push({ undo, failed: false })
	return { kind, changes }
}
