// Drives the REAL @tevm/compiler native addon and has the Lean checker judge its output.
// usage: node run.mjs <repo checkout> <addon.node> <receipt binary> <out dir> [functions per file]
import { spawnSync } from 'node:child_process'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'

const [repo, addon, receipt, out, limit = '6'] = process.argv.slice(2)
process.env.NODE_OPTIONS = `--require=${join(import.meta.dirname, 'solcjs-quiet.cjs')}`
const { Ast } = createRequire(import.meta.url)(addon)
const solcVersion = '0.8.30'
const clone = (x) => JSON.parse(JSON.stringify(x))

const parse = (source) => clone(new Ast({ solcVersion }).fromSource(source).sourceUnit())
const contractsOf = (unit) => unit.nodes.filter((n) => n.nodeType === 'ContractDefinition')
const functionsOf = (contract) => contract.nodes.filter((n) => n.nodeType === 'FunctionDefinition' && n.body)
const some = (x, f) => !!x && typeof x === 'object' && (f(x) || Object.values(x).some((y) => some(y, f)))
const count = (x, f) => (x && typeof x === 'object' ? +!!f(x) + Object.values(x).reduce((n, y) => n + count(y, f), 0) : 0)
const isReturn = (n) => n?.nodeType === 'Return'

// The hooks the user asked for, parsed by solc directly rather than taken from the addon's output.
const hookCache = new Map()
const statements = (snippets) => {
	const key = snippets.join('\n')
	if (!hookCache.has(key)) {
		const content = `pragma solidity ^0.8.0;\ncontract H { function h() internal {\n${key}\n} }\n`
		const input = { language: 'Solidity', sources: { h: { content } }, settings: { stopAfter: 'parsing', outputSelection: { '*': { '': ['ast'] } } } }
		const solc = join(process.env.HOME, `.svm/${solcVersion}/solc-${solcVersion}`)
		const unit = JSON.parse(spawnSync(solc, ['--standard-json'], { input: JSON.stringify(input), encoding: 'utf8', maxBuffer: 2 ** 28 }).stdout).sources.h.ast
		hookCache.set(key, functionsOf(contractsOf(unit)[0])[0].body.statements)
	}
	return clone(hookCache.get(key))
}
// Source spans of hooks refer to the fragment text, whose exact layout is the addon's business.
const noSpans = (x) => {
	if (x && typeof x === 'object') for (const k of Object.keys(x)) {
		if (k === 'src' || k === 'nativeSrc' || k === 'nameLocation') delete x[k]
		else noSpans(x[k])
	}
	return x
}

const plain = { before: ['require(true);'], after: ['require(true);', 'require(1 > 0);'] }
const local = { before: ['uint256 __checkpoint = 1;'], after: ['require(__checkpoint == 1);'] }
const cases = []
const refused = []

function edges(name, unit, contract, fn, hooks, selector) {
	const old = clone(unit)
	let next
	try {
		next = clone(new Ast({ solcVersion, instrumentedContract: contract.name }).fromSource(clone(unit)).injectShadowAtEdges(selector, hooks).sourceUnit())
	} catch (error) {
		refused.push(`${name}: ${String(error.message).split('\n')[0]}`)
		return
	}
	const top = old.id
	const ids = []
	const walk = (x) => { if (x && typeof x === 'object') { if (Number.isInteger(x.id)) ids.push(x.id); Object.values(x).forEach(walk) } }
	walk(old)
	const high = Math.max(...ids, top)
	// Drop spans inside added nodes only; the original's spans stay under the checker's eye.
	const dropAdded = (x) => {
		if (!x || typeof x !== 'object') return
		for (const y of Object.values(x)) if (y && typeof y === 'object') {
			if (y.id > high && !(y.nodeType === 'Block' && y.statements.some((s) => s.id <= high))) noSpans(y)
			else dropAdded(y)
		}
	}
	dropAdded(next)
	cases.push({ name, functionId: fn.id, before: noSpans(statements(hooks.before ?? [])), after: noSpans(statements(hooks.after ?? [])), old, new: next })
}

// 1. Hand-written adverse control flow.
const NESTED = `pragma solidity ^0.8.0;
interface I { function g() external returns (uint256); }
contract Nested {
  uint256 hits;
  function empty() public {}
  function onlyReturn() public pure returns (uint256) { return 1; }
  function branches(uint256 x) public returns (uint256) { if (x > 9) return 1; else if (x > 8) return 2; else { if (x > 7) { return 3; } } hits++; return 4; }
  function loops(uint256 x) public returns (uint256) { for (uint256 i; i < x; i++) if (i == 3) return i; while (x > 0) { unchecked { x--; if (x == 5) return x; } } do return x; while (false); }
  function tries(I t) public returns (uint256) { try t.g() returns (uint256 v) { return v; } catch Error(string memory) { return 1; } catch { { { return 2; } } } }
  function tuple() public returns (uint256 a) { (, uint256 b) = (1, 2); a = b; }
}`
{
	const unit = parse(NESTED)
	const contract = contractsOf(unit).find((c) => c.name === 'Nested')
	for (const fn of functionsOf(contract)) {
		edges(`nested/${fn.name}`, unit, contract, fn, plain, fn.name)
		edges(`nested/${fn.name}+local`, unit, contract, fn, local, fn.name)
	}
	const fn = functionsOf(contract).find((f) => f.name === 'branches')
	edges('nested/before-only', unit, contract, fn, { before: ['hits += 1;'] }, fn.name)
	edges('nested/after-only', unit, contract, fn, { after: ['hits += 1;'] }, fn.name)
	edges('nested/assembly-hook', unit, contract, fn, { after: ['assembly { let z := 1 }'] }, fn.name)
}

// 2. The repository's own contract fixtures, read in place.
const fixtures = join(repo, 'libs/compiler/test/fixtures/contracts')
for (const file of readdirSync(fixtures).filter((f) => f.endsWith('.sol')).sort()) {
	let unit
	try { unit = parse(readFileSync(join(fixtures, file), 'utf8')) } catch (error) {
		refused.push(`${file}: ${String(error.message).split('\n')[0]}`)
		continue
	}
	const all = contractsOf(unit).flatMap((c) => {
		const names = functionsOf(c).map((f) => f.name)
		return functionsOf(c).filter((f) => f.kind === 'function' && names.filter((n) => n === f.name).length === 1 && !some(f.body, (n) => n.nodeType === 'InlineAssembly')).map((f) => [c, f])
	})
	// Prefer the functions with the most return paths.
	all.sort((a, b) => count(b[1].body, isReturn) - count(a[1].body, isReturn))
	for (const [c, f] of all.slice(0, +limit)) edges(`${file}/${c.name}.${f.name}`, unit, c, f, plain, f.name)
	if (all.length) edges(`${file}/${all[0][0].name}.${all[0][1].name}+local`, unit, all[0][0], all[0][1], local, all[0][1].name)
}

// Scale: one large generated unit.
{
	const wide = Array.from({ length: 600 }, (_, i) => `function f${i}(uint256 x) public pure returns (uint256) { if (x > ${i}) return x; for (uint256 j; j < x; j++) { if (j == ${i}) return j; } return x + ${i}; }`)
	const unit = parse(`pragma solidity ^0.8.0;\ncontract Wide {\n${wide.join('\n')}\n}`)
	const contract = contractsOf(unit)[0]
	edges('scale/600-functions', unit, contract, functionsOf(contract)[300], plain, 'f300')
}

// 3. Fragment stitching: ids and declaration references only.
const COUNTER = 'pragma solidity ^0.8.0;\ncontract C { uint256 n; function get() public view returns (uint256) { uint256 k = n; return k; } }'
for (const strategy of ['safe', 'replace']) for (const [label, body] of [['plain', 'return n + 1;'], ['local', 'uint256 a = n; uint256 b = a + 1; return b;']]) {
	const name = strategy === 'safe' ? 'extra' : 'get'
	const next = new Ast({ solcVersion, instrumentedContract: 'C' }).fromSource(COUNTER).injectShadow(`function ${name}() public view returns (uint256) { ${body} }`, { resolveConflictStrategy: strategy }).sourceUnit()
	cases.push({ name: `stitch/${strategy}/${label}`, new: clone(next) })
}

const judge = (list, file) => {
	const path = join(out, file)
	writeFileSync(path, list.map((c) => JSON.stringify(c)).join('\n') + '\n')
	const t = process.hrtime.bigint()
	const r = spawnSync(receipt, [path], { encoding: 'utf8', maxBuffer: 2 ** 28 })
	const ms = Number(process.hrtime.bigint() - t) / 1e6
	if (r.status === null || r.status > 1) throw new Error(`receipt failed (${r.status}): ${r.stderr}`)
	return { verdicts: r.stdout.trim().split('\n').map((l) => JSON.parse(l)), ms }
}

const { verdicts } = judge(cases, 'cases.jsonl')
const failing = verdicts.filter((v) => !v.ok)
const nodes = (c) => count(c.new, (n) => n.nodeType)
console.log(`REAL output: ${verdicts.length} cases, ${verdicts.length - failing.length} pass, ${failing.length} fail, ${refused.length} refused by the addon`)
console.log(`  returns covered: ${cases.reduce((n, c, i) => n + (c.old && verdicts[i].covered ? count(c.old.nodes.flatMap((k) => k.nodes ?? []).find((f) => f.id === c.functionId)?.body, isReturn) : 0), 0)}`)
const why = {}
for (const v of failing) {
	const k = Object.keys(v).filter((x) => v[x] === false && x !== 'ok').join('+')
	;(why[k] ??= []).push(v.name)
}
for (const [k, names] of Object.entries(why)) console.log(`  FAIL ${k} (${names.length}): ${names.slice(0, 6).join(', ')}${names.length > 6 ? ', ...' : ''}`)
for (const r of refused) console.log(`  refused ${r}`)

// 4. Negative controls: damage passing real outputs; every one must be rejected.
const passing = cases.filter((c, i) => c.functionId !== undefined && verdicts[i].ok)
const high = (c) => { let m = 0; const w = (x) => { if (x && typeof x === 'object') { if (Number.isInteger(x.id)) m = Math.max(m, x.id); Object.values(x).forEach(w) } }; w(c.old); return m }
const target = (c) => { let hit; some(c.new, (n) => n.id === c.functionId && (hit = n)); return hit }
const listsWithReturn = (c) => { const ls = []; const w = (x) => { if (x && typeof x === 'object') { if (Array.isArray(x) && x.some(isReturn)) ls.push(x); Object.values(x).forEach(w) } }; w(target(c).body); return ls }
const mutations = {
	dropReturnHook: (c) => { const l = listsWithReturn(c)[0]; if (!l) return false; const i = l.findIndex(isReturn); if (i < 1) return false; l.splice(i - 1, 1) },
	hookAfterReturn: (c) => { const l = listsWithReturn(c)[0]; if (!l) return false; const i = l.findIndex(isReturn); if (i < 1) return false; [l[i - 1], l[i]] = [l[i], l[i - 1]] },
	dropFallthroughHook: (c) => { if (!c.after.length) return false; target(c).body.statements.pop() },
	dropEntryHook: (c) => { if (!c.before.length) return false; target(c).body.statements.shift() },
	duplicateId: (c) => { const s = target(c).body.statements; if (s.length < 2) return false; s.at(-1).id = s[0].id },
	reuseOriginalId: (c) => { target(c).body.statements.at(-1).id = c.functionId },
	editOriginal: (c) => { const f = target(c); f.name = `${f.name}_` },
	editOriginalSpan: (c) => { target(c).src = '0:0:0' },
	extraStatement: (c) => { target(c).body.statements.push({ id: high(c) + 100000, nodeType: 'RevertStatement' }) },
	wrongFunction: (c) => { const other = c.new.nodes.flatMap((n) => n.nodes ?? []).find((n) => n.nodeType === 'FunctionDefinition' && n.body && n.id !== c.functionId); if (!other) return false; c.functionId = other.id },
	staleAssignment: (c) => { let hit; some(c.new, (n) => n.nodeType === 'VariableDeclarationStatement' && (hit = n)); if (!hit) return false; hit.assignments = [987654321] },
}
const mutants = []
for (const c of passing) for (const [kind, mutate] of Object.entries(mutations)) {
	const m = clone(c)
	if (mutate(m) !== false) mutants.push({ ...m, name: `${kind}@${c.name}` })
}
const judged = mutants.length ? judge(mutants, 'mutants.jsonl').verdicts : []
const escaped = judged.filter((v) => v.ok)
console.log(`NEGATIVE controls: ${judged.length} mutants, ${judged.length - escaped.length} rejected, ${escaped.length} escaped`)
for (const kind of Object.keys(mutations)) console.log(`  ${kind}: ${judged.filter((v) => v.name.startsWith(`${kind}@`)).length}`)
for (const v of escaped.slice(0, 5)) console.log(`  ESCAPED ${v.name}`)

// 5. Cost of a receipt, whole process including JSON parsing, on the largest unit.
const big = cases.filter((c) => c.old).sort((a, b) => nodes(b) - nodes(a))[0]
if (big) {
	const ms = Array.from({ length: 11 }, () => judge([big], 'one.jsonl').ms).sort((a, b) => a - b)
	console.log(`COST largest unit ${big.name}, ${nodes(big)} nodes: median ${ms[5].toFixed(1)} ms, min ${ms[0].toFixed(1)}, max ${ms[10].toFixed(1)} (n=11)`)
}
process.exitCode = escaped.length ? 1 : 0
