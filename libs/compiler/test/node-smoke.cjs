const assert = require('node:assert/strict')
const { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { test } = require('node:test')
const { Ast, Compiler } = require('..')

test('loads the native package and recompiles an instrumented Solidity AST', () => {
	const ast = new Ast()
		.fromSource('contract Counter { uint256 private value; }')
		.injectShadow('function readValue() external view returns (uint256) { return value; }')
	const compiler = new Compiler({ cacheEnabled: false })
	const output = compiler.compileSources({ 'Counter.sol': ast.sourceUnit() })
	assert.equal(output.hasCompilerErrors(), false, JSON.stringify(output.diagnostics))
	const contract = output.artifacts['Counter.sol'].contracts.Counter
	assert.match(contract.deployedBytecode.hex, /^0x[\da-f]+$/)
	assert.ok(contract.abi.some((entry) => entry.type === 'function' && entry.name === 'readValue'))
})

test('resolves Solidity imports and returns the same native artifact from the project cache', (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'tevm-compiler-e2e-')))
	t.after(() => rmSync(root, { recursive: true, force: true }))
	const path = join(root, 'Counter.sol')
	writeFileSync(path, 'pragma solidity ^0.8.30; import "./Base.sol"; contract Counter is Base {}')
	writeFileSync(join(root, 'Base.sol'), 'pragma solidity ^0.8.30; contract Base { uint256 public value; }')

	const compiler = Compiler.fromRoot(root)
	const first = compiler.compileProject()
	assert.equal(first.hasCompilerErrors(), false, JSON.stringify(first.diagnostics))
	const contract = first.artifacts[path].contracts.Counter
	assert.match(contract.creationBytecode.hex, /^0x[\da-f]+$/)
	assert.ok(contract.abi.some((entry) => entry.type === 'function' && entry.name === 'value'))

	const cached = compiler.compileProject()
	assert.equal(cached.hasCompilerErrors(), false, JSON.stringify(cached.diagnostics))
	assert.deepEqual(cached.artifactsJson.contracts, {})
	const cachedSource = cached.artifacts[path]
	assert.equal(cachedSource.contracts.Counter.creationBytecode.hex, contract.creationBytecode.hex)
	assert.equal(cachedSource.solcVersion, first.artifacts[path].solcVersion)
	assert.deepEqual(cachedSource.ast.sourceUnit(), first.artifacts[path].ast.sourceUnit())
})

function workspace(t) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'tevm-native-test-')))
	t.after(() => rmSync(root, { recursive: true, force: true }))
	return root
}

test('reopens the project cache, rejects corrupt entries, and keeps settings and versions separate', (t) => {
	const root = workspace(t)
	const file = join(root, 'A.sol')
	writeFileSync(file, 'contract A { function f(uint i) external pure returns(uint) {return i+1;} }')
	const compile = (opts) => Compiler.fromRoot(root, opts).compileProject()
	const result = compile()
	assert.ok(result.artifactsJson.contracts[file])
	const hit = compile()
	assert.deepEqual(hit.artifactsJson.contracts, {})
	assert.deepEqual(hit.artifacts[file].toJson(), result.artifacts[file].toJson())
	const dir = join(root, '.tevm/cache/zig-v1')
	const [entry] = readdirSync(dir)
	writeFileSync(join(dir, entry), 'damaged')
	assert.ok(compile().artifactsJson.contracts[file])
	const optimized = compile({ solcSettings: { optimizer: { enabled: true } } })
	assert.ok(optimized.artifactsJson.contracts[file])
	assert.notEqual(optimized.artifact.contracts.A.creationBytecode.hex, hit.artifact.contracts.A.creationBytecode.hex)
	const other = compile({ solcVersion: '0.8.29' })
	assert.equal(other.artifact.solcVersion, '0.8.29')
	assert.ok(other.artifactsJson.contracts[file])
	writeFileSync(file, 'contract B {}')
	assert.equal(compile().artifact.contracts.B.name, 'B')
})

test('explicitly disabled writes leave the project clean', (t) => {
	const root = workspace(t)
	writeFileSync(join(root, 'A.sol'), 'contract A{}')
	const compiler = Compiler.fromRoot(root, { noArtifacts: true, buildInfoEnabled: true })
	assert.equal(compiler.compileProject().artifact.contracts.A.name, 'A')
	assert.equal(compiler.compileSource('contract B{}').artifact.contracts.B.name, 'B')
	assert.deepEqual(readdirSync(root), ['A.sol'])
})

test('Foundry pin, ignored directories, artifacts and build records survive project reopening', (t) => {
	const root = workspace(t)
	mkdirSync(join(root, 'src/skip'), { recursive: true })
	mkdirSync(join(root, 'src/skipper'))
	writeFileSync(join(root, 'foundry.toml'), '[profile.default]\nsolc_version = "0.8.29"\noptimizer = true\n')
	writeFileSync(join(root, 'src/skip/Bad.sol'), 'bad source')
	const file = join(root, 'src/skipper/C.sol')
	writeFileSync(file, 'contract C {}')
	const c = Compiler.fromFoundryRoot(root, { ignoredPaths: ['src/skip'], buildInfoEnabled: true })
	const result = c.compileProject()
	assert.equal(result.hasCompilerErrors(), false)
	assert.equal(result.artifact.solcVersion, '0.8.29')
	const { artifacts, buildInfos } = c.getPaths()
	const [record] = readdirSync(buildInfos)
	const data = JSON.parse(readFileSync(join(buildInfos, record), 'utf8'))
	assert.equal(data.solcVersion, '0.8.29')
	assert.equal(data.input.settings.optimizer.enabled, true)
	assert.equal(data.input.sources['src/skipper/C.sol'].content, 'contract C {}')
	assert.ok(data.output.contracts['src/skipper/C.sol'].C)
	const dir = join(artifacts, 'tevm-zig')
	const [entry] = readdirSync(dir)
	assert.equal(JSON.parse(readFileSync(join(dir, entry), 'utf8')).contractName, 'C')
	assert.equal(c.compileProject({ solcVersion: '0.8.30' }).artifact.solcVersion, '0.8.30')
	assert.equal(c.compileProject().artifact.solcVersion, '0.8.29')
})

test('explicit search paths bypass memoization and observe dependency edits', (t) => {
	const root = workspace(t)
	mkdirSync(join(root, 'lib'))
	const path = join(root, 'lib/Base.sol')
	const compiler = Compiler.fromRoot(root, { includePaths: ['lib'] })
	assert.ok(compiler.getPaths().includePaths.includes(join(root, 'lib')))
	const compile = () => {
		const out = compiler.compileSources({ 'C.sol': 'import "Base.sol"; contract C is Base {}' })
		assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.diagnostics))
		return out.artifacts['C.sol'].contracts.C.deployedBytecode.hex
	}
	writeFileSync(path, 'contract Base { function f() public pure returns(uint){return 1;} }')
	const first = compile()
	writeFileSync(path, 'contract Base { function f() public pure returns(uint){return 2;} }')
	assert.notEqual(compile(), first)
})

test('Vyper diagnostics preserve the source location and backend category', () => {
	const compiler = new Compiler({
		language: 'vyper',
		cacheEnabled: false,
		vyperSettings: { optimize: 'gas', searchPaths: ['.'] },
	})
	const out = compiler.compileSource('bad')
	assert.equal(out.hasCompilerErrors(), true)
	const [error] = out.diagnostics
	assert.equal(error.component, 'vyper')
	assert.equal(error.errorType, 'Vyper')
	assert.equal(error.vyperSourceLocation.file, '__VIRTUAL__.vy')
	assert.equal(out.artifactsJson.errors[0].sourceLocation.file, '__VIRTUAL__.vy')
})

test('cached builds restore the requested artifacts without rewriting identical files', (t) => {
	const root = workspace(t)
	writeFileSync(join(root, 'A.sol'), 'contract A {} contract B {}')
	const compiler = Compiler.fromRoot(root)
	const dir = join(compiler.getPaths().artifacts, 'tevm-zig')
	const entries = () => readdirSync(dir).map((name) => join(dir, name))
	compiler.compileContract('A')
	const [first] = entries()
	assert.equal(entries().length, 1)
	const data = readFileSync(first, 'utf8')
	const { statSync } = require('node:fs')
	const ino = statSync(first).ino
	assert.deepEqual(compiler.compileProject().artifactsJson.contracts, {})
	assert.equal(entries().length, 2)
	assert.equal(statSync(first).ino, ino)
	writeFileSync(first, 'corrupt')
	Compiler.fromRoot(root).compileContract('A')
	assert.equal(readFileSync(first, 'utf8'), data)
	rmSync(dir, { recursive: true })
	compiler.compileProject({ noArtifacts: true })
	assert.throws(entries, { code: 'ENOENT' })
	compiler.compileProject()
	assert.equal(entries().length, 2)
})

test('an in-memory virtual source can subsequently be published and restored', (t) => {
	const root = workspace(t)
	const compiler = Compiler.fromRoot(root)
	const src = 'contract A {}'
	const file = compiler.compileSource(src, { noArtifacts: true }).artifact.sourcePath
	assert.deepEqual(readdirSync(root), [])
	compiler.compileSource(src)
	assert.equal(readFileSync(file, 'utf8'), src)
	rmSync(file)
	compiler.compileSource(src)
	assert.equal(readFileSync(file, 'utf8'), src)
})

test('inline builds keep imported units separate from the virtual entry', (t) => {
	const root = workspace(t)
	mkdirSync(join(root, 'dep'))
	writeFileSync(join(root, 'dep/B.sol'), 'contract B {}')
	const c = Compiler.fromRoot(root, { includePaths: ['dep'] })
	const output = c.compileSource('import "B.sol"; contract A is B {}')
	assert.equal(output.hasCompilerErrors(), false)
	const files = output.artifacts
	assert.equal(Object.keys(files).length, 2)
	const key = Object.keys(files).find((k) => k.endsWith('.sol') && k.includes('virtual-'))
	assert.equal(files[key].contracts.A.name, 'A')
	assert.equal(files['B.sol'].contracts.B.name, 'B')
	assert.ok(output.artifactsJson.contracts[key].A)
	assert.ok(output.artifactsJson.sources['B.sol'])
})

test('source and project builds inherit nested settings and replace output selection', (t) => {
	const root = workspace(t)
	mkdirSync(join(root, 'src'))
	writeFileSync(join(root, 'foundry.toml'), '[profile.default]\nevm_version="paris"\noptimizer=true\n')
	const c = Compiler.fromFoundryRoot(root, { buildInfoEnabled: true })
	const text = 'contract A { function f() external pure returns(uint){return 0;} }'
	writeFileSync(join(root, 'src/A.sol'), text)
	const opts = { solcSettings: { optimizer: { runs: 1 } } }
	c.compileSource(text, opts)
	c.compileProject(opts)
	const folder = c.getPaths().buildInfos
	assert.equal(readdirSync(folder).length, 2)
	for (const f of readdirSync(folder)) {
		const { input } = JSON.parse(readFileSync(join(folder, f), 'utf8'))
		assert.equal(input.settings.evmVersion, 'paris')
		assert.deepEqual(input.settings.optimizer, { enabled: true, runs: 1 })
	}
	const synthetic = Compiler.fromRoot(root, {
		cacheEnabled: false,
		solcSettings: { optimizer: { enabled: true }, outputSelection: { '*': { '*': ['abi'] } } },
	})
	const result = synthetic.compileSource(text, {
		solcSettings: { optimizer: { runs: 1 }, outputSelection: { '*': { '*': ['evm.bytecode.object'] } } },
	})
	assert.ok(result.artifact.contracts.A.creationBytecode.hex)
	assert.equal(result.artifact.contracts.A.abi, null)
})

test('root-relative and relative imports refer to a single declaration in project builds', (t) => {
	const root = workspace(t)
	mkdirSync(join(root, 'src'))
	writeFileSync(join(root, 'foundry.toml'), '[profile.default]\n')
	writeFileSync(join(root, 'src/A.sol'), 'import "src/B.sol"; contract A is B {}')
	writeFileSync(join(root, 'src/B.sol'), 'contract B {}')
	const c = Compiler.fromFoundryRoot(root)
	assert.equal(Object.keys(c.compileProject().artifacts).length, 2)
	assert.equal(c.compileContract('B').artifact.contracts.B.name, 'B')
})

test('Hardhat project defaults ignore our own per-call build records', (t) => {
	const root = workspace(t)
	mkdirSync(join(root, 'contracts'))
	writeFileSync(join(root, 'contracts/A.sol'), 'contract A {}')
	mkdirSync(join(root, 'artifacts/build-info'), { recursive: true })
	writeFileSync(
		join(root, 'artifacts/build-info/project.json'),
		JSON.stringify({ solcVersion: '0.8.29', input: { settings: {} } }),
	)
	Compiler.fromHardhatRoot(root).compileProject({ solcVersion: '0.8.30', buildInfoEnabled: true })
	assert.equal(Compiler.fromHardhatRoot(root).compileProject().artifact.solcVersion, '0.8.29')
})

test('AST validation retains compiler diagnostics and resolves fixed array overloads with sparse output', () => {
	const ast = new Ast({ solcSettings: { outputSelection: { '*': { '*': ['abi'] } } } })
	ast.fromSource('contract A {function run(uint[2] calldata) external {} function run(uint[3] calldata) external {}}')
	ast.validate()
	ast.injectShadowAtEdges('run(uint256[2])', { before: 'require(true);' }).validate()
	const functions = ast.sourceUnit().nodes.find((x) => x.name === 'A').nodes
	assert.deepEqual(
		functions.map((x) => x.body.statements.length),
		[1, 0],
	)
	assert.throws(() => ast.fromSource('contract A {uint x = ;}'), /ParserError/)
	assert.throws(() => ast.injectShadow('function broken( {'), /ParserError/)
})

test('public contract snapshots normalize bytecode and reject invalid input', () => {
	const { Contract } = require('..')
	const c = new Contract({ name: 'A', creationBytecode: '6000', deployedBytecode: { bytes: [1, 2] } })
	assert.equal(c.creationBytecode.hex, '0x6000')
	assert.deepEqual(c.creationBytecode.bytes.subarray(0, 1), Uint8Array.of(96))
	assert.equal(c.deployedBytecode.hex, '0x0102')
	const copy = new Contract(c.toJson())
	assert.equal(copy.creationBytecode.hex, c.creationBytecode.hex)
	for (const value of ['xyz', { bytes: [256] }, { bytes: [-1] }, { bytes: [1.5] }, { hex: '0x123' }])
		assert.throws(() => new Contract({ name: 'A', creationBytecode: value }))
})

test('file inputs and compiler roots retain a stable canonical identity', (t) => {
	const root = workspace(t)
	const original = process.cwd()
	try {
		process.chdir(root)
		mkdirSync('sub')
		writeFileSync('sub/A.sol', 'import "./B.sol"; contract A is B {}')
		writeFileSync('sub/B.sol', 'contract B {}')
		const c = Compiler.fromRoot('sub')
		const files = c.compileFiles([join(root, 'sub/A.sol'), 'sub/B.sol', 'sub/../sub/B.sol'])
		assert.equal(files.hasCompilerErrors(), false)
		assert.equal(Object.keys(files.artifacts).length, 2)
		process.chdir(original)
		assert.equal(Object.keys(c.compileProject({ cacheEnabled: false }).artifacts).length, 2)
		assert.throws(() => c.compileProject({ language: 'vyper' }), /Solidity/i)
	} finally {
		process.chdir(original)
	}
})

test('exit hooks declaring local variables use a fresh scope at each exit', () => {
	const ast = new Ast().fromSource('contract A { function f() external pure returns(uint) { return 1; } }')
	ast.injectShadowAtEdges('f()', { after: 'uint saved = 1; require(saved > 0);' }).validate()
	assert.equal(ast.compile().hasCompilerErrors(), false)
})

test('blank edge hooks leave the function unchanged and missing hooks fail', () => {
	const ast = () => new Ast().fromSource('contract A { function f() external pure returns(uint) { return 1; } }')
	const plain = ast().sourceUnit()
	for (const hooks of [{ after: '' }, { before: ' \n' }, { before: '// none' }, { before: [], after: ['/* none */'] }])
		assert.deepEqual(ast().injectShadowAtEdges('f()', hooks).sourceUnit(), plain)
	for (const hooks of [{}, { before: [] }, { before: [''], after: [' ', null] }])
		assert.throws(() => ast().injectShadowAtEdges('f()', hooks), /requires a `before` and\/or `after` snippet/)
	// A blank entry beside a real hook has no effect.
	const hook = 'require(true);'
	assert.deepEqual(
		ast()
			.injectShadowAtEdges('f()', { before: ['', hook, null] })
			.sourceUnit(),
		ast().injectShadowAtEdges('f()', { before: hook }).sourceUnit(),
	)
})

test('solc 0.8.20 accepts large inputs and never reads missing imports from cwd', {
	skip: !Compiler.isSolcVersionInstalled('0.8.20'),
}, (t) => {
	const root = workspace(t)
	const compiler = Compiler.fromRoot(root, { solcVersion: '0.8.20', cacheEnabled: false })
	const output = compiler.compileSource('/*' + 'ab'.repeat(50000) + '*/ contract A{}', { solcVersion: undefined })
	assert.equal(output.artifact.solcVersion, '0.8.20')
	assert.ok(output.artifact.contracts.A.creationBytecode.hex)
	const file = join(root, 'Dep.sol')
	writeFileSync(file, 'contract Dep{}')
	const imported = compiler.compileSource('import "' + file + '"; contract A is Dep{}')
	assert.equal(imported.hasCompilerErrors(), true)
})

test('source maps infer Yul and reject mixed languages without an explicit override', () => {
	const compiler = new Compiler({ cacheEnabled: false })
	assert.equal(
		compiler.compileSources({ 'Echo.YUL': 'object "Echo" {code {stop()}}' }).artifact.contracts.Echo.name,
		'Echo',
	)
	assert.throws(() => compiler.compileSources({ 'A.sol': 'contract A{}', 'B.vy': '' }), /share the same language/)
})

test('compileContract discovers only the target and its transitive imports across Foundry roots', (t) => {
	const root = workspace(t)
	for (const dir of ['src', 'test', 'script']) mkdirSync(join(root, dir))
	writeFileSync(join(root, 'foundry.toml'), '[profile.default]\noptimizer_runs=500\nsolc="./bin/solc"\n')
	writeFileSync(join(root, 'src/Base.sol'), 'contract Base { uint public x; }')
	writeFileSync(join(root, 'src/Uses.sol'), 'import "./Base.sol"; contract Uses is Base {}')
	writeFileSync(join(root, 'test/Probe.t.sol'), 'import "src/Uses.sol"; contract Probe is Uses {}')
	writeFileSync(join(root, 'script/Launch.sol'), 'contract Launch {}')
	writeFileSync(join(root, 'src/Bad.sol'), 'contract Bad { uint x = "s"; }')
	const c = Compiler.fromFoundryRoot(root, { buildInfoEnabled: true })
	assert.equal(c.compileProject().hasCompilerErrors(), true)
	const ok = c.compileContract('Probe')
	assert.equal(ok.hasCompilerErrors(), false)
	assert.equal(ok.artifact.contracts.Probe.abi[0].name, 'x')
	const folder = c.getPaths().buildInfos
	const data = JSON.parse(readFileSync(join(folder, readdirSync(folder)[0]), 'utf8'))
	assert.deepEqual(Object.keys(data.input.sources).sort(), ['src/Base.sol', 'src/Uses.sol', 'test/Probe.t.sol'])
	assert.deepEqual(data.input.settings.optimizer, { enabled: true, runs: 500 })
	writeFileSync(join(root, 'src/Broken.sol'), 'contract Broken {')
	assert.equal(c.compileContract('Launch').artifact.contracts.Launch.name, 'Launch')
	assert.equal(c.compileContract('Bad').hasCompilerErrors(), true)
})

test('Foundry remappings combine TOML, text files and discovered library sources', (t) => {
	const root = workspace(t)
	for (const dir of ['src', 'lib/auto/src', 'deps/one', 'deps/two']) mkdirSync(join(root, dir), { recursive: true })
	writeFileSync(join(root, 'foundry.toml'), '[profile.default]\nremappings=["one/=deps/one/"]\n')
	writeFileSync(join(root, 'remappings.txt'), 'two/=deps/two/\n')
	writeFileSync(join(root, 'deps/one/A.sol'), 'contract A {}')
	writeFileSync(join(root, 'deps/two/B.sol'), 'contract B {}')
	writeFileSync(join(root, 'lib/auto/src/C.sol'), 'contract C {}')
	writeFileSync(
		join(root, 'src/D.sol'),
		'import "one/A.sol"; import "two/B.sol"; import "auto/C.sol"; contract D is A,B,C {}',
	)
	const c = Compiler.fromFoundryRoot(root)
	const out = c.compileContract('D')
	assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.diagnostics))
	assert.ok(out.artifact.contracts.D)
})

test('Hardhat settings survive per-call overrides, including metadata and optimizer details', (t) => {
	const root = workspace(t)
	const dir = join(root, 'artifacts/build-info')
	mkdirSync(dir, { recursive: true })
	mkdirSync(join(root, 'contracts'))
	writeFileSync(join(root, 'contracts/A.sol'), 'contract A {function f() external pure returns(uint){return 1;}}')
	const settings = {
		metadata: { bytecodeHash: 'none' },
		optimizer: { enabled: true, runs: 500, details: { cse: false } },
		viaIR: true,
	}
	writeFileSync(join(dir, 'original.json'), JSON.stringify({ solcVersion: '0.8.29', input: { settings } }))
	const c = Compiler.fromHardhatRoot(root, { solcVersion: '0.8.30' })
	const output = c.compileProject({ solcSettings: { optimizer: { runs: 12 } }, buildInfoEnabled: true })
	assert.equal(output.artifact.solcVersion, '0.8.29')
	const record = readdirSync(dir).find((s) => s.startsWith('tevm-'))
	const input = JSON.parse(readFileSync(join(dir, record), 'utf8')).input
	assert.deepEqual(input.settings.metadata, settings.metadata)
	assert.deepEqual(input.settings.optimizer, { ...settings.optimizer, runs: 12 })
	assert.equal(input.settings.viaIR, true)
	assert.equal(c.compileContract('A', { solcVersion: '0.8.30' }).artifact.solcVersion, '0.8.30')
	assert.equal(c.compileSource('contract B{}', { cacheEnabled: false }).artifact.solcVersion, '0.8.29')
})

test('contract discovery reads raw remappings and excludes unrelated type errors', (t) => {
	const root = workspace(t)
	mkdirSync(join(root, 'src'))
	writeFileSync(join(root, 'foundry.toml'), '[profile.default]\nremappings=["src/Bad.sol=src/Base.sol"]\n')
	writeFileSync(join(root, 'src/Bad.sol'), 'contract Bad { uint x = "s"; }')
	const c = Compiler.fromFoundryRoot(root)
	assert.throws(() => c.compileContract('Missing'), /No contract found/)
	writeFileSync(join(root, 'src/Base.sol'), 'contract Base{}')
	writeFileSync(join(root, 'src/A.sol'), 'import "src/Bad.sol"; contract A is Base{}')
	const out = c.compileContract('A', { solcSettings: { metadata: { bytecodeHash: 'none' } }, buildInfoEnabled: true })
	assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.diagnostics))
	const dir = c.getPaths().buildInfos
	const data = JSON.parse(readFileSync(join(dir, readdirSync(dir)[0]), 'utf8'))
	assert.deepEqual(Object.keys(data.input.sources).sort(), ['src/A.sol', 'src/Base.sol'])
})

test('AST edits retain the target, check input language, and clear parse-only settings on validation', () => {
	const a = new Ast({ instrumentedContract: 'A', solcSettings: { stopAfter: 'parsing' } })
	a.fromSource('contract A{} contract B{}').injectShadow('uint x;', { instrumentedContract: undefined }).validate()
	const unit = a.sourceUnit()
	assert.deepEqual(
		unit.nodes.filter((v) => v.nodeType === 'ContractDefinition').map((v) => v.nodes.length),
		[1, 0],
	)
	assert.throws(() => a.fromSource('contract C{}', { solcLanguage: 'yul' }), /only support solcLanguage/)
	assert.throws(() => a.fromSource(unit, { instrumentedContract: 'Missing' }), /Missing/)
	assert.deepEqual(a.sourceUnit(), unit)
	assert.ok(a.compile().artifact.contracts.A.deployedBytecode)
})

test('canonical file content and extension determine the compiler and settings', (t) => {
	const root = workspace(t)
	const compiler = Compiler.fromRoot(root, { cacheEnabled: false, solcSettings: { optimizer: { enabled: true } } })
	const path = join(root, 'Source.sol')
	writeFileSync(path, JSON.stringify(new Ast().fromSource('contract A {}').sourceUnit()))
	assert.equal(compiler.compileFiles([path]).artifact.contracts.A.name, 'A')
	if (process.platform !== 'win32') {
		const vy = join(root, 'Value.vy')
		const link = join(root, 'alias')
		writeFileSync(vy, '@external\ndef value() -> uint256:\n    return 42\n')
		require('node:fs').symlinkSync(vy, link)
		const out = compiler.compileFiles([link])
		assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.diagnostics))
		assert.equal(out.artifact.sourcePath, vy)
	}
})

test('unpublished synthetic roots stay virtual and include paths resolve to the loaded file', (t) => {
	const root = workspace(t)
	const empty = join(root, 'future')
	const c = Compiler.fromRoot(empty)
	assert.ok(c.compileSource('contract A{}', { noArtifacts: true }).artifact.contracts.A)
	assert.equal(require('node:fs').existsSync(empty), false)
	assert.ok(c.compileSource('contract A{}').artifact.contracts.A)
	assert.equal(require('node:fs').existsSync(empty), true)
	mkdirSync(join(root, 'src'))
	mkdirSync(join(root, 'deps'))
	writeFileSync(join(root, 'src/Main.sol'), 'import "Base.sol"; contract Main is Base{}')
	const dep = join(root, 'deps/Base.sol')
	writeFileSync(dep, 'contract Base{}')
	const project = Compiler.fromFoundryRoot(root, { includePaths: ['deps'], allowPaths: ['shared'] })
	assert.ok(project.getPaths().allowedPaths.includes(join(process.cwd(), 'shared')))
	const key = dep.replaceAll('\\', '/')
	const base = project.compileProject().artifacts[key]
	assert.equal(base.sourcePath, key)
	assert.equal(base.contracts.Base.toJson().sourcePath, key)
})

test('SVM lookup uses the data directory only when the legacy directory is absent', {
	skip: process.platform !== 'linux',
}, (t) => {
	const home = workspace(t)
	const data = join(home, 'data')
	const cache = join(data, 'svm/0.8.30')
	mkdirSync(cache, { recursive: true })
	const file = join(cache, 'solc-0.8.30')
	writeFileSync(file, 'test fixture', { mode: 0o755 })
	const check = () =>
		require('node:child_process')
			.execFileSync(
				process.execPath,
				['-e', "process.stdout.write(String(require('./build/index.js').Compiler.isSolcVersionInstalled('0.8.30')))"],
				{ cwd: join(__dirname, '..'), encoding: 'utf8', env: { ...process.env, HOME: home, XDG_DATA_HOME: data } },
			)
			.trim()
	assert.equal(check(), 'true')
	mkdirSync(join(home, '.svm'))
	assert.equal(check(), 'false')
})

test('generated solc inputs account for the selected version and language', (t) => {
	const c = Compiler.fromRoot(workspace(t), { remappings: ['foo/=lib/'], cacheEnabled: false })
	for (const solcSettings of [{}, { metadata: { bytecodeHash: 'none' } }]) {
		const yul = c.compileSource('object "Test" { code { stop() } }', { language: 'yul', solcSettings })
		assert.equal(yul.hasCompilerErrors(), false, JSON.stringify(yul.diagnostics))
		if (Compiler.isSolcVersionInstalled('0.8.20')) {
			const old = c.compileSource('contract A {}', {
				solcVersion: '0.8.20',
				solcSettings: { ...solcSettings, evmVersion: 'cancun' },
			})
			assert.ok(old.artifact.contracts.A.deployedBytecode)
		}
	}
})

test('contract decoding preserves error context and the original exception', () => {
	const { Contract } = require('..')
	assert.throws(
		() => Contract.fromSolcContractOutput('A', '{bad'),
		(error) => {
			assert.match(error.message, /Failed to parse contract JSON/)
			return error.cause instanceof SyntaxError
		},
	)
	const c = new Contract({ name: 'A' })
	for (const hex of ['0x123', '0xzz']) {
		assert.throws(
			() => c.withCreationBytecode(hex),
			(error) => {
				assert.match(error.message, /Invalid hex-encoded bytecode/)
				return error.cause instanceof Error
			},
		)
	}
})

test('parse-only builds request ASTs and diagnostic filters stay isolated across memo hits', (t) => {
	const c = Compiler.fromRoot(workspace(t))
	const sources = { 'A.sol': 'contract A {}' }
	const parsed = c.compileSources(sources, { solcSettings: { stopAfter: 'parsing' } })
	assert.equal(parsed.hasCompilerErrors(), false, JSON.stringify(parsed.diagnostics))
	assert.equal(parsed.artifact.ast.sourceUnit().nodeType, 'SourceUnit')
	assert.deepEqual(parsed.artifact.contracts, {})
	const licenseWarning = (output) => output.diagnostics.some((d) => d.errorCode === 1878)
	assert.ok(licenseWarning(c.compileSources(sources)))
	assert.equal(licenseWarning(c.compileSources(sources, { ignoredErrorCodes: [1878] })), false)
	assert.deepEqual(c.compileSources(sources, { compilerSeverity: 'error' }).diagnostics, [])
	assert.ok(licenseWarning(c.compileSources(sources, { compilerSeverity: 'warning' })))
	assert.ok(licenseWarning(c.compileSources(sources)))
	assert.throws(() => c.compileSources(sources, { compilerSeverity: 'bad' }), /Unsupported compiler severity/)
	assert.ok(c.compileSource('contract Broken {', { ignoredErrorCodes: [9182] }).hasCompilerErrors())
})

test('parameter selectors ignore declaration labels and preserve parameter types', () => {
	const ast = new Ast().fromSource(
		'contract A { function f(address payable x) external {} function f(uint x) external {} ' +
			'function g(function(uint arg) external returns(uint) cb) external {} ' +
			'function h(mapping(address owner => uint balance) storage amounts) internal {} }',
	)
	for (const selector of [
		'f(address)',
		'g(function(uint256) external returns(uint256))',
		'h(mapping(address => uint256) storage)',
	])
		ast.injectShadowAtEdges(selector, { before: 'require(true);' })
	const fns = ast
		.validate()
		.sourceUnit()
		.nodes.find((x) => x.name === 'A').nodes
	assert.deepEqual(
		fns.map((f) => f.body.statements.length),
		[1, 0, 1, 1],
	)
})

test('special Solidity declarations accept parenthesized selectors', () => {
	const a = new Ast().fromSource(
		'contract A { constructor(uint x) {} receive() external payable {} fallback() external {} }',
	)
	for (const selector of ['constructor(uint256)', 'receive()', 'fallback()'])
		a.injectShadowAtEdges(selector, { before: 'require(true);' })
	const fns = a
		.validate()
		.sourceUnit()
		.nodes.find((x) => x.name === 'A').nodes
	assert.deepEqual(
		fns.map((f) => f.body.statements.length),
		[1, 1, 1],
	)
	const fragment = new Ast().fromSource('contract __AstFragment { uint x; }').sourceUnit()
	assert.throws(() => a.injectShadow(fragment, { instrumentedContract: 'Absent' }), /Absent/)
})

test('compileFiles reads external Foundry dependencies without caching them', (t) => {
	const root = workspace(t)
	mkdirSync(join(root, 'lib/demo/src'), { recursive: true })
	const file = join(root, 'C.sol')
	const base = join(root, 'lib/demo/src/Base.sol')
	writeFileSync(file, 'import "demo/Base.sol"; contract C is Base{}')
	writeFileSync(base, 'contract Base{}')
	const compiler = Compiler.fromFoundryRoot(root)
	assert.ok(compiler.compileFiles([file]).artifacts[file].contracts.C)
	writeFileSync(base, 'contract Other{}')
	assert.equal(compiler.compileFiles([file]).hasCompilerErrors(), true)
})

test('fromSource retains overrides for the loaded unit and resets them on a successful reload', () => {
	const a = new Ast({ solcVersion: '0.8.30' })
	const options = { solcVersion: '0.8.29', instrumentedContract: 'A', solcSettings: { optimizer: { runs: 900 } } }
	a.fromSource('pragma solidity 0.8.29; contract A {uint private x;} contract B {uint private y;}', options)
	options.instrumentedContract = 'B'
	assert.throws(() => a.fromSource('contract Broken {'), /ParserError/)
	a.exposeInternalVariables().injectShadow('function read() external view returns(uint) { return x; }')
	const output = a.compile()
	assert.equal(output.hasCompilerErrors(), false, JSON.stringify(output.diagnostics))
	assert.equal(output.artifact.solcVersion, '0.8.29')
	assert.ok(output.artifact.contracts.A.abi.some((v) => v.name === 'x'))
	assert.equal(output.artifact.contracts.B.abi.length, 0)
	assert.equal(a.fromSource('pragma solidity 0.8.30; contract C{}').compile().artifact.solcVersion, '0.8.30')
})

test('file overrides, mixed import spellings and symlinked ignore paths retain project identity', (t) => {
	const root = workspace(t)
	const src = join(root, 'src')
	mkdirSync(src)
	const file = join(src, 'A.sol')
	const base = join(src, 'Base.sol')
	writeFileSync(file, 'import "./Base.sol"; import "src/Base.sol"; contract A is Base {}')
	writeFileSync(base, 'contract Base{}')
	const c = Compiler.fromFoundryRoot(root)
	for (const files of [[file], [file, base]]) {
		const out = c.compileFiles(files)
		assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.diagnostics))
		assert.equal(Object.keys(out.artifacts).length, 2)
	}
	const yul = join(root, 'Code')
	writeFileSync(yul, 'object "Y" { code { stop() } }')
	assert.ok(c.compileFiles([yul], { language: 'yul' }).artifact.contracts.Y)
	if (process.platform !== 'win32') {
		const alias = join(root, 'alias')
		require('node:fs').symlinkSync(src, alias)
		writeFileSync(join(src, 'Broken.sol'), 'contract Broken {')
		const compiler = Compiler.fromFoundryRoot(root, { ignoredPaths: [join(alias, 'Broken.sol')] })
		assert.equal(compiler.compileProject().hasCompilerErrors(), false)
	}
})

test('parenthesized selectors distinguish named functions from Solidity special declarations', () => {
	const a = new Ast().fromSource(
		'contract A { constructor() {} receive() external payable {} fallback() external {} ' +
			'function Fallback() external {} function Constructor() public {} function Receive() external {} }',
	)
	for (const selector of ['Constructor()', 'Receive()', 'Fallback()'])
		a.injectShadowAtEdges(selector, { before: 'require(false);' })
	const fns = a
		.validate()
		.sourceUnit()
		.nodes.find((x) => x.name === 'A').nodes
	assert.deepEqual(
		fns.map((f) => f.body.statements.length),
		[0, 0, 0, 1, 1, 1],
	)
})

test('compiler diagnostics use the same file identity as project artifacts', (t) => {
	const root = workspace(t)
	const file = join(root, 'A.sol')
	writeFileSync(file, 'contract A {}')
	const c = Compiler.fromFoundryRoot(root)
	const ok = c.compileFiles([file])
	assert.equal(ok.diagnostics.find((d) => d.errorCode === 1878).sourceLocation.file, file)
	assert.ok(ok.artifacts[file])
	writeFileSync(file, 'contract A { uint x; uint x; }')
	const bad = c.compileFiles([file])
	const diag = bad.errors.find((d) => d.severity === 'error')
	assert.equal(diag.sourceLocation.file, file)
	assert.equal(diag.secondarySourceLocations[0].file, file)
})

test('canonical library and output selection paths address the same project source', (t) => {
	const root = workspace(t)
	mkdirSync(join(root, 'src'))
	const file = join(root, 'src/A.sol')
	writeFileSync(
		file,
		'library L {function f() external pure returns(uint){return 1;}} contract A {function g() external pure returns(uint){return L.f();}}',
	)
	const address = '12'.repeat(20)
	const solcSettings = {
		libraries: { [file]: { L: '0x' + address } },
		outputSelection: { [file]: { A: ['abi', 'evm.bytecode.object', 'evm.bytecode.linkReferences'] } },
	}
	const c = Compiler.fromFoundryRoot(root, { solcSettings })
	for (const out of [c.compileFiles([file]), c.compileProject(), c.compileContract('A')]) {
		const a = out.artifacts[file].contracts.A
		assert.equal(a.abi[0].name, 'g')
		assert.ok(a.creationBytecode.hex.includes(address))
	}
	assert.deepEqual(Object.keys(solcSettings.libraries), [file])
})

test('language options retain case-insensitive JS behavior across entry points', (t) => {
	const root = workspace(t)
	const compiler = Compiler.fromRoot(root, { cacheEnabled: false, language: 'Solidity' })
	assert.ok(compiler.compileSource('contract A {}').artifact.contracts.A)
	const yul = 'object "Y" { code { stop() } }'
	assert.ok(compiler.compileSources({ 'Y.src': yul }, { language: 'YUL' }).artifact.contracts.Y)
	const path = join(root, 'A.json')
	writeFileSync(path, JSON.stringify(new Ast().fromSource('contract A {}').sourceUnit()))
	const out = compiler.compileFiles([path], { language: 'Vyper', vyperSettings: { optimize: 'Gas' } })
	assert.ok(out.artifact.contracts.A.creationBytecode)
	assert.throws(() => new Compiler({ language: 'Bad' }), /JsCompilerLanguage/)
})

test('standard JSON import validates the shape of decoded contracts', () => {
	const { Contract } = require('..')
	for (const raw of ['42', 'null', '{"abi":42}', [], { abi: [null] }, { evm: { bytecode: 1 } }])
		assert.throws(() => Contract.fromSolcContractOutput('A', raw), /Failed to parse contract JSON/)
	assert.deepEqual(Contract.fromSolcContractOutput('A', '{"abi":[]}').abi, [])
})

test('AST parsing and validation report every independent error', () => {
	const functions = 'function a() public { unknownA(); } function b() public { unknownB(); }'
	const both = (err) => (err.message.match(/DeclarationError/g) ?? []).length === 2
	assert.throws(() => new Ast().fromSource('contract A {' + functions + '}'), both)
	const ast = new Ast().fromSource('contract A{}').injectShadow(functions)
	// SolidityAST import can report a general analysis error followed by
	// a separate exception, rather than the two source declaration errors.
	const messages = ast
		.compile()
		.errors.filter((d) => d.severity === 'error')
		.map((d) => d.formattedMessage ?? d.message)
	assert.ok(messages.length >= 2)
	assert.throws(
		() => ast.validate(),
		(err) => err.message.endsWith(messages.join('\n')),
	)
})

for (const solcVersion of ['0.5.17', '0.6.8', '0.8.7']) {
	test('honors solc ' + solcVersion + ' path flags without leaking cwd imports', {
		skip: !Compiler.isSolcVersionInstalled(solcVersion),
	}, (t) => {
		const root = workspace(t)
		const compiler = Compiler.fromRoot(root, { solcVersion, cacheEnabled: false })
		const source = 'pragma solidity ' + solcVersion + '; contract A{}'
		assert.ok(compiler.compileSource(source).artifact.contracts.A.creationBytecode.hex)
		assert.ok(compiler.compileSource(source, { includePaths: [root] }).artifact.contracts.A.creationBytecode.hex)
		const file = join(root, 'Dep.sol')
		writeFileSync(file, 'contract Dep{}')
		assert.equal(compiler.compileSource('import "' + file + '"; contract A is Dep{}').hasCompilerErrors(), true)
	})
}

test('ignored files under symlinked source roots stay out of project builds', {
	skip: process.platform === 'win32',
}, (t) => {
	const root = workspace(t)
	mkdirSync(join(root, 'real'))
	require('node:fs').symlinkSync('real', join(root, 'src'))
	writeFileSync(join(root, 'real/A.sol'), 'contract A{}')
	writeFileSync(join(root, 'real/Broken.sol'), 'contract Broken {')
	const c = Compiler.fromFoundryRoot(root, { ignoredPaths: ['src/Broken.sol'] })
	assert.equal(c.compileProject().artifact.contracts.A.name, 'A')
})

test('compileSources infers map keys independently of the constructor language', () => {
	const c = new Compiler({ cacheEnabled: false, language: 'yul' })
	assert.ok(c.compileSources({ 'A.sol': 'contract A {}' }).artifact.contracts.A)
	assert.ok(c.compileSource('object "Y" { code { stop() } }').artifact.contracts.Y)
})

test('contract discovery keeps parser failures when it cannot find the requested declaration', (t) => {
	const root = workspace(t)
	mkdirSync(join(root, 'src'))
	writeFileSync(join(root, 'src/Broken.sol'), 'contract Broken {uint x = ;}')
	writeFileSync(join(root, 'src/Good.sol'), 'contract Good {}')
	const c = Compiler.fromFoundryRoot(root)
	assert.ok(c.compileContract('Good').artifact.contracts.Good)
	const output = c.compileContract('Broken')
	assert.ok(
		output.errors.some(
			(error) => error.errorType === 'ParserError' && error.sourceLocation.file.endsWith('Broken.sol'),
		),
	)
})

test('older solc resolves transitive bare imports and observes changed files', {
	skip: !Compiler.isSolcVersionInstalled('0.8.4'),
}, (t) => {
	const root = workspace(t)
	mkdirSync(join(root, 'contracts'))
	mkdirSync(join(root, 'node_modules/dep'), { recursive: true })
	const dep = join(root, 'node_modules/dep/C.sol')
	const file = join(root, 'contracts/A.sol')
	writeFileSync(file, 'import "dep/B.sol"; contract A is B {}')
	writeFileSync(join(root, 'node_modules/dep/B.sol'), 'import "./C.sol"; contract B is C {}')
	writeFileSync(dep, 'contract C {}')
	const c = Compiler.fromHardhatRoot(root, { solcVersion: '0.8.4' })
	for (const out of [c.compileProject(), c.compileFiles([file]), c.compileContract('A')]) {
		assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.diagnostics))
		assert.ok(out.artifacts[file].contracts.A.creationBytecode.hex)
	}
	writeFileSync(dep, 'contract Changed {}')
	assert.equal(c.compileProject().hasCompilerErrors(), true)
})

test('empty input and unsafe instrumentation explain what failed', () => {
	assert.throws(() => new Compiler().compileFiles([]), /compileFiles requires at least one path/)
	const ast = new Ast().fromSource('contract A {function f() external {assembly { stop() }}}')
	assert.throws(() => ast.injectShadowAtEdges('f', { after: 'require(true);' }), /inline assembly/)
})

test('nonzero subprocess errors include compiler stderr', { skip: process.platform === 'win32' }, (t) => {
	const root = workspace(t)
	const path = join(root, 'fixture')
	writeFileSync(path, '#!/bin/sh\necho "compiler test detail" >&2\nexit 1\n', { mode: 0o755 })
	const compiler = Compiler.fromRoot(root, { language: 'vyper', vyperSettings: { path } })
	assert.throws(() => compiler.compileSource(''), /compiler test detail/)
})

test('failed and successful Linux launches release their pipe descriptors', {
	skip: process.platform !== 'linux',
}, (t) => {
	const root = workspace(t)
	const ok = Compiler.fromRoot(root, { cacheEnabled: false })
	const bad = Compiler.fromRoot(root, { language: 'vyper', vyperSettings: { path: join(root, 'missing') } })
	const run = () => {
		assert.throws(() => bad.compileSource('x: uint256'), { code: 'FileNotFound' })
		assert.equal(ok.compileSource('contract A{}').hasCompilerErrors(), false)
	}
	run()
	const count = () => readdirSync('/proc/self/fd').length
	const before = count()
	for (let i = 0; i < 20; i++) run()
	assert.ok(count() <= before, 'each launch must release its pipes')
})

test('leading braces in Yul and Solidity do not imply a serialized source unit', (t) => {
	const root = workspace(t)
	const c = Compiler.fromRoot(root, { cacheEnabled: false })
	const path = join(root, 'Block.yul')
	writeFileSync(path, '{ let x := 1 sstore(0, x) }')
	for (const opts of [undefined, { language: 'yul' }]) {
		const out = c.compileFiles([path], opts)
		assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.diagnostics))
	}
	const bad = join(root, 'Broken.sol')
	writeFileSync(bad, '{ broken }')
	assert.ok(c.compileFiles([bad]).errors.some((e) => e.errorType === 'ParserError'))
})

test('compiler and AST normalize recognized nested enum spellings without changing caller settings', () => {
	const compiler = new Compiler({ cacheEnabled: false })
	const source = 'contract A { function f() public pure { require(false, "reason"); } }'
	for (const solcSettings of [
		{ evmVersion: 'Paris' },
		{ evmVersion: 'Homestead' },
		{ evmVersion: 'TangerineWhistle' },
		{ evmVersion: 'spuriousdragon' },
		{
			evmVersion: 'LoNdon',
			debug: { revertStrings: 'Strip' },
			metadata: { bytecodeHash: 'None' },
			modelChecker: { engine: 'None', targets: ['Assert'], invariants: ['Contract'] },
		},
	]) {
		const saved = structuredClone(solcSettings)
		const out = compiler.compileSource(source, { solcSettings })
		assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.errors))
		const ast = new Ast({ solcSettings }).fromSource(source)
		assert.ok(ast.validate())
		assert.deepEqual(solcSettings, saved)
	}
})

test('canonical include directories do not duplicate the base path or library roots', (t) => {
	const root = workspace(t)
	mkdirSync(join(root, 'contracts'))
	mkdirSync(join(root, 'node_modules/dep'), { recursive: true })
	const file = join(root, 'contracts/A.sol')
	writeFileSync(file, 'import "dep/B.sol"; import "C.sol"; contract A is B, C {}')
	writeFileSync(join(root, 'node_modules/dep/B.sol'), 'contract B {}')
	writeFileSync(join(root, 'C.sol'), 'contract C {}')
	for (const solcVersion of ['0.8.30', '0.8.4']) {
		if (!Compiler.isSolcVersionInstalled(solcVersion)) continue
		const c = Compiler.fromHardhatRoot(root, {
			solcVersion,
			includePaths: ['.', root, 'node_modules/'],
			libraryPaths: ['./node_modules'],
		})
		for (const out of [c.compileProject(), c.compileContract('A'), c.compileFiles([file])]) {
			assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.diagnostics))
			assert.ok(out.artifacts[file].contracts.A)
		}
	}
	mkdirSync(join(root, 'other/dep'), { recursive: true })
	writeFileSync(join(root, 'other/dep/B.sol'), 'contract B {}')
	if (Compiler.isSolcVersionInstalled('0.8.4'))
		assert.throws(
			() => Compiler.fromHardhatRoot(root, { solcVersion: '0.8.4', libraryPaths: ['other'] }).compileProject(),
			/AmbiguousImport/,
		)
	const ambiguous = Compiler.fromHardhatRoot(root, { libraryPaths: ['other'] }).compileProject()
	assert.ok(ambiguous.errors.some((e) => /ambiguous/i.test(e.message)))
})

test('an omitted compiler target follows the Rust default capped by the release', (t) => {
	for (const [solcVersion, evmVersion] of [
		['0.8.29', 'prague'],
		['0.8.20', 'shanghai'],
	]) {
		if (!Compiler.isSolcVersionInstalled(solcVersion)) continue
		const root = workspace(t)
		const c = Compiler.fromRoot(root, { cacheEnabled: false, solcVersion, buildInfoEnabled: true })
		for (const solcSettings of [{}, { metadata: { bytecodeHash: 'none' } }]) {
			const source = 'contract A {}'
			const out = c.compileSource(source, { solcSettings })
			assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.errors))
			const explicit = c.compileSource(source, { solcSettings: { ...solcSettings, evmVersion } })
			assert.equal(out.artifact.contracts.A.creationBytecode.hex, explicit.artifact.contracts.A.creationBytecode.hex)
		}
		const dir = c.getPaths().buildInfos
		assert.ok(readdirSync(dir).length >= 2)
		for (const file of readdirSync(dir))
			assert.equal(JSON.parse(readFileSync(join(dir, file), 'utf8')).input.settings.evmVersion, evmVersion)
	}
})

test('noArtifacts preserves the raw result on repeated builds', (t) => {
	const root = workspace(t)
	const file = join(root, 'A.sol')
	writeFileSync(file, 'contract A {}')
	const c = Compiler.fromRoot(root, { noArtifacts: true })
	for (const build of [
		() => c.compileProject(),
		() => c.compileContract('A'),
		() => c.compileSource('contract B {}'),
	]) {
		const first = build().artifactsJson
		assert.ok(Object.keys(first.contracts).length)
		const next = build()
		assert.deepEqual(next.artifactsJson, first)
		assert.deepEqual(next.toJson().rawArtifacts, first)
	}
})

test('selects only reachable library contracts and follows their own imports', (t) => {
	const root = workspace(t)
	mkdirSync(join(root, 'contracts'))
	mkdirSync(join(root, 'node_modules/dep'), { recursive: true })
	writeFileSync(join(root, 'contracts/Import.sol'), 'import "dep/B.sol"; contract Bad { uint v = "s"; }')
	writeFileSync(join(root, 'node_modules/dep/B.sol'), 'import "./C.sol"; contract B is C {}')
	writeFileSync(join(root, 'node_modules/dep/C.sol'), 'contract C {}')
	writeFileSync(join(root, 'node_modules/dep/NotImported.sol'), 'contract NotImported {}')
	for (const solcVersion of ['0.8.30', '0.8.4']) {
		if (!Compiler.isSolcVersionInstalled(solcVersion)) continue
		const c = Compiler.fromHardhatRoot(root, { solcVersion })
		for (const name of ['B', 'C']) {
			const out = c.compileContract(name)
			assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.errors))
			assert.equal(out.artifact.sourcePath, join(root, 'node_modules/dep/' + name + '.sol'))
			assert.ok(out.artifact.contracts[name].creationBytecode.hex)
		}
		assert.throws(() => c.compileContract('NotImported'), /No contract found/)
	}
	writeFileSync(join(root, 'contracts/Also.sol'), 'contract C {}')
	assert.throws(() => Compiler.fromHardhatRoot(root).compileContract('C'), /More than one contract/)
})

test('valid source units without contracts round-trip through AST getters', () => {
	const source = 'pragma solidity ^0.8.0; error Unauthorized(); uint256 constant FEE = 100;'
	const c = new Compiler({ cacheEnabled: false })
	const unit = c.compileSource(source).artifact.ast.sourceUnit()
	assert.ok(unit.nodes.some((node) => node.nodeType === 'ErrorDefinition'))
	const ast = new Ast().fromSource(source)
	assert.deepEqual(new Ast().fromSource(ast.sourceUnit()).sourceUnit(), ast.sourceUnit())
	assert.throws(() => new Ast({ instrumentedContract: 'Missing' }).fromSource(unit), /Contract 'Missing' not found/)
	assert.throws(() => ast.injectShadow('uint x;'), /No contract found in AST/)
})

test('absolute file settings through a symlink address the physical project', {
	skip: process.platform === 'win32',
}, (t) => {
	const dir = workspace(t)
	const root = join(dir, 'real')
	const link = join(dir, 'alias')
	mkdirSync(join(root, 'src'), { recursive: true })
	require('node:fs').symlinkSync(root, link, 'dir')
	const file = join(root, 'src/A.sol')
	const alias = join(link, 'src/A.sol')
	writeFileSync(
		file,
		'library L {function f() external pure returns(uint){return 1;}} contract A {function g() external pure returns(uint){return L.f();}}',
	)
	const address = '34'.repeat(20)
	const libraries = { [alias]: { L: '0x' + address } }
	const outputSelection = { [alias]: { A: ['evm.bytecode.object'] } }
	const c = Compiler.fromFoundryRoot(link, { solcSettings: { libraries, outputSelection } })
	for (const out of [c.compileProject(), c.compileFiles([alias]), c.compileContract('A')])
		assert.ok(out.artifacts[file].contracts.A.creationBytecode.hex.includes(address))
	assert.throws(
		() => c.compileProject({ solcSettings: { libraries: { [file]: libraries[alias] } } }),
		/DuplicateSourcePath/,
	)
})

test('inline project imports use the same search paths and observe changes', (t) => {
	for (const foundry of [true, false]) {
		const root = workspace(t)
		const lib = join(root, foundry ? 'lib/dep/src' : 'node_modules/dep')
		mkdirSync(lib, { recursive: true })
		const file = join(lib, 'Dep.sol')
		writeFileSync(file, 'contract Dep {}')
		const c = foundry ? Compiler.fromFoundryRoot(root) : Compiler.fromHardhatRoot(root)
		const source = 'import "dep/Dep.sol"; contract Inline is Dep {}'
		const build = () => c.compileSources({ 'virtual/Inline.sol': source })
		assert.ok(c.compileSource(source).artifacts['__VIRTUAL__.sol'].contracts.Inline)
		assert.ok(build().artifacts['virtual/Inline.sol'].contracts.Inline)
		writeFileSync(file, 'contract Changed {}')
		assert.ok(build().hasCompilerErrors())
		assert.ok(c.compileSource(source).hasCompilerErrors())
	}
})

test('selecting a contract retains source-only AST results on a cache hit', (t) => {
	const root = workspace(t)
	mkdirSync(join(root, 'contracts'))
	const path = join(root, 'contracts/A.sol')
	writeFileSync(path, 'import "./B.sol"; contract A is B {}')
	writeFileSync(join(root, 'contracts/B.sol'), 'contract B {}')
	const c = Compiler.fromHardhatRoot(root)
	for (const solcSettings of [{ outputSelection: { '*': { '': ['ast'] } } }, { stopAfter: 'parsing' }]) {
		for (let i = 0; i < 2; i++) {
			const out = c.compileContract('A', { solcSettings })
			assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.errors))
			assert.equal(out.artifact.sourcePath, path)
			assert.deepEqual(out.artifact.contracts, {})
			assert.ok(out.artifact.ast)
			assert.deepEqual(Object.keys(out.artifacts), [path])
		}
		assert.throws(() => c.compileContract('Absent', { solcSettings }), /No contract found/)
	}
})

test('a broken dependency does not hide a valid contract in another import', (t) => {
	const root = workspace(t)
	mkdirSync(join(root, 'contracts'))
	mkdirSync(join(root, 'node_modules/dep'), { recursive: true })
	for (const [name, source] of [
		['Good', 'contract Good {}'],
		['Broken', 'contract Broken {uint x = ;}'],
	]) {
		writeFileSync(join(root, 'contracts', name + '.sol'), 'import "dep/' + name + '.sol";')
		writeFileSync(join(root, 'node_modules/dep', name + '.sol'), source)
	}
	const c = Compiler.fromHardhatRoot(root)
	assert.ok(c.compileContract('Good').artifact.contracts.Good)
	const broken = c.compileContract('Broken')
	assert.ok(
		broken.errors.some((e) => e.errorType === 'ParserError' && e.sourceLocation.file.endsWith('dep/Broken.sol')),
	)
})

test('distinct import aliases for one physical declaration are not ambiguous', (t) => {
	const root = workspace(t)
	mkdirSync(join(root, 'contracts'))
	mkdirSync(join(root, 'node_modules/dep'), { recursive: true })
	const path = join(root, 'node_modules/dep/A.sol')
	writeFileSync(path, 'contract A {}')
	writeFileSync(join(root, 'contracts/L.sol'), 'import "dep/A.sol";')
	writeFileSync(join(root, 'contracts/R.sol'), 'import "node_modules/dep/A.sol";')
	const c = Compiler.fromHardhatRoot(root)
	assert.equal(c.compileContract('A').artifact.sourcePath, path)
	const outputSelection = { [path]: { A: ['evm.bytecode.object'] } }
	assert.ok(c.compileContract('A', { solcSettings: { outputSelection } }).artifact.contracts.A.creationBytecode.hex)
	writeFileSync(join(root, 'contracts/Other.sol'), 'contract A {}')
	assert.throws(() => c.compileContract('A'), /More than one contract/)
})

test('absolute source settings keep a symlinked source directory logical identity', {
	skip: process.platform === 'win32',
}, (t) => {
	const root = workspace(t)
	mkdirSync(join(root, 'real'))
	require('node:fs').symlinkSync('real', join(root, 'src'), 'dir')
	const file = join(root, 'src/A.sol')
	writeFileSync(
		file,
		'library L {function f() external pure returns(uint){return 1;}} contract A {function g() external pure returns(uint){return L.f();}}',
	)
	const address = '56'.repeat(20)
	const c = Compiler.fromFoundryRoot(root)
	for (const name of [file, realpathSync(file)]) {
		const solcSettings = {
			libraries: { [name]: { L: '0x' + address } },
			outputSelection: { [name]: { A: ['evm.bytecode.object'] } },
		}
		for (const out of [c.compileProject({ solcSettings }), c.compileContract('A', { solcSettings })]) {
			assert.ok(out.artifacts[file].contracts.A.creationBytecode.hex.includes(address))
		}
	}
})

test('compileSource retains its primary artifact when a dependency is loaded', (t) => {
	const root = workspace(t)
	mkdirSync(join(root, 'contracts'))
	writeFileSync(join(root, 'contracts/A.sol'), 'contract A {}')
	const c = Compiler.fromHardhatRoot(root)
	const output = c.compileSource('import "contracts/A.sol"; contract B is A {}')
	assert.equal(output.hasCompilerErrors(), false)
	assert.ok(output.artifact.contracts.B)
	assert.equal(Object.keys(output.artifacts).length, 2)
	assert.ok(output.toJson().artifact.contracts.B)
})

test('address payability distinguishes internal selectors and shadow replacements', () => {
	const ast = new Ast().fromSource(
		'contract A { function f(address) internal {} function g(address x) external {f(x);} }',
	)
	ast.injectShadow('function f(address payable) internal {}', { resolveConflictStrategy: 'replace' }).validate()
	ast.injectShadowAtEdges('f(address payable)', { before: 'require(true);' }).validate()
	const methods = ast
		.sourceUnit()
		.nodes.find((x) => x.name === 'A')
		.nodes.filter((x) => x.name === 'f')
	assert.deepEqual(
		methods.map((m) => m.body.statements.length),
		[0, 1],
	)
})

test('a writable hit publishes memory-only output to the disk cache', (t) => {
	const root = workspace(t)
	const file = join(root, 'A.sol')
	writeFileSync(file, 'contract A {}')
	const c = Compiler.fromRoot(root)
	assert.ok(c.compileProject({ noArtifacts: true }).artifactsJson.contracts[file])
	assert.deepEqual(readdirSync(root), ['A.sol'])
	const obstacle = join(root, '.tevm')
	writeFileSync(obstacle, 'blocked')
	assert.throws(() => c.compileProject(), /NotDir|FileNotFound|PathAlreadyExists|AccessDenied|not a directory/i)
	rmSync(obstacle)
	assert.ok(c.compileProject().artifacts[file].contracts.A)
	assert.deepEqual(Compiler.fromRoot(root).compileProject().artifactsJson.contracts, {})
})

test('blank output names request defaults and invalid AST overrides preserve the target', () => {
	const c = new Compiler({ cacheEnabled: false })
	const output = c.compileSource('contract A {}', { solcSettings: { outputSelection: { '*': { '*': ['  ', '\t'] } } } })
	assert.ok(output.artifact.contracts.A.creationBytecode)
	const ast = new Ast().fromSource('contract A {}')
	const prior = ast.sourceUnit()
	assert.throws(() => ast.fromSource('contract B {}', { solcSettings: 42 }), /solcSettings override/)
	assert.deepEqual(ast.sourceUnit(), prior)
})

test('an absolute library address resolves a bare Hardhat import', (t) => {
	const root = workspace(t)
	mkdirSync(join(root, 'contracts'))
	mkdirSync(join(root, 'node_modules/dep'), { recursive: true })
	const file = join(root, 'contracts/A.sol')
	const library = join(root, 'node_modules/dep/L.sol')
	writeFileSync(file, 'import "dep/L.sol"; contract A { function f() external pure returns(uint){ return L.f(); }}')
	writeFileSync(library, 'library L { function f() external pure returns(uint){return 1;} }')
	const address = '67'.repeat(20)
	const c = Compiler.fromHardhatRoot(root, { solcSettings: { libraries: { [library]: { L: '0x' + address } } } })
	for (const out of [c.compileProject(), c.compileContract('A'), c.compileFiles([file])])
		assert.ok(out.artifacts[file].contracts.A.creationBytecode.hex.includes(address))
})

test('Foundry defaults detect existing project directories and respect explicit fields', (t) => {
	const root = workspace(t)
	for (const dir of ['contracts', 'artifacts', 'node_modules/dep']) mkdirSync(join(root, dir), { recursive: true })
	writeFileSync(join(root, 'contracts/A.sol'), 'import "dep/B.sol";contract A is B {}')
	writeFileSync(join(root, 'node_modules/dep/B.sol'), 'contract B {}')
	const toml = join(root, 'foundry.toml')
	writeFileSync(toml, '[profile.default]\n')
	const c = Compiler.fromFoundryRoot(root)
	const paths = c.getPaths()
	assert.equal(paths.sources, join(root, 'contracts'))
	assert.equal(paths.artifacts, join(root, 'artifacts'))
	assert.deepEqual(paths.libraries, [join(root, 'node_modules')])
	assert.ok(c.compileContract('A').artifact.contracts.A)
	writeFileSync(toml, '[profile.default]\nsrc="src"\nout="out"\nlibs=["lib"]\n')
	const explicit = Compiler.fromFoundryRoot(root).getPaths()
	assert.equal(explicit.sources, join(root, 'src'))
	assert.equal(explicit.artifacts, join(root, 'out'))
	assert.deepEqual(explicit.libraries, [join(root, 'lib')])
	mkdirSync(join(root, 'src'))
	mkdirSync(join(root, 'out'))
	mkdirSync(join(root, 'lib'))
	writeFileSync(toml, '[profile.default]\n')
	const both = Compiler.fromFoundryRoot(root).getPaths()
	assert.equal(both.sources, join(root, 'src'))
	assert.equal(both.artifacts, join(root, 'out'))
	assert.deepEqual(both.libraries, [join(root, 'lib'), join(root, 'node_modules')])
})

test('Foundry discovers linked source files, directories and library roots without cycles', {
	skip: process.platform === 'win32',
}, (t) => {
	const root = workspace(t)
	const { symlinkSync } = require('node:fs')
	for (const dir of ['src', 'lib', 'packages/shared', 'packages/pkg/src'])
		mkdirSync(join(root, dir), { recursive: true })
	writeFileSync(join(root, 'src/A.sol'), 'import "pkg/L.sol"; contract A is L {}')
	writeFileSync(join(root, 'packages/shared/Shared.sol'), 'contract Shared {}')
	writeFileSync(join(root, 'packages/File.sol'), 'contract File {}')
	writeFileSync(join(root, 'packages/pkg/src/L.sol'), 'contract L {}')
	symlinkSync('../packages/pkg', join(root, 'lib/pkg'), 'dir')
	symlinkSync('../packages/shared', join(root, 'src/shared'), 'dir')
	symlinkSync('../packages/File.sol', join(root, 'src/File.sol'))
	symlinkSync('../../src', join(root, 'packages/shared/back'), 'dir')
	symlinkSync('missing.sol', join(root, 'src/dangling.sol'))
	const c = Compiler.fromFoundryRoot(root)
	const out = c.compileProject()
	assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.errors))
	assert.ok(out.artifacts[join(root, 'src/shared/Shared.sol')].contracts.Shared)
	for (const name of ['A', 'Shared', 'File']) assert.ok(c.compileContract(name).artifact.contracts[name])
	const ignored = Compiler.fromFoundryRoot(root, { ignoredPaths: [join(root, 'packages/shared')] })
	assert.throws(() => ignored.compileContract('Shared'), /No contract found/)
})

test('empty project inventories succeed without publishing a fictitious build', (t) => {
	const root = workspace(t)
	mkdirSync(join(root, 'contracts'))
	writeFileSync(join(root, 'contracts/A.sol'), 'contract A {}')
	writeFileSync(join(root, 'foundry.toml'), '[profile.default]\nsrc="src"\n')
	const c = Compiler.fromFoundryRoot(root, { buildInfoEnabled: true })
	const out = c.compileProject()
	assert.equal(out.hasCompilerErrors(), false)
	assert.deepEqual(out.artifacts, {})
	assert.deepEqual(out.artifactsJson, { sources: {}, contracts: {}, errors: [] })
	assert.equal(require('node:fs').existsSync(c.getPaths().buildInfos), false)
	assert.throws(() => c.compileContract('A'), /No contract found/)
	assert.throws(() => c.compileSources({}), /at least one source/)
})

test('Foundry allow_paths resolve symlinks for imported contract selection', {
	skip: process.platform === 'win32',
}, (t) => {
	const parent = workspace(t)
	const root = join(parent, 'app')
	const dir = join(parent, 'deps')
	const alias = join(parent, 'link')
	mkdirSync(join(root, 'src'), { recursive: true })
	mkdirSync(dir)
	require('node:fs').symlinkSync(dir, alias, 'dir')
	writeFileSync(
		join(root, 'foundry.toml'),
		'[profile.default]\nallow_paths=["../link"]\nremappings=["shared/=' + alias + '/"]\n',
	)
	writeFileSync(join(root, 'src/App.sol'), 'import "shared/Dep.sol"; contract App is Dep {}')
	writeFileSync(join(dir, 'Dep.sol'), 'contract Dep {}')
	const c = Compiler.fromFoundryRoot(root)
	assert.ok(c.compileContract('Dep').artifact.contracts.Dep.creationBytecode)
})

test('AST compilation publishes the installed default version', () => {
	const output = new Ast().fromSource('contract A {}').compile()
	assert.equal(output.artifact.solcVersion, '0.8.30')
})

test('verboseDebug reaches solc as a recognized, unimplemented setting', () => {
	const compiler = new Compiler({ cacheEnabled: false, solcVersion: '0.8.30' })
	for (const revertStrings of ['verboseDebug', 'VerboseDebug', 'verbosedebug']) {
		const output = compiler.compileSource('contract A {}', { solcSettings: { debug: { revertStrings } } })
		assert.equal(output.errors[0].errorType, 'UnimplementedFeatureError')
	}
})

test('absolute library addresses and output selection survive linked imports and inline compilation', {
	skip: process.platform === 'win32',
}, (t) => {
	for (const foundry of [false, true]) {
		const root = workspace(t)
		const sources = foundry ? 'src' : 'contracts'
		const deps = foundry ? 'lib' : 'node_modules'
		const sub = foundry ? 'src' : ''
		for (const dir of [sources, deps, 'packages/pkg/src']) mkdirSync(join(root, dir), { recursive: true })
		require('node:fs').symlinkSync('../packages/pkg', join(root, deps, 'pkg'), 'dir')
		const file = join(root, sources, 'A.sol')
		const library = join(root, deps, 'pkg', sub, 'L.sol')
		const source = 'import "pkg/L.sol"; contract A { function f() external pure returns(uint){ return L.f(); }}'
		writeFileSync(file, source)
		writeFileSync(library, 'library L { function f() external pure returns(uint){return 1;} }')
		const address = '56'.repeat(20)
		const c = foundry ? Compiler.fromFoundryRoot(root) : Compiler.fromHardhatRoot(root)
		for (const key of [library, realpathSync(library)]) {
			const opts = { solcSettings: { libraries: { [key]: { L: '0x' + address } } } }
			const mapped = c.compileSources({ 'virtual/A.sol': source }, opts)
			assert.ok(mapped.artifacts['virtual/A.sol'].contracts.A.creationBytecode.hex.includes(address))
			for (const out of [
				c.compileProject(opts),
				c.compileContract('A', opts),
				c.compileFiles([file], opts),
				c.compileSource(source, opts),
			]) {
				assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.errors))
				assert.ok((out.artifacts[file] ?? out.artifact).contracts.A.creationBytecode.hex.includes(address))
			}
			const only = c.compileProject({ solcSettings: { outputSelection: { [key]: { L: ['abi'] } } } })
			assert.ok(only.artifacts[library].contracts.L.abi)
		}
	}
})

test('an include alias never redirects a link belonging to a different project input', (t) => {
	const root = workspace(t)
	const file = join(root, 'src/A.sol')
	const local = join(root, 'src/L.sol'),
		vendor = join(root, 'vendor/src/L.sol')
	for (const dir of ['src', 'vendor/src']) mkdirSync(join(root, dir), { recursive: true })
	for (const p of [local, vendor]) writeFileSync(p, 'library L { function f() external pure returns(uint){return 1;} }')
	writeFileSync(
		file,
		'import {L as Local} from "./L.sol"; import {L as Vendor} from "vendor/src/L.sol"; contract A { function f() external pure returns(uint){ return Local.f()+Vendor.f(); }}',
	)
	const c = Compiler.fromFoundryRoot(root, { includePaths: ['vendor'] })
	const a = '23'.repeat(20),
		b = '56'.repeat(20)
	const bindings = [
		[vendor, { L: '0x' + b }],
		[local, { L: '0x' + a }],
	]
	const compile = (entries) => c.compileProject({ solcSettings: { libraries: Object.fromEntries(entries) } })
	const partial = compile(bindings.slice(0, 1))
	assert.equal(partial.hasCompilerErrors(), false, JSON.stringify(partial.errors))
	assert.ok(!partial.artifacts[file].contracts.A.creationBytecode)
	for (const pair of [bindings, [...bindings].reverse()]) {
		const hex = compile(pair).artifacts[file].contracts.A.creationBytecode.hex
		assert.ok(hex.includes(a) && hex.includes(b))
	}
})

test('an explicitly empty remapping list clears project mappings for typed and raw settings', (t) => {
	const root = workspace(t)
	mkdirSync(join(root, 'src'))
	writeFileSync(join(root, 'foundry.toml'), '[profile.default]\nremappings=["src/Real.sol=src/Alternate.sol"]\n')
	writeFileSync(join(root, 'src/A.sol'), 'import "src/Real.sol"; contract A is Real {}')
	writeFileSync(join(root, 'src/Real.sol'), 'contract Real {}')
	writeFileSync(join(root, 'src/Alternate.sol'), 'contract Alternate {}')
	const c = Compiler.fromFoundryRoot(root)
	assert.ok(c.compileProject().hasCompilerErrors())
	for (const opts of [
		{ remappings: [] },
		{ solcSettings: { remappings: [] } },
		{ solcSettings: { remappings: [], metadata: {} } },
	])
		for (const out of [c.compileContract('A', opts), c.compileProject(opts)])
			assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.errors))
	assert.ok(c.compileProject().hasCompilerErrors())
})

test('external aliases yield to an exact payable or nonpayable overload', () => {
	for (const [ext, internal] of [
		['address', 'address payable'],
		['address payable', 'address'],
	]) {
		const source = 'contract A { function f(' + ext + ') external {} function f(' + internal + ') internal {} }'
		for (const type of [ext, internal]) {
			const ast = new Ast().fromSource(source).injectShadowAtEdges('f(' + type + ')', { before: 'require(true);' })
			assert.deepEqual(
				ast.sourceUnit().nodes[0].nodes.map((n) => n.body.statements.length),
				type === ext ? [1, 0] : [0, 1],
			)
		}
	}
	assert.throws(
		() =>
			new Ast()
				.fromSource('contract A { function f(address) external {} }')
				.injectShadowAtEdges('f(address payable)', { before: 'require(true);' }),
		/not found/i,
	)
})

test('a source link may target exactly the configured external directory', {
	skip: process.platform === 'win32',
}, (t) => {
	const parent = workspace(t),
		root = join(parent, 'app'),
		shared = join(parent, 'shared')
	mkdirSync(join(root, 'src'), { recursive: true })
	mkdirSync(shared)
	writeFileSync(join(shared, 'Shared.sol'), 'contract Shared {}')
	require('node:fs').symlinkSync('../../shared', join(root, 'src/shared'), 'dir')
	assert.deepEqual(Compiler.fromFoundryRoot(root).compileProject().artifacts, {})
	for (const key of ['allowPaths', 'includePaths', 'libraryPaths']) {
		const c = Compiler.fromFoundryRoot(root, { [key]: [shared] })
		assert.ok(c.compileContract('Shared').artifact.contracts.Shared)
	}
})

test('empty synthetic and Hardhat roots produce no artifacts and Hardhat includes tests and scripts', (t) => {
	const root = workspace(t)
	const fresh = join(root, 'fresh')
	for (const c of [Compiler.fromRoot(fresh, { noArtifacts: true }), Compiler.fromHardhatRoot(root)]) {
		assert.deepEqual(c.compileProject().artifacts, {})
		assert.throws(() => c.compileContract('Absent'), /No contract found/)
	}
	assert.equal(require('node:fs').existsSync(fresh), false)
	for (const [dir, name] of [
		['test', 'T'],
		['script', 'S'],
	]) {
		mkdirSync(join(root, dir))
		writeFileSync(join(root, dir, name + '.sol'), 'contract ' + name + ' {}')
	}
	const c = Compiler.fromHardhatRoot(root)
	assert.equal(Object.keys(c.compileProject().artifacts).length, 2)
	for (const n of ['S', 'T']) assert.ok(c.compileContract(n).artifact.contracts[n])
})

// Set variables only for the constructor, which reads them once.
function withVariables(variables, create) {
	const prior = Object.fromEntries(Object.keys(variables).map((name) => [name, process.env[name]]))
	Object.assign(process.env, variables)
	try {
		return create()
	} finally {
		for (const [name, value] of Object.entries(prior)) {
			if (value === undefined) delete process.env[name]
			else process.env[name] = value
		}
	}
}

test('every Foundry compiler setting reaches solc', (t) => {
	const root = workspace(t)
	mkdirSync(join(root, 'src'))
	writeFileSync(
		join(root, 'src/A.sol'),
		'library L { function f(uint x) external pure returns(uint) { return x; } } contract A { function f(uint x) public pure returns(uint){ require(x > 1, "small"); return L.f(x); } }',
	)
	writeFileSync(
		join(root, 'foundry.toml'),
		`[profile.default]
solc_version = "0.8.30"
bytecode_hash = "none"
cbor_metadata = false
use_literal_content = true
revert_strings = "strip"
libraries = ["src/A.sol:L:0x1234567890123456789012345678901234567890"]
[profile.default.optimizer_details]
cse = true
[profile.default.model_checker]
engine = "chc"
timeout = 1000
contracts = { "src/A.sol" = ["A"] }
[profile.ci]
optimizer_runs = 7
`,
	)
	const settings = (variables) => {
		const c = withVariables(variables, () => Compiler.fromFoundryRoot(root, { buildInfoEnabled: true }))
		const out = c.compileProject()
		assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.diagnostics))
		assert.ok(out.artifacts[join(root, 'src/A.sol')].contracts.A.creationBytecode.hex.includes('1234567890'.repeat(4)))
		const dir = c.getPaths().buildInfos
		const { input } = JSON.parse(readFileSync(join(dir, readdirSync(dir)[0]), 'utf8'))
		rmSync(dir, { recursive: true })
		return input.settings
	}
	const base = settings({})
	assert.equal(base.optimizer.runs, 200)
	assert.equal(base.optimizer.details.cse, true)
	assert.deepEqual(base.metadata, { useLiteralContent: true, bytecodeHash: 'none', appendCBOR: false })
	assert.equal(base.debug.revertStrings, 'strip')
	assert.deepEqual(base.libraries, { 'src/A.sol': { L: '0x1234567890123456789012345678901234567890' } })
	assert.equal(base.modelChecker.engine, 'chc')
	assert.equal(settings({ FOUNDRY_PROFILE: 'ci' }).optimizer.runs, 7)
	assert.equal(settings({ FOUNDRY_PROFILE: 'ci', FOUNDRY_OPTIMIZER_RUNS: '9' }).optimizer.runs, 9)
	assert.equal(settings({ DAPP_BUILD_OPTIMIZE_RUNS: '11' }).optimizer.runs, 11)
})

test('Foundry resolves the dependencies of a library, and its own settings', (t) => {
	const root = workspace(t)
	for (const dir of ['src', 'lib/token/contracts', 'lib/token/lib/math/src', 'lib/named/code'])
		mkdirSync(join(root, dir), { recursive: true })
	writeFileSync(join(root, 'foundry.toml'), '')
	writeFileSync(join(root, 'lib/token/lib/math/src/Math.sol'), 'library Math {}')
	writeFileSync(join(root, 'lib/token/contracts/Token.sol'), 'import "math/Math.sol"; contract Token {}')
	writeFileSync(join(root, 'lib/named/foundry.toml'), '[profile.default]\nremappings=["@named/=code/"]\n')
	writeFileSync(join(root, 'lib/named/code/Named.sol'), 'contract Named {}')
	writeFileSync(
		join(root, 'src/A.sol'),
		'import "token/Token.sol"; import "@named/Named.sol"; contract A is Token, Named {}',
	)
	const c = Compiler.fromFoundryRoot(root)
	const out = c.compileProject()
	assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.diagnostics))
	assert.ok(c.compileContract('A').artifact.contracts.A)
})

test('Foundry skip patterns leave files out of project builds but not out of reach', (t) => {
	const root = workspace(t)
	for (const dir of ['src/old', 'test']) mkdirSync(join(root, dir), { recursive: true })
	writeFileSync(join(root, 'foundry.toml'), '[profile.default]\nskip=["test/**", "*/old/*"]\n')
	writeFileSync(join(root, 'src/A.sol'), 'contract A {}')
	writeFileSync(join(root, 'src/old/Old.sol'), 'contract Old {}')
	writeFileSync(join(root, 'test/T.sol'), 'contract T { broken }')
	const c = Compiler.fromFoundryRoot(root)
	assert.deepEqual(Object.keys(c.compileProject().artifacts), [join(root, 'src/A.sol')])
	assert.ok(c.compileContract('Old').artifact.contracts.Old)
})

test('an invalid Foundry configuration names the setting to correct', (t) => {
	const root = workspace(t)
	mkdirSync(join(root, 'src'))
	for (const [toml, message] of [
		['[profile.default', /foundry\.toml/],
		['[profile.default]\nbytecode_hash="sha1"', /foundry\.toml/],
		['[profile.default]\nlibraries=["L"]', /file:Library:address/],
		['[profile.default]\nextends="missing.toml"', /extends/],
	]) {
		writeFileSync(join(root, 'foundry.toml'), toml)
		assert.throws(() => Compiler.fromFoundryRoot(root), message)
	}
})

test('a compiler that crashes is reported by its signal', { skip: process.platform === 'win32' }, (t) => {
	const root = workspace(t)
	const bin = join(root, '.svm/0.8.30')
	mkdirSync(bin, { recursive: true })
	writeFileSync(join(bin, 'solc-0.8.30'), '#!/bin/sh\nkill -SEGV $$\n', { mode: 0o755 })
	const script = `const { Compiler } = require(${JSON.stringify(join(__dirname, '..'))})
		try { new Compiler({ cacheEnabled: false }).compileSource('contract A {}') } catch (e) { console.log(e.code, e.message) }`
	const { execFileSync } = require('node:child_process')
	const printed = execFileSync(process.execPath, ['-e', script], {
		env: { ...process.env, HOME: root },
		encoding: 'utf8',
	})
	assert.equal(
		printed,
		'CompilerProcessFailed Solc compilation failed: solc exited with signal: 11 (SIGSEGV)\n<empty output>\n',
	)
})

test('Foundry inherits the Rust adapter defaults unless the profile or call overrides them', (t) => {
	for (const pinned of [false, true]) {
		const root = workspace(t)
		mkdirSync(join(root, 'src'))
		writeFileSync(join(root, 'src/A.sol'), 'contract A { function f(uint x) public pure returns(uint){return x*2;} }')
		writeFileSync(
			join(root, 'foundry.toml'),
			'[profile.default]\nsolc_version="0.8.30"\n' + (pinned ? 'optimizer=false\nevm_version="london"\n' : ''),
		)
		const c = Compiler.fromFoundryRoot(root, {
			buildInfoEnabled: true,
			solcSettings: {
				optimizer: { enabled: false, runs: 42, details: { cse: false } },
				evmVersion: 'berlin',
				viaIr: true,
			},
		})
		assert.ok(c.compileContract('A').artifact.contracts.A)
		const dir = c.getPaths().buildInfos
		const { input } = JSON.parse(readFileSync(join(dir, readdirSync(dir)[0]), 'utf8'))
		assert.deepEqual(input.settings.optimizer, { enabled: !pinned, runs: 200 })
		assert.equal(input.settings.evmVersion, pinned ? 'london' : 'paris')
		assert.equal(input.settings.viaIR ?? false, false)
		const source = 'contract Via { function f(uint x) external pure returns(uint){return x+1;} }'
		const via = (opts) =>
			JSON.parse(c.compileSource(source, opts).artifact.contracts.Via.metadata).settings.viaIR ?? false
		assert.equal(via(), false)
		assert.equal(via({ solcSettings: { viaIr: true } }), true)
		const call = c.compileSource(source, { solcSettings: { optimizer: { enabled: true, details: { cse: false } } } })
		assert.equal(JSON.parse(call.artifact.contracts.Via.metadata).settings.optimizer.details.cse, false)
	}
})

test('Vyper vyi inputs are importable interfaces without contract output', () => {
	const compiler = new Compiler({ cacheEnabled: false })
	const sources = {
		'IFoo.vyi': '@external\n@view\ndef get() -> uint256: ...\n',
		'Foo.vy':
			'import IFoo\n@external\n@view\ndef f(addr: address) -> uint256:\n    return staticcall IFoo(addr).get()\n',
	}
	for (const options of [
		{},
		{ vyperSettings: { outputSelection: { 'IFoo.vyi': ['abi'], 'Foo.vy': ['abi', 'evm.bytecode.object'] } } },
	]) {
		const out = compiler.compileSources(sources, options)
		assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.errors))
		assert.ok(out.artifacts['Foo.vy'].contracts.Foo.creationBytecode)
		assert.equal(out.artifacts['IFoo.vyi'], undefined)
	}
})

test('a physical address key links through a symlinked dependency root', {
	skip: process.platform === 'win32',
}, (t) => {
	for (const foundry of [false, true]) {
		const root = workspace(t),
			src = foundry ? 'src' : 'contracts',
			libs = foundry ? 'lib' : 'node_modules'
		const deps = join(root, 'packages'),
			dir = join(deps, 'pkg', foundry ? 'src' : '')
		mkdirSync(dir, { recursive: true })
		mkdirSync(join(root, src))
		require('node:fs').symlinkSync('packages', join(root, libs), 'dir')
		const library = join(dir, 'L.sol')
		writeFileSync(library, 'library L { function f() external pure returns(uint){return 1;} }')
		const file = join(root, src, 'A.sol')
		writeFileSync(file, 'import "pkg/L.sol"; contract A { function f() external pure returns(uint){return L.f();}}')
		const address = '91'.repeat(20)
		const c = foundry ? Compiler.fromFoundryRoot(root) : Compiler.fromHardhatRoot(root)
		const opts = { solcSettings: { libraries: { [library]: { L: '0x' + address } } } }
		for (const out of [c.compileProject(opts), c.compileContract('A', opts), c.compileFiles([file], opts)])
			assert.ok(out.artifacts[file].contracts.A.creationBytecode.hex.includes(address))
	}
})

test('an exact allowed import admits only the configured dependency', { skip: process.platform === 'win32' }, (t) => {
	const parent = workspace(t),
		root = join(parent, 'app'),
		dep = join(parent, 'Dep.sol')
	mkdirSync(join(root, 'src'), { recursive: true })
	writeFileSync(dep, 'contract Dep {}')
	writeFileSync(join(parent, 'Other.sol'), 'contract Other {}')
	writeFileSync(
		join(root, 'src/A.sol'),
		'import "' + dep + '";import "' + join(parent, 'Other.sol') + '";contract A {}',
	)
	const c = Compiler.fromFoundryRoot(root, { allowPaths: [dep] })
	assert.ok(c.compileContract('Dep').artifact.contracts.Dep)
	assert.throws(() => c.compileContract('Other'), /No contract found/)
})

test('legacy library placeholders preserve compiler artifacts and manual bytecode stays strict', () => {
	const { Contract } = require('..')
	const object = '60' + '__L.sol:L'.padEnd(40, '_') + '00'
	const c = Contract.fromSolcContractOutput('A', {
		abi: [],
		evm: { bytecode: { object, linkReferences: {} }, deployedBytecode: { object } },
	})
	assert.deepEqual(c.abi, [])
	assert.ok(!c.creationBytecode && !c.deployedBytecode)
	assert.throws(() => c.withCreationBytecode(object))
	assert.throws(() => Contract.fromSolcContractOutput('A', { abi: [], evm: { bytecode: { object: '00__no__' } } }))
})

test('incomplete Hardhat build info and local Foundry executables do not prevent a trusted rebuild', (t) => {
	const root = workspace(t)
	mkdirSync(join(root, 'contracts'))
	writeFileSync(join(root, 'contracts/A.sol'), 'pragma solidity 0.8.30; contract A {}')
	mkdirSync(join(root, 'artifacts/build-info'), { recursive: true })
	const info = join(root, 'artifacts/build-info/aborted.json')
	for (const raw of [
		'{"solcVersion":"invalid","input":{"settings":{}}}',
		'{"solcVersion":"0.8.20"}',
		'{"solcVersion":"0.8.20","input":{"settings":{"outputSelection":{"*":{"*":"abi"}}}}}',
		'{"input":{"settings":{"libraries":{"bad.sol":{"L":42}}}}}',
		'{"input":{"settings":{"optimizer":"bad"}}}',
		'{',
	]) {
		writeFileSync(info, raw)
		assert.ok(Compiler.fromHardhatRoot(root, { solcVersion: '0.8.30' }).compileProject().artifact.contracts.A)
	}
	writeFileSync(join(root, 'solc-custom'), 'must never be run')
	writeFileSync(join(root, 'foundry.toml'), '[profile.default]\nsolc="solc-custom"\n')
	for (const c of [
		Compiler.fromHardhatRoot(root, { solcVersion: '0.8.30' }),
		Compiler.fromFoundryRoot(root, { solcVersion: '0.8.30' }),
	]) {
		assert.ok(c.compileContract('A').artifact.contracts.A.creationBytecode)
	}
})

test('absolute import names and in-memory sources retain their exact settings', (t) => {
	const root = workspace(t),
		file = join(root, 'src/A.sol'),
		library = join(root, 'vendor/L.sol')
	mkdirSync(join(root, 'src'))
	mkdirSync(join(root, 'vendor'))
	const source = 'import "pkg/L.sol"; contract A { function f() external pure returns(uint){return L.f();}}'
	const lib = 'library L { function f() external pure returns(uint){return 1;} }'
	writeFileSync(file, source)
	writeFileSync(library, lib)
	const address = '43'.repeat(20)
	const opts = {
		solcSettings: {
			remappings: ['pkg/=' + join(root, 'vendor').replaceAll('\\', '/') + '/'],
			libraries: { [library]: { L: '0x' + address } },
		},
	}
	const c = Compiler.fromFoundryRoot(root)
	for (const out of [
		c.compileProject(opts),
		c.compileContract('A', opts),
		c.compileFiles([file], opts),
		c.compileSources({ [file]: source, [library]: lib }, opts),
		c.compileSources({ [file]: source }, opts),
	]) {
		assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.diagnostics))
		assert.ok(
			out.artifacts[file]?.contracts.A.creationBytecode?.hex.includes(address),
			JSON.stringify(Object.keys(out.artifacts)),
		)
	}
})

test('Vyper import roots follow project libraries and include per-call overrides', (t) => {
	for (const foundry of [true, false]) {
		const root = workspace(t),
			src = join(root, foundry ? 'src' : 'contracts'),
			libs = join(root, foundry ? 'lib' : 'node_modules')
		mkdirSync(src)
		mkdirSync(join(libs, 'pkg'), { recursive: true })
		const file = join(src, 'Token.vy'),
			dep = join(libs, 'pkg', foundry ? 'calc.vy' : 'calc.vyi')
		writeFileSync(
			dep,
			foundry
				? '@internal\n@pure\ndef value() -> uint256:\n    return 7\n'
				: '@external\n@view\ndef get() -> uint256: ...\n',
		)
		writeFileSync(
			file,
			'from pkg import calc\n' +
				(foundry
					? '@external\n@pure\ndef f() -> uint256:\n    return calc.value()\n'
					: '@external\n@view\ndef f(a: address) -> uint256:\n    return staticcall calc(a).get()\n'),
		)
		const c = foundry ? Compiler.fromFoundryRoot(root) : Compiler.fromHardhatRoot(root)
		const files = [file, dep]
		assert.ok(c.compileFiles(files, { libraryPaths: [] }).hasCompilerErrors())
		for (const options of [{}, { libraryPaths: [], vyperSettings: { searchPaths: [libs] } }]) {
			const out = c.compileFiles(files, options)
			assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.diagnostics))
			assert.ok(out.artifacts[file].contracts.Token.creationBytecode)
		}
	}
})

test('absolute import retries follow transitive dependencies within the allowed files', {
	skip: process.platform === 'win32',
}, (t) => {
	const base = workspace(t),
		root = join(base, 'app'),
		one = join(base, 'One.sol'),
		two = join(base, 'Two.sol')
	mkdirSync(join(root, 'src'), { recursive: true })
	writeFileSync(join(root, 'src/Entry.sol'), 'import "' + one + '"; contract Entry is One {}')
	writeFileSync(one, 'import "' + two + '"; contract One is Two {}')
	writeFileSync(two, 'contract Two {}')
	const c = Compiler.fromFoundryRoot(root, { allowPaths: [one] })
	const denied = c.compileProject()
	assert.ok(denied.hasCompilerErrors())
	assert.ok(denied.errors.some((d) => d.message.includes(two)))
	assert.ok(
		c.compileProject({ allowPaths: [one, two] }).artifacts[join(root, 'src/Entry.sol')].contracts.Entry
			.creationBytecode,
	)
	assert.ok(c.compileProject().hasCompilerErrors())
})

test('direct Foundry compilations include metadata unless the output selection replaces it', (t) => {
	const root = workspace(t),
		file = join(root, 'src/Meta.sol'),
		source = 'contract Meta {}'
	mkdirSync(join(root, 'src'))
	writeFileSync(file, source)
	const c = Compiler.fromFoundryRoot(root)
	for (const out of [c.compileSource(source), c.compileSources({ 'Meta.sol': source }), c.compileFiles([file])]) {
		const raw = out.artifact.contracts.Meta.metadata
		const metadata = typeof raw === 'string' ? JSON.parse(raw) : raw
		assert.equal(metadata.language, 'Solidity')
		assert.deepEqual(Object.values(metadata.settings.compilationTarget), ['Meta'])
	}
	for (const out of [
		c.compileContract('Meta'),
		c.compileProject(),
		c.compileSource(source, { solcSettings: { outputSelection: { '*': { '*': ['abi'] } } } }),
	]) {
		assert.equal(out.artifact.contracts.Meta.metadata, null)
	}
	assert.ok(c.compileSource(source, { solcSettings: { stopAfter: 'parsing' } }).artifact.ast)
})

test('event replacement uses parameter types across overloads, ignoring indexed and parameter names', () => {
	for (const declarations of [
		'event Changed(uint value);event Changed(address value);',
		'event Changed(address value);event Changed(uint value);',
	]) {
		const ast = new Ast()
			.fromSource('contract A {' + declarations + '}')
			.injectShadow('event Changed(address indexed who);', { resolveConflictStrategy: 'replace' })
			.validate()
		const events = ast
			.sourceUnit()
			.nodes.find((node) => node.name === 'A')
			.nodes.filter((node) => node.nodeType === 'EventDefinition')
		assert.equal(events.length, 2)
		const params = events.map((e) => e.parameters.parameters[0])
		assert.ok(params.some((p) => p.name === 'value' && !p.indexed && p.typeDescriptions.typeString === 'uint256'))
		assert.ok(params.some((p) => p.name === 'who' && p.indexed && p.typeDescriptions.typeString === 'address'))
	}
})

test('direct Solidity output omits empty selectors without changing explicit contract state', () => {
	const { Contract } = require('..')
	const parsed = Contract.fromSolcContractOutput('Empty', { abi: [], evm: { methodIdentifiers: {} } })
	const compiled = new Compiler({ cacheEnabled: false }).compileSource('contract Empty {}').artifact.contracts.Empty
	for (const c of [parsed, compiled]) {
		assert.equal(c.methodIdentifiers, null)
		assert.equal(Object.hasOwn(c.toJson(), 'methodIdentifiers'), false)
	}
	assert.deepEqual(new Contract({ name: 'Empty', methodIdentifiers: {} }).methodIdentifiers, {})
})

test('empty debug tags retain the previous selection or use solc defaults', (t) => {
	const options = { solcSettings: { debug: { debugInfo: [] } }, buildInfoEnabled: true }
	for (const debugInfo of [undefined, ['location']]) {
		const root = workspace(t)
		const c = Compiler.fromRoot(root, debugInfo ? { solcSettings: { debug: { debugInfo } } } : {})
		const out = c.compileSource('contract A {function f() external {}}', options)
		assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.diagnostics))
		const dir = c.getPaths().buildInfos
		const info = JSON.parse(readFileSync(join(dir, readdirSync(dir)[0])))
		assert.deepEqual(info.input.settings.debug?.debugInfo, debugInfo)
	}
	assert.deepEqual(options.solcSettings.debug.debugInfo, [])
})

test('project build records replay transitively imported packages without a callback', (t) => {
	const root = workspace(t),
		pkg = join(root, 'node_modules/pkg')
	mkdirSync(join(root, 'contracts'))
	mkdirSync(pkg, { recursive: true })
	writeFileSync(join(root, 'contracts/A.sol'), 'import "pkg/B.sol"; contract A is B {}')
	writeFileSync(join(pkg, 'B.sol'), 'import "./C.sol"; contract B is C {}')
	writeFileSync(join(pkg, 'C.sol'), 'contract C {function f() external pure returns(uint){return 7;}}')
	const compiler = Compiler.fromHardhatRoot(root)
	const out = compiler.compileProject({ buildInfoEnabled: true })
	assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.diagnostics))
	const dir = compiler.getPaths().buildInfos
	const record = JSON.parse(readFileSync(join(dir, readdirSync(dir)[0])))
	assert.deepEqual(Object.keys(record.input.sources).sort(), ['contracts/A.sol', 'pkg/B.sol', 'pkg/C.sol'])
	rmSync(pkg, { recursive: true })
	const replay = JSON.parse(
		require('node:child_process').execFileSync('solc', ['--standard-json', '--no-import-callback'], {
			input: JSON.stringify(record.input),
			encoding: 'utf8',
		}),
	)
	assert.deepEqual(replay, record.output)
})

test('project imports preserve one Solidity type under relative and absolute spellings', (t) => {
	const root = workspace(t),
		dir = join(root, 'contracts')
	mkdirSync(dir)
	const [a, b, c] = ['A.sol', 'B.sol', 'C.sol'].map((f) => join(dir, f))
	writeFileSync(b, 'contract B {}')
	writeFileSync(c, 'import "./B.sol"; contract C { function take(B) internal pure {} }')
	const compiler = Compiler.fromHardhatRoot(root, { slashPaths: false })
	const literal = b.replaceAll('\\', '/')
	const prefix = dir.replaceAll('\\', '/')
	for (const [name, remappings] of [
		[literal, []],
		[literal, [prefix + '/unused/=' + prefix + '/']],
		['pkg/B.sol', ['pkg/=' + prefix + '/']],
	]) {
		writeFileSync(
			a,
			'import {C} from "./C.sol"; import {B} from "' +
				name +
				'"; contract A is C { function run(B b) external pure { take(b); } }',
		)
		const opts = { solcSettings: { remappings } }
		for (const out of [
			compiler.compileFiles([a, b, c], opts),
			compiler.compileProject(opts),
			compiler.compileContract('A', opts),
		]) {
			assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.errors))
			assert.ok(out.artifacts[a].contracts.A.creationBytecode)
		}
	}
})

test('compileFiles can resolve a supplied sibling without enabling other filesystem imports', (t) => {
	const base = workspace(t),
		root = join(base, 'app')
	mkdirSync(join(root, 'contracts'), { recursive: true })
	mkdirSync(join(base, 'shared'))
	const a = join(root, 'contracts/A.sol'),
		b = join(base, 'shared/B.sol')
	writeFileSync(a, 'import "../../shared/B.sol"; contract A is B {}')
	writeFileSync(b, 'contract B {}')
	const compiler = Compiler.fromHardhatRoot(root)
	const out = compiler.compileFiles([a, b])
	assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.errors))
	assert.ok(out.artifacts[b].contracts.B)
	assert.ok(compiler.compileFiles([a]).hasCompilerErrors())
})

test('missing Vyper executable is distinguished from missing input files', (t) => {
	const root = workspace(t),
		path = join(root, 'no-vyper'),
		file = join(root, 'Entry.vy')
	writeFileSync(file, 'x: uint256')
	const c = Compiler.fromRoot(root, { language: 'vyper', vyperSettings: { path } })
	for (const run of [() => c.compileSource('x: uint256'), () => c.compileFiles([file])]) {
		assert.throws(
			run,
			(err) =>
				err.code === 'FileNotFound' &&
				err.message.includes('Failed to initialise Vyper compiler at ' + path) &&
				err.message.includes('PATH'),
		)
	}
	assert.throws(() => c.compileFiles([join(root, 'missing.vy')]), /Failed to read source file/)
})

test('Vyper accepts nested Solidity selectors and preserves virtual imports with project libraries', (t) => {
	const root = workspace(t)
	mkdirSync(join(root, 'lib'))
	const compiler = Compiler.fromFoundryRoot(root)
	const code = '@external\n@pure\ndef answer() -> uint256:\n    return 1\n'
	const opts = {
		vyperSettings: {
			outputSelection: {
				'*': {
					'*': [
						'abi',
						'evm.bytecode.object',
						'evm.bytecode.linkReferences',
						'evm.deployedBytecode.immutableReferences',
					],
				},
			},
		},
	}
	const direct = new Compiler({ language: 'vyper' }).compileSource(code, opts)
	assert.equal(direct.hasCompilerErrors(), false, JSON.stringify(direct.diagnostics))
	assert.ok(Object.values(direct.artifact.contracts)[0].creationBytecode)
	for (const session of [
		compiler,
		Compiler.fromRoot(root, { includePaths: ['lib'] }),
		Compiler.fromRoot(root, { libraryPaths: ['lib'] }),
		Compiler.fromRoot(root, { vyperSettings: { searchPaths: ['lib'] } }),
	]) {
		const out = session.compileSources(
			{
				'pkg/calc.vy': code.replace('@external', '@internal'),
				'entry.vy': 'from pkg import calc\n@external\n@pure\ndef result() -> uint256:\n    return calc.answer()\n',
			},
			opts,
		)
		assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.diagnostics))
		assert.ok(out.artifacts['entry.vy'].contracts.entry.creationBytecode)
	}
	assert.equal(opts.vyperSettings.outputSelection['*']['*'].length, 4)
})

test('explicit synthetic search paths work for direct compilation and physical library keys', {
	skip: process.platform === 'win32',
}, (t) => {
	const parent = workspace(t),
		root = join(parent, 'app'),
		dep = join(parent, 'Dep.sol'),
		file = join(root, 'A.sol')
	mkdirSync(join(root, 'dep'), { recursive: true })
	writeFileSync(join(root, 'B.sol'), 'contract B {}')
	writeFileSync(file, 'import "./B.sol"; contract A is B {}')
	writeFileSync(dep, 'contract Dep {}')
	const c = Compiler.fromRoot(root, { includePaths: ['dep'], allowPaths: [dep] })
	assert.ok(c.compileFiles([file]).artifacts[file].contracts.A)
	const source = 'import "' + dep + '";contract A is Dep {}'
	assert.ok(c.compileSource(source).artifact.contracts.A)
	assert.ok(c.compileSources({ 'Main.sol': source }).artifacts['Main.sol'].contracts.A)
	const lib = join(root, 'dep/L.sol'),
		address = '22'.repeat(20)
	writeFileSync(lib, 'library L{function f()external pure returns(uint){return 1;}}')
	const options = { solcSettings: { libraries: { [lib]: { L: '0x' + address } } } }
	const out = c.compileSource(
		'import "L.sol";contract A{function f()external pure returns(uint){return L.f();}}',
		options,
	)
	assert.ok(out.artifact.contracts.A.creationBytecode.hex.includes(address))
})

test('physical settings apply to linked files and directories inside the source tree', {
	skip: process.platform === 'win32',
}, (t) => {
	for (const directory of [true, false]) {
		const root = workspace(t),
			lib = join(root, 'packages/L.sol'),
			file = join(root, 'src/A.sol'),
			address = '56'.repeat(20)
		mkdirSync(join(root, 'packages'))
		mkdirSync(join(root, 'src'))
		writeFileSync(lib, 'library L{function f()external pure returns(uint){return 1;}}')
		const path = directory ? 'shared/L.sol' : 'Linked.sol'
		require('node:fs').symlinkSync(
			directory ? '../packages' : '../packages/L.sol',
			join(root, 'src', directory ? 'shared' : path),
			directory ? 'dir' : 'file',
		)
		writeFileSync(file, 'import "./' + path + '";contract A{function f()external pure returns(uint){return L.f();}}')
		const options = { solcSettings: { libraries: { [lib]: { L: '0x' + address } } } },
			c = Compiler.fromFoundryRoot(root)
		for (const out of [c.compileProject(options), c.compileContract('A', options)])
			assert.ok(out.artifacts[file].contracts.A.creationBytecode.hex.includes(address))
		const selected = c.compileProject({ solcSettings: { outputSelection: { [lib]: { L: ['abi'] } } } })
		assert.ok(selected.artifacts[join(root, 'src', path)].contracts.L.abi.length)
	}
})

test('explicit solc versions are validated before project pins and after file language inference', (t) => {
	const root = workspace(t),
		file = join(root, 'src/A.sol')
	mkdirSync(join(root, 'src'))
	mkdirSync(join(root, 'contracts'))
	writeFileSync(join(root, 'foundry.toml'), '[profile.default]\nsolc_version = "0.8.30"\n')
	writeFileSync(file, 'contract A{}')
	const bad = { solcVersion: 'bad-version' }
	for (const fn of [
		() => Compiler.fromFoundryRoot(root, bad),
		() => Compiler.fromHardhatRoot(root, bad),
		() => Compiler.fromFoundryRoot(root).compileProject(bad),
	])
		assert.throws(fn, /Failed to parse solc version: unexpected character 'b'/)
	const unavailable = { solcVersion: '999.0.0' }
	assert.ok(Compiler.fromFoundryRoot(root, unavailable).compileProject().artifact.contracts.A)
	assert.throws(
		() => new Compiler({ language: 'vyper' }).compileFiles([file], unavailable),
		/Solc 999\.0\.0 is not installed\. Call installSolcVersion first\./,
	)
})

test('absolute contexts and prefixes match project-relative disk inputs', {
	skip: process.platform === 'win32',
}, (t) => {
	const root = workspace(t),
		dir = join(root, 'contracts') + '/',
		file = join(dir, 'A.sol'),
		lib = join(dir, 'B.sol')
	mkdirSync(dir)
	writeFileSync(lib, 'contract B {}')
	const compiler = Compiler.fromHardhatRoot(root)
	for (const [src, map] of [
		['pkg/B.sol', dir + ':pkg/=' + dir],
		['pkg/B.sol', root + ':pkg/=' + dir],
		['./Old.sol', dir + 'Old.sol=' + lib],
		['pkg/B.sol', dir + ':pkg/=contracts/'],
		['./Old.sol', dir + ':' + dir + 'Old.sol=contracts/B.sol'],
	]) {
		writeFileSync(file, 'import "' + src + '"; contract A is B {}')
		const opts = { solcSettings: { remappings: [map] } }
		for (const out of [
			compiler.compileFiles([file, lib], opts),
			compiler.compileProject(opts),
			compiler.compileContract('A', opts),
			compiler.compileFiles([file, lib], { solcSettings: { ...opts.solcSettings, metadata: {} } }),
		]) {
			assert.equal(out.hasCompilerErrors(), false, map + ': ' + JSON.stringify(out.errors))
			assert.ok(out.artifacts[file].contracts.A.creationBytecode)
		}
	}
})

test('nested malformed Hardhat settings cannot pin a different compiler', (t) => {
	const root = workspace(t),
		h = join(root, 'artifacts/build-info')
	mkdirSync(h, { recursive: true })
	mkdirSync(join(root, 'contracts'))
	writeFileSync(join(root, 'contracts/A.sol'), 'pragma solidity 0.8.30; contract A{}')
	for (const settings of [
		{ evmVersion: '' },
		{ evmVersion: 'bogus' },
		{ optimizer: { enabled: true, details: 'bad' } },
		{ optimizer: { details: { yulDetails: { optimizerSteps: 42 } } } },
		{ debug: { debugInfo: 42 } },
		{ modelChecker: { contracts: 'bad' } },
		{ metadata: { bytecodeHash: 55 } },
		{ metadata: 'bad' },
		{ libraries: { 'L.sol': { L: 'bad' } } },
		{ remappings: ['broken'] },
		{ remappings: ['pkg/='] },
		{ remappings: ['pkg/=   '] },
		{ remappings: ['dir: =lib'] },
		{ viaIR: 'not-boolean' },
	]) {
		writeFileSync(join(h, 'aborted.json'), JSON.stringify({ solcVersion: '0.8.20', input: { settings } }))
		const c = Compiler.fromHardhatRoot(root, { solcVersion: '0.8.30' })
		assert.ok(c.compileProject().artifact.contracts.A)
	}
})

test('an empty version cannot replace an AST or modify its members', () => {
	const ast = new Ast().fromSource('contract A{}'),
		original = ast.sourceUnit()
	assert.throws(() => ast.fromSource('contract B{}', { solcVersion: '' }), /Failed to parse solc version/)
	assert.throws(() => ast.injectShadow('event B();', { solcVersion: '  ' }), /Failed to parse solc version/)
	assert.deepEqual(ast.sourceUnit(), original)
})

test('backend availability follows inferred input language on overrides', (t) => {
	const root = workspace(t),
		file = join(root, 'Entry.vy'),
		code = 'x: public(uint256)\n'
	writeFileSync(file, code)
	const version = { solcVersion: '999.0.0' },
		s = new Compiler({ cacheEnabled: false })
	for (const out of [s.compileFiles([file], version), s.compileSources({ 'Entry.vy': code }, version)])
		assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.errors))
	writeFileSync(join(root, 'A.sol'), 'contract A{}')
	const v = Compiler.fromRoot(root, { language: 'vyper', ...version })
	for (const run of [
		() => v.compileSource('contract A{}', { language: 'solidity' }),
		() => v.compileSources({ 'A.sol': 'contract A{}' }),
		() => v.compileSource('object "Y" {code {stop()}}', { language: 'yul' }),
		() => v.compileProject({ language: 'solidity' }),
		() => v.compileContract('A', { language: 'solidity' }),
	])
		assert.throws(run, /Solc 999\.0\.0 is not installed/)
	assert.throws(
		() => v.compileFiles([file], { vyperSettings: { path: join(root, 'no-vyper') } }),
		/Failed to initialise Vyper compiler/,
	)
})

test('contract imports retain linked bytes and validate typed maps', () => {
	const { Contract } = require('..')
	const object = '73' + '11'.repeat(20) + '00',
		linkReferences = { 'L.sol': { L: [{ start: 1, length: 20 }] } },
		code = { object, linkReferences }
	const raw = { abi: [], storageLayout: { storage: [] }, evm: { bytecode: code, deployedBytecode: code } }
	const contract = Contract.fromSolcContractOutput('A', raw)
	assert.equal(contract.creationBytecode.hex, '0x' + object)
	assert.equal(contract.toJson().deployedBytecode.hex, '0x' + object)
	assert.deepEqual(contract.storageLayout.types, {})
	assert.equal(raw.storageLayout.types, undefined)
	for (const evm of [
		{ methodIdentifiers: { 'f()': 1234 } },
		{ gasEstimates: 'bad' },
		{ gasEstimates: { external: { 'f()': 123 } } },
		{ bytecode: { object: '00', linkReferences: { x: 'bad' } } },
		{ bytecode: { object: '00', sourceMap: 4 } },
		{ assembly: 5 },
		{ deployedBytecode: { object, immutableReferences: { 42: ['bad'] } } },
	])
		assert.throws(() => Contract.fromSolcContractOutput('A', { abi: [], evm }), /Failed to parse contract JSON/)
})

test('workspace package links admit the imported package without its siblings', {
	skip: process.platform === 'win32',
}, (t) => {
	const { symlinkSync } = require('node:fs')
	for (const [name, foundry, linkedRoot] of [
		['pkg', false],
		['@scope/pkg', false],
		['pkg', true],
		['pkg', false, true],
		['@scope/pkg', false, true],
		['pkg', true, true],
	]) {
		const parent = workspace(t),
			root = join(parent, 'app'),
			pkg = join(parent, 'packages', 'shared')
		const libs = join(root, foundry ? 'lib' : 'node_modules'),
			src = join(root, foundry ? 'src' : 'contracts')
		mkdirSync(src, { recursive: true })
		if (linkedRoot) {
			const rootTarget = join(parent, 'shared', 'libraries')
			mkdirSync(rootTarget, { recursive: true })
			symlinkSync(rootTarget, libs, 'dir')
		}
		mkdirSync(join(libs, name.startsWith('@') ? '@scope' : ''), { recursive: true })
		const dir = foundry ? join(pkg, 'src') : pkg
		mkdirSync(dir, { recursive: true })
		symlinkSync(pkg, join(libs, name), 'dir')
		const file = join(src, 'A.sol'),
			lib = join(dir, 'L.sol')
		writeFileSync(lib, 'import "./Base.sol";library L {function f() external pure returns(uint){return Base.f();}}')
		writeFileSync(join(dir, 'Base.sol'), 'library Base{function f()internal pure returns(uint){return 42;}}')
		writeFileSync(
			file,
			'import "' + name + '/L.sol";contract A{function f() external pure returns(uint){return L.f();}}',
		)
		const c = foundry ? Compiler.fromFoundryRoot(root) : Compiler.fromHardhatRoot(root)
		const address = '39'.repeat(20),
			opts = { solcSettings: { libraries: { [lib]: { L: '0x' + address } } }, buildInfoEnabled: true }
		for (const out of [c.compileProject(opts), c.compileContract('A', opts), c.compileFiles([file], opts)]) {
			assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.errors))
			assert.ok(out.artifacts[file].contracts.A.creationBytecode.hex.includes(address))
		}
		assert.ok(c.compileContract('L').artifact.contracts.L)
		const other = join(parent, 'packages', 'Other.sol')
		writeFileSync(other, 'contract Other{}')
		symlinkSync(other, join(dir, 'Outside.sol'))
		for (const path of [name + '/Outside.sol', other]) {
			writeFileSync(file, 'import "' + path + '";contract A is Other{}')
			assert.ok(c.compileProject().hasCompilerErrors(), path)
			assert.throws(() => c.compileContract('Other'), /No contract found/)
		}
	}
})

test('absolute aliases preserve longer remappings and contextual overrides', {
	skip: process.platform === 'win32',
}, (t) => {
	const root = workspace(t),
		dir = join(root, 'contracts'),
		file = join(dir, 'A.sol'),
		base = join(dir, 'sub/B.sol'),
		override = join(dir, 'special/B.sol')
	for (const sub of ['sub', 'special']) mkdirSync(join(dir, sub), { recursive: true })
	writeFileSync(base, 'contract B{function base() public pure returns(uint){return 1;}}')
	writeFileSync(override, 'contract B{function special() public pure returns(uint){return 2;}}')
	writeFileSync(
		file,
		'import {B as First} from "' + base + '";import {B as Second} from "pkg/sub/B.sol";contract A is First, Second {}',
	)
	const c = Compiler.fromHardhatRoot(root)
	for (const rule of [
		'pkg/sub/=contracts/special/',
		'contracts/:pkg/sub/=contracts/special/',
		dir + '/:pkg/sub/=' + dir + '/special/',
	]) {
		const opts = { remappings: ['pkg/=' + dir + '/', rule] }
		for (const out of [
			c.compileFiles([file, base, override], opts),
			c.compileProject(opts),
			c.compileContract('A', opts),
		]) {
			assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.errors))
			assert.deepEqual(out.artifacts[file].contracts.A.abi.map((x) => x.name).sort(), ['base', 'special'])
		}
	}
})

test('project-root remapping contexts take priority over longer global prefixes', {
	skip: process.platform === 'win32',
}, (t) => {
	const root = workspace(t),
		dir = join(root, 'contracts'),
		entry = join(dir, 'A.sol'),
		lib = join(dir, 'local/sub/B.sol')
	mkdirSync(join(dir, 'local/sub'), { recursive: true })
	writeFileSync(lib, 'contract B {}')
	writeFileSync(entry, 'import "pkg/sub/B.sol";contract A is B{}')
	const c = Compiler.fromHardhatRoot(root)
	for (const context of [root, root + '/']) {
		const rule = context + ':pkg/=contracts/local/',
			fallback = 'pkg/sub/=contracts/missing/'
		for (const remappings of [
			[rule, fallback],
			[fallback, rule],
		]) {
			const opts = { solcSettings: { remappings } }
			assert.ok(c.compileFiles([entry, lib], opts).artifacts[entry].contracts.A)
			assert.ok(c.compileProject(opts).artifacts[entry].contracts.A)
		}
	}
})

test('contract gas snapshots retain empty categories and reject malformed compiler fields', () => {
	const { Contract } = require('..'),
		creation = { codeDepositCost: '1', executionCost: '2', totalCost: '3' }
	const evm = { gasEstimates: { creation, external: { 'f()': '10' } } }
	const contract = Contract.fromSolcContractOutput('A', { abi: [], evm })
	assert.deepEqual(contract.gasEstimates.internal, {})
	assert.deepEqual(contract.toJson().gasEstimates, { ...evm.gasEstimates, internal: {} })
	assert.equal(evm.gasEstimates.internal, undefined)
	const opts = {
		solcSettings: { outputSelection: { '*': { '*': ['evm.gasEstimates', 'evm.bytecode.functionDebugData'] } } },
	}
	const live = new Compiler({ cacheEnabled: false }).compileSource('contract A{function f() external{}}', opts).artifact
		.contracts.A
	assert.deepEqual(live.gasEstimates.internal, {})
	assert.ok(live.gasEstimates.external['f()'])
	for (const raw of [
		{ storageLayout: { storage: [{}] } },
		{ ir: 3 },
		{ ewasm: {} },
		{ abi: [{ type: 'event', name: 'Foo', inputs: [] }] },
	])
		assert.throws(() => Contract.fromSolcContractOutput('A', raw), /Failed to parse contract JSON/)
	for (const field of [
		{ gasEstimates: { creation, internal: null } },
		{ gasEstimates: { creation: { totalCost: '3' } } },
		...[[], { f: { entryPoint: 'bad' } }, 'bad'].map((functionDebugData) => ({
			bytecode: { object: '00', functionDebugData },
		})),
	])
		assert.throws(() => Contract.fromSolcContractOutput('A', { abi: [], evm: field }), /Failed to parse contract JSON/)
	for (const param of [{ name: 'x' }, { type: 'tuple', components: [{ name: 'x' }] }])
		assert.throws(
			() =>
				Contract.fromSolcContractOutput('A', {
					abi: [{ type: 'function', name: 'f', inputs: [param], outputs: [], stateMutability: 'pure' }],
				}),
			/Failed to parse contract JSON/,
		)
})

test('directory remappings use trailing slashes and file remappings keep exact names', (t) => {
	const root = workspace(t)
	const sources = { 'A.sol': 'import "lib/B.sol"; contract A is B {}', 'lib/B.sol': 'contract B {}' }
	for (const remapping of ['lib/=lib', 'lib=lib', 'lib/=lib/', 'lib/B.sol=lib/B.sol']) {
		const remappings = [remapping]
		const c = Compiler.fromRoot(root, { cacheEnabled: false, solcSettings: { remappings } })
		for (const opts of [{}, { solcSettings: { metadata: { bytecodeHash: 'none' } } }]) {
			const out = c.compileSources(sources, opts)
			assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.errors))
			assert.ok(out.artifacts['A.sol'].contracts.A)
		}
		assert.deepEqual(remappings, [remapping])
	}
	mkdirSync(join(root, 'src'))
	mkdirSync(join(root, 'lib/pkg/src'), { recursive: true })
	mkdirSync(join(root, 'lib/preferred'))
	writeFileSync(join(root, 'src/A.sol'), 'import "pkg/B.sol"; contract A is B {}')
	writeFileSync(join(root, 'lib/pkg/src/B.sol'), 'contract Wrong {}')
	writeFileSync(join(root, 'lib/preferred/B.sol'), 'contract B {}')
	writeFileSync(join(root, 'foundry.toml'), '[profile.default]\nremappings=["pkg=lib/preferred"]\n')
	assert.ok(Compiler.fromFoundryRoot(root).compileContract('A').artifact.contracts.A)
	rmSync(join(root, 'foundry.toml'))
	writeFileSync(join(root, 'remappings.txt'), 'pkg/=lib/preferred\n')
	assert.ok(Compiler.fromFoundryRoot(root).compileProject().artifacts[join(root, 'src/A.sol')].contracts.A)
})

test('Hardhat CBOR settings override constructor defaults and yield to per-call overrides', (t) => {
	for (const appendCBOR of [true, false]) {
		const root = workspace(t),
			dir = join(root, 'artifacts/build-info')
		mkdirSync(dir, { recursive: true })
		mkdirSync(join(root, 'contracts'))
		writeFileSync(join(root, 'contracts/A.sol'), 'contract A {}')
		const metadata = { bytecodeHash: 'none', appendCBOR }
		writeFileSync(join(dir, 'input.json'), JSON.stringify({ solcVersion: '0.8.30', input: { settings: { metadata } } }))
		const override = { metadata: { cborMetadata: !appendCBOR } }
		const compiler = Compiler.fromHardhatRoot(root, { solcSettings: override, buildInfoEnabled: true })
		for (const [opts, expected] of [
			[{}, appendCBOR],
			[{ solcSettings: override }, !appendCBOR],
		]) {
			assert.ok(compiler.compileProject(opts).artifact.contracts.A)
			const file = join(
				dir,
				readdirSync(dir).find((n) => n.startsWith('tevm-')),
			)
			assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).input.settings.metadata, {
				...metadata,
				appendCBOR: expected,
			})
			rmSync(file)
		}
	}
})

test('absolute import prefixes keep disk names distinct from bare imports', {
	skip: process.platform === 'win32',
}, (t) => {
	const root = workspace(t),
		dir = join(root, 'contracts'),
		file = join(dir, 'A.sol'),
		lib = join(root, 'generated/contracts/B.sol')
	mkdirSync(join(root, 'generated/contracts'), { recursive: true })
	mkdirSync(dir)
	writeFileSync(lib, 'contract B {function chosen() external pure returns(uint){return 1;}}')
	writeFileSync(join(dir, 'B.sol'), 'contract B {function wrong() external pure returns(uint){return 0;}}')
	const compiler = Compiler.fromHardhatRoot(root)
	for (const [name, remappings] of [
		['./B.sol', [root + '/=' + root + '/generated/']],
		[root + '/pkg/B.sol', [root + ':pkg/=' + dir + '/', root + '/pkg/=' + root + '/generated/contracts/']],
	]) {
		writeFileSync(file, 'import "' + name + '";contract A is B {}')
		for (const opts of [{ remappings }, { solcSettings: { remappings, metadata: {} } }]) {
			for (const out of [
				compiler.compileFiles([file, lib], opts),
				compiler.compileProject(opts),
				compiler.compileContract('A', opts),
			]) {
				assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.errors))
				assert.deepEqual(
					out.artifacts[file].contracts.A.abi.map((x) => x.name),
					['chosen'],
				)
			}
		}
	}
})

test('Foundry root contexts do not apply in a sibling source tree', { skip: process.platform === 'win32' }, (t) => {
	const base = workspace(t),
		root = join(base, 'app'),
		src = join(base, 'external'),
		entry = join(src, 'A.sol')
	for (const dir of [root, join(src, 'right'), join(src, 'wrong')]) mkdirSync(dir, { recursive: true })
	writeFileSync(join(root, 'foundry.toml'), '[profile.default]\nsrc="../external"\n')
	writeFileSync(entry, 'import "pkg/B.sol"; contract A is B {}')
	writeFileSync(join(src, 'right/B.sol'), 'contract B {}')
	writeFileSync(join(src, 'wrong/B.sol'), 'contract Wrong {}')
	const c = Compiler.fromFoundryRoot(root)
	const opts = { solcSettings: { remappings: [root + ':pkg/=' + src + '/wrong/', 'pkg/=' + src + '/right/'] } }
	for (const out of [c.compileProject(opts), c.compileContract('A', opts)]) {
		assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.errors))
		assert.ok(out.artifacts[entry].contracts.A)
	}
})

test('generated file aliases retain exact uppercase and extensionless names', {
	skip: process.platform === 'win32',
}, (t) => {
	for (const tail of ['.SOL', '.inc', '']) {
		const root = workspace(t),
			dir = join(root, 'contracts'),
			file = join(dir, 'A.sol'),
			lib = join(dir, 'B' + tail)
		mkdirSync(dir)
		writeFileSync(lib, 'contract B {}')
		writeFileSync(file, 'import "' + lib + '";contract A is B {}')
		const c = Compiler.fromHardhatRoot(root)
		for (const out of [
			c.compileFiles([file, lib], { language: 'solidity' }),
			...(tail === '.SOL' ? [c.compileProject(), c.compileContract('A')] : []),
		]) {
			assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.errors))
			assert.ok(out.artifacts[file].contracts.A)
		}
	}
})

test('imported compiler metadata and ABI entries follow the standard JSON schema', () => {
	const { Contract } = require('..')
	const fn = { type: 'function', name: 'f', inputs: [], outputs: [] }
	for (const raw of [
		...[42, {}, '{bad', '{}', 'true', '[]', '{"compiler":{"version":"0.8.30"}}'].map((metadata) => ({ metadata })),
		{ storageLayout: { types: {} } },
		{ evm: { bytecode: {} } },
		{ abi: [{ type: 'error', name: 'E' }] },
		{ abi: [{ ...fn, inputs: undefined }] },
		{ abi: [{ ...fn, outputs: undefined }] },
		{ abi: [{ ...fn, inputs: [{ type: 'uint256', indexed: true }] }] },
	])
		assert.throws(() => Contract.fromSolcContractOutput('A', raw), /Failed to parse contract JSON/)
	const abi = [fn, { type: 'event', name: 'E', inputs: [{ type: 'uint256' }], anonymous: false }]
	const c = Contract.fromSolcContractOutput('A', { abi, metadata: '' })
	assert.equal(c.metadata, null)
	assert.equal(c.abi[0].stateMutability, 'nonpayable')
	assert.deepEqual(c.abi[1].inputs, [{ type: 'uint256', name: '', indexed: false }])
	assert.deepEqual(abi[1].inputs, [{ type: 'uint256' }])
	assert.equal(fn.stateMutability, undefined)
	const input = {
		language: 'Solidity',
		sources: { 'A.sol': { content: 'contract A {event E(uint256 indexed n);function f(uint256) external {}}' } },
		settings: {
			outputSelection: { '*': { '*': ['abi', 'metadata', 'storageLayout', 'evm.bytecode', 'evm.deployedBytecode'] } },
		},
	}
	const raw = JSON.parse(
		require('node:child_process').execFileSync('solc', ['--standard-json'], {
			input: JSON.stringify(input),
			encoding: 'utf8',
		}),
	).contracts['A.sol'].A
	const imported = Contract.fromSolcContractOutput('A', raw)
	assert.equal(imported.metadata, raw.metadata)
	assert.deepEqual(imported.abi, raw.abi)
})

test('external inventories and absolute prefixes preserve bare imports and relative settings', {
	skip: process.platform === 'win32',
}, (t) => {
	for (const external of [false, true]) {
		const base = workspace(t),
			root = join(base, 'app'),
			src = join(root, 'src'),
			file = join(src, 'A.sol'),
			b = join(src, 'B.sol'),
			dep = join(src, 'C.sol')
		mkdirSync(src, { recursive: true })
		if (external) {
			mkdirSync(join(base, 'shared-tests'))
			writeFileSync(join(base, 'shared-tests/T.sol'), 'contract T {}')
			writeFileSync(join(root, 'foundry.toml'), '[profile.default]\nsrc="src"\ntest="../shared-tests"\n')
		}
		const c = Compiler.fromFoundryRoot(root)
		const remappings = external ? [] : [root + '/generated/=' + root + '/vendor/']
		writeFileSync(b, 'contract B {}')
		writeFileSync(dep, 'import {B} from "./B.sol";contract C{function take(B) internal pure{}}')
		writeFileSync(
			file,
			'import {B} from "./B.sol"; import {C} from "src/C.sol";contract A is C {function run(B b) external pure {take(b);}}',
		)
		for (const out of [
			c.compileFiles([file], { remappings }),
			c.compileFiles([file, b, dep], { remappings }),
			c.compileProject({ remappings }),
			c.compileContract('A', { remappings }),
		]) {
			assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.errors))
			assert.ok(out.artifacts[file].contracts.A)
		}
		writeFileSync(
			file,
			'library L{function f() external pure returns(uint){return 1;}} contract A{function g()external pure returns(uint){return L.f();}}',
		)
		const address = '12'.repeat(20)
		const solcSettings = {
			remappings,
			libraries: { 'src/A.sol': { L: '0x' + address } },
			outputSelection: { 'src/A.sol': { A: ['abi', 'evm.bytecode.object', 'evm.bytecode.linkReferences'] } },
		}
		for (const out of [
			c.compileFiles([file], { solcSettings }),
			c.compileProject({ solcSettings }),
			c.compileContract('A', { solcSettings }),
		]) {
			const contract = out.artifacts[file].contracts.A
			assert.equal(contract.abi[0].name, 'g')
			assert.ok(contract.creationBytecode.hex.includes(address))
		}
		for (const name of ['chosen', 'fallback']) {
			mkdirSync(join(root, name))
			writeFileSync(
				join(root, name, 'D.sol'),
				'contract D {function ' + (name === 'chosen' ? 'right' : 'wrong') + '() external{}}',
			)
		}
		writeFileSync(file, 'import "pkg/D.sol";contract A is D {}')
		const opts = { remappings: ['src/:pkg/=chosen/', 'pkg/=fallback/', ...remappings] }
		for (const out of [c.compileFiles([file], opts), c.compileProject(opts), c.compileContract('A', opts)]) {
			assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.errors))
			assert.equal(out.artifacts[file].contracts.A.abi[0].name, 'right')
		}
	}
})

test('root contexts do not leak through the project import callback', { skip: process.platform === 'win32' }, (t) => {
	const base = workspace(t),
		root = join(base, 'app'),
		ext = join(base, 'outside'),
		file = join(root, 'contracts/A.sol'),
		dep = join(ext, 'B.sol')
	for (const dir of [join(root, 'contracts'), join(ext, 'right'), join(ext, 'wrong')])
		mkdirSync(dir, { recursive: true })
	writeFileSync(file, 'import "' + dep + '"; contract A is B{}')
	writeFileSync(dep, 'import "pkg/C.sol"; contract B is C{}')
	for (const method of ['right', 'wrong'])
		writeFileSync(join(ext, method, 'C.sol'), 'contract C{function ' + method + '() external{}}')
	const c = Compiler.fromHardhatRoot(root, { allowPaths: [ext] })
	const opts = { remappings: [root + ':pkg/=' + ext + '/wrong/', 'pkg/=' + ext + '/right/'] }
	for (const out of [
		c.compileFiles([file], opts),
		c.compileFiles([file, dep], opts),
		c.compileProject(opts),
		c.compileContract('A', opts),
	]) {
		assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.errors))
		assert.equal(out.artifacts[file].contracts.A.abi[0].name, 'right')
	}
})

test('user remappings stay distinct from generated exact aliases', () => {
	const c = new Compiler({ cacheEnabled: false })
	const sources = {
		'A.sol': 'import "/repo/libv2/C.sol";contract A is C {}',
		lib: 'contract Stub {}',
		'/repo/libv2/C.sol': 'contract C {}',
	}
	for (const extra of [{}, { metadata: {} }]) {
		const out = c.compileSources(sources, {
			solcSettings: { remappings: ['/repo/lib=lib'], ...extra },
			language: 'solidity',
		})
		assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.errors))
	}
	for (const rule of ['broken', 'ctx:=value', 'pkg/=', ' =vendor']) {
		const opts = { remappings: [rule] }
		assert.throws(() => new Compiler(opts), /Invalid remapping/)
		assert.throws(() => c.compileSource('contract A{}', opts), /Invalid remapping/)
	}
})

test('Hardhat file selections from an earlier build do not hide new direct inputs', (t) => {
	const root = workspace(t)
	const dir = join(root, 'artifacts/build-info')
	mkdirSync(dir, { recursive: true })
	mkdirSync(join(root, 'contracts'))
	const old = 'contracts/Counter.sol'
	const fresh = join(root, 'contracts/New.sol')
	writeFileSync(join(root, old), 'contract Counter {}')
	writeFileSync(fresh, 'contract New {}')
	const optimizer = { enabled: true, runs: 123 }
	const info = join(dir, 'old.json')
	const record = (outputSelection) =>
		writeFileSync(
			info,
			JSON.stringify({
				solcVersion: '0.8.30',
				input: { settings: { optimizer, outputSelection } },
			}),
		)
	record({ [old]: { '*': ['abi'] } })
	const c = Compiler.fromHardhatRoot(root)
	const source = 'import "contracts/Counter.sol"; contract Inline is Counter {}'
	assert.ok(c.compileSource(source).artifact.contracts.Inline.creationBytecode.hex)
	assert.ok(c.compileSources({ 'Virtual.sol': 'contract V {}' }).artifact.contracts.V.creationBytecode.hex)
	assert.ok(c.compileFiles([fresh]).artifact.contracts.New.creationBytecode.hex)
	assert.equal(c.compileFiles([join(root, old)]).artifact.contracts.Counter.creationBytecode, null)
	const outputSelection = { '*': { '*': ['metadata'] } }
	const metadata = Compiler.fromHardhatRoot(root, { solcSettings: { outputSelection } }).compileSource(source).artifact
		.contracts.Inline.metadata
	assert.equal(JSON.parse(metadata).settings.optimizer.runs, 123)
	const explicit = c.compileSource(source, { solcSettings: { outputSelection: { [old]: { '*': ['abi'] } } } })
	assert.deepEqual(Object.keys(explicit.artifact.contracts), [])
	record({ '*': { '*': ['abi'] } })
	assert.equal(Compiler.fromHardhatRoot(root).compileSource(source).artifact.contracts.Inline.creationBytecode, null)
})

test('an oversized optional Hardhat record cannot block rebuilding', (t) => {
	const root = workspace(t),
		dir = join(root, 'artifacts/build-info'),
		info = join(dir, 'partial.json')
	mkdirSync(dir, { recursive: true })
	mkdirSync(join(root, 'contracts'))
	writeFileSync(join(root, 'contracts/A.sol'), 'contract A{}')
	writeFileSync(info, '{')
	require('node:fs').truncateSync(info, 128 * 1024 * 1024 + 1)
	const c = Compiler.fromHardhatRoot(root, { solcVersion: '0.8.30' })
	assert.ok(c.compileProject().artifact.contracts.A)
})

test('sparse deployed output keeps immutable offsets and malformed ABI entries are rejected', () => {
	const { Contract } = require('..')
	const immutableReferences = { 3: [{ start: 7, length: 32 }] }
	const c = Contract.fromSolcContractOutput('A', { evm: { deployedBytecode: { immutableReferences } } })
	assert.equal(c.deployedBytecode, null)
	assert.deepEqual(c.immutableReferences, immutableReferences)
	const fn = { type: 'function', name: 'f', inputs: [], outputs: [] }
	for (const type of ['receive', 'fallback', 'constructor']) {
		const item = type === 'constructor' ? { type, inputs: [] } : { type }
		assert.throws(() => Contract.fromSolcContractOutput('A', { abi: [item, item] }), /Failed to parse/)
	}
	const components = [{ type: 'uint256' }]
	for (const fields of [
		{ inputs: [{ type: 'uint256', components }] },
		{ inputs: [{ type: 'address payable' }] },
		{ payable: 'false' },
		{ payable: true, constant: true },
	]) {
		assert.throws(() => Contract.fromSolcContractOutput('A', { abi: [{ ...fn, ...fields }] }), /Failed to parse/)
	}
	for (const components of [null, undefined]) {
		assert.throws(
			() =>
				Contract.fromSolcContractOutput('A', {
					abi: [{ ...fn, inputs: [{ name: 'x', type: 'uint256', components }] }],
				}),
			/Failed to parse/,
		)
	}
	const empty = { ...fn, inputs: [{ name: 'x', type: 'uint256', components: [] }] }
	assert.deepEqual(Contract.fromSolcContractOutput('A', { abi: [empty] }).abi[0].inputs, [
		{ name: 'x', type: 'uint256' },
	])
	const valid = { ...fn, inputs: [{ type: 'tuple[][2]', components }] }
	assert.equal(Contract.fromSolcContractOutput('A', { abi: [valid] }).abi[0].inputs[0].components[0].type, 'uint256')
	const metadata = JSON.stringify({
		compiler: { version: '0.8.30' },
		language: 'Solidity',
		version: 1,
		output: { abi: [] },
		settings: { optimizer: {} },
		sources: { 'A.sol': {} },
	})
	assert.throws(() => Contract.fromSolcContractOutput('A', { metadata }), /Failed to parse/)
})

test('absolute inventories preserve include-only imports below the input directory', {
	skip: process.platform === 'win32',
}, (t) => {
	const dir = workspace(t),
		root = join(dir, 'app'),
		file = join(root, 'src/A.sol')
	for (const path of ['app/src', 'app/vendor/src', 'tests']) mkdirSync(join(dir, path), { recursive: true })
	writeFileSync(join(root, 'foundry.toml'), '[profile.default]\ninclude_paths=["vendor"]\ntest="../tests"\n')
	writeFileSync(join(dir, 'tests/T.sol'), 'contract T {}')
	writeFileSync(file, 'import "src/Dep.sol";contract A is Dep{}')
	writeFileSync(join(root, 'vendor/src/Dep.sol'), 'contract Dep{function found() external{}}')
	const c = Compiler.fromFoundryRoot(root)
	for (const out of [
		c.compileProject(),
		c.compileContract('A'),
		c.compileFiles([file], { remappings: [root + '/unused/=' + root + '/src/'] }),
	]) {
		assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.errors))
		assert.equal(out.artifacts[file].contracts.A.abi[0].name, 'found')
	}
})

test('local callback dependencies retain their root context with allowed siblings', {
	skip: process.platform === 'win32',
}, (t) => {
	const base = workspace(t),
		root = join(base, 'app'),
		file = join(root, 'contracts/A.sol'),
		outside = join(base, 'outside')
	for (const path of ['contracts', 'vendor', 'right', 'wrong']) mkdirSync(join(root, path), { recursive: true })
	mkdirSync(outside)
	writeFileSync(file, 'import "vendor/B.sol";contract A is B {}')
	writeFileSync(join(root, 'vendor/B.sol'), 'import "pkg/C.sol";contract B is C {}')
	for (const name of ['right', 'wrong'])
		writeFileSync(join(root, name, 'C.sol'), 'contract C{function ' + name + '() external{}}')
	const c = Compiler.fromHardhatRoot(root, { allowPaths: [outside] })
	const opts = { remappings: [root + '/:pkg/=right/', 'pkg/=wrong/'] }
	for (const out of [c.compileProject(opts), c.compileContract('A', opts), c.compileFiles([file], opts)]) {
		assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.errors))
		assert.equal(out.artifacts[file].contracts.A.abi[0].name, 'right')
	}
})

test('absolute inventories translate physical settings through source directory links', {
	skip: process.platform === 'win32',
}, (t) => {
	const dir = workspace(t),
		root = join(dir, 'app'),
		file = join(root, 'shared/A.sol')
	for (const path of ['app/src', 'app/shared', 'tests']) mkdirSync(join(dir, path), { recursive: true })
	require('node:fs').symlinkSync(join(root, 'shared'), join(root, 'src/link'))
	writeFileSync(join(root, 'foundry.toml'), '[profile.default]\ntest="../tests"\n')
	writeFileSync(join(dir, 'tests/T.sol'), 'contract T {}')
	writeFileSync(
		file,
		'library L{function f() external pure returns(uint){return 1;}} contract A{function g()external pure returns(uint){return L.f();}}',
	)
	const address = '12'.repeat(20)
	const c = Compiler.fromFoundryRoot(root)
	const opts = {
		solcSettings: {
			libraries: { [file]: { L: '0x' + address } },
			outputSelection: { [file]: { A: ['abi', 'evm.bytecode.object'] } },
		},
	}
	for (const out of [c.compileProject(opts), c.compileContract('A', opts)]) {
		assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.errors))
		const contract = Object.values(out.artifacts).find((x) => x.contracts.A)?.contracts.A
		assert.equal(contract?.abi[0].name, 'g')
		assert.ok(contract.creationBytecode.hex.includes(address))
	}
})

test('inherited absolute Hardhat selections match canonical disk inputs through links', {
	skip: process.platform === 'win32',
}, (t) => {
	const dir = workspace(t),
		root = join(dir, 'app'),
		alias = join(dir, 'link'),
		file = join(root, 'contracts/A.sol')
	mkdirSync(join(root, 'contracts'), { recursive: true })
	mkdirSync(join(root, 'artifacts/build-info'), { recursive: true })
	require('node:fs').symlinkSync(root, alias)
	writeFileSync(file, 'contract A {}')
	const outputSelection = { [join(alias, 'contracts/A.sol')]: { '*': ['abi'] } }
	writeFileSync(
		join(root, 'artifacts/build-info/old.json'),
		JSON.stringify({ solcVersion: '0.8.30', input: { settings: { outputSelection } } }),
	)
	const c = Compiler.fromHardhatRoot(root)
	assert.equal(c.compileFiles([file]).artifact.contracts.A.creationBytecode, null)
})

test('absolute imported contract selections retain project-relative selectors', {
	skip: process.platform === 'win32',
}, (t) => {
	const dir = workspace(t),
		root = join(dir, 'app'),
		outside = join(dir, 'out')
	for (const p of [outside, join(root, 'contracts'), join(root, 'vendor')]) mkdirSync(p, { recursive: true })
	writeFileSync(join(root, 'contracts/A.sol'), 'import "../vendor/B.sol";contract A is B{}')
	writeFileSync(join(root, 'vendor/B.sol'), 'contract B{}')
	const c = Compiler.fromHardhatRoot(root, { allowPaths: [outside] })
	const opts = {
		remappings: [root + '/:pkg/=vendor/'],
		solcSettings: { outputSelection: { 'vendor/B.sol': { B: ['abi'] } } },
	}
	assert.deepEqual(c.compileContract('B', opts).artifact.contracts.B.abi, [])
})

test('null compiler options are omitted and nested remappings are validated', () => {
	const compiler = new Compiler(null)
	assert.ok(compiler.compileSource('contract A{}', null).artifact.contracts.A)
	assert.ok(new Ast(null).fromSource('contract A{}', null))
	assert.throws(() => new Compiler(42), /options must be an object/)
	assert.throws(() => new Ast(false), /options must be an object/)
	assert.throws(() => new Compiler({ solcSettings: { remappings: null } }), /remapping array/)
	assert.throws(() => compiler.compileSource('contract C{}', false), /options must be an object/)
	for (const rule of ['pkg/=', 'broken', 'ctx:=right']) {
		const opts = { solcSettings: { remappings: [rule] } }
		assert.throws(() => new Compiler(opts), /Invalid remapping/)
		assert.throws(() => compiler.compileSource('contract A{}', opts), /Invalid remapping/)
	}
})

test('a local import alias cannot capture a longer include-only name', { skip: process.platform === 'win32' }, (t) => {
	const root = workspace(t),
		file = join(root, 'contracts/A.sol')
	for (const path of ['contracts', 'include/contracts']) mkdirSync(join(root, path), { recursive: true })
	writeFileSync(file, 'import "contracts/T.sol";import "contracts/T.solExtra.sol";contract A is T, Extra{}')
	writeFileSync(join(root, 'contracts/T.sol'), 'contract T{function first()external{}}')
	writeFileSync(join(root, 'include/contracts/T.solExtra.sol'), 'contract Extra{function last()external{}}')
	const c = Compiler.fromHardhatRoot(root, { includePaths: ['include'] })
	const opts = { remappings: [root + '/unused/=' + root + '/contracts/'] }
	for (const out of [c.compileFiles([file], opts), c.compileProject(opts), c.compileContract('A', opts)]) {
		assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.errors))
		assert.deepEqual(
			out.artifacts[file].contracts.A.abi.map((x) => x.name),
			['first', 'last'],
		)
	}
})

test('raw solc library ABI round trips qualified enum types and arrays', () => {
	const { Contract } = require('..')
	const output = new Compiler({ cacheEnabled: false }).compileSource(
		'library L { enum Side { Buy, Sell } function quote(Side s) external pure returns(Side){return s;} function array(Side[] calldata s) external pure returns(Side[] memory){return s;} }',
	)
	assert.equal(output.hasCompilerErrors(), false, JSON.stringify(output.errors))
	const raw = Object.values(output.artifactsJson.contracts)[0].L
	const abi = Contract.fromSolcContractOutput('L', raw).abi
	assert.deepEqual(
		abi.map((x) => [x.inputs[0].type, x.outputs[0].type]),
		[
			['L.Side[]', 'L.Side[]'],
			['L.Side', 'L.Side'],
		],
	)
	for (const type of ['L..Side', 'A.B.Side', 'L.123', 'L.Side storage']) {
		const item = { ...raw.abi[0], inputs: [{ name: 's', type }] }
		assert.throws(() => Contract.fromSolcContractOutput('L', { abi: [item] }), /Failed to parse/)
	}
})

test('a symlinked library search root keeps the external importer context', {
	skip: process.platform === 'win32',
}, (t) => {
	const dir = workspace(t),
		root = join(dir, 'app'),
		shared = join(dir, 'shared'),
		dep = join(shared, 'B.sol'),
		file = join(root, 'contracts/A.sol')
	mkdirSync(join(root, 'contracts'), { recursive: true })
	mkdirSync(shared)
	require('node:fs').symlinkSync(shared, join(root, 'node_modules'))
	writeFileSync(file, 'import "' + dep + '";contract A is B{}')
	writeFileSync(dep, 'import "pkg/C.sol";contract B is C {}')
	for (const name of ['wrong', 'right']) {
		mkdirSync(join(shared, name))
		writeFileSync(join(shared, name, 'C.sol'), 'contract C{function ' + name + '() external{}}')
	}
	const c = Compiler.fromHardhatRoot(root)
	const opts = { remappings: [root + ':pkg/=' + shared + '/wrong/', 'pkg/=' + shared + '/right/'] }
	for (const out of [c.compileFiles([file], opts), c.compileProject(opts), c.compileContract('A', opts)]) {
		assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.errors))
		assert.equal(out.artifacts[file].contracts.A.abi[0].name, 'right')
	}
})

test('an imported package can link a local library in an absolute inventory', {
	skip: process.platform === 'win32',
}, (t) => {
	const root = workspace(t),
		address = '12'.repeat(20)
	for (const p of ['contracts', 'node_modules/pkg']) mkdirSync(join(root, p), { recursive: true })
	writeFileSync(join(root, 'contracts/A.sol'), 'import "pkg/B.sol";contract A is B {}')
	writeFileSync(
		join(root, 'node_modules/pkg/B.sol'),
		'import "contracts/L.sol";contract B{function g()external pure returns(uint){return L.f();}}',
	)
	writeFileSync(join(root, 'contracts/L.sol'), 'library L{function f()external pure returns(uint){return 1;}}')
	const c = Compiler.fromHardhatRoot(root)
	const opts = {
		remappings: [root + '/unused/=' + root + '/contracts/'],
		solcSettings: { libraries: { 'contracts/L.sol': { L: '0x' + address } } },
	}
	const result = c.compileContract('B', opts)
	assert.equal(result.hasCompilerErrors(), false, JSON.stringify(result.errors))
	assert.ok(result.artifact.contracts.B.creationBytecode.hex.includes(address))
})

test('virtual sources expose one path convention in artifact keys and diagnostics', (t) => {
	const root = workspace(t)
	for (const slashPaths of [true, false]) {
		const c = Compiler.fromRoot(root, { cacheEnabled: true, slashPaths })
		const out = c.compileSource('contract A {}')
		const file = out.artifact.sourcePath
		const dir = join(root, '.tevm', 'virtual-sources')
		assert.ok(file.startsWith(process.platform === 'win32' && slashPaths ? dir.replaceAll('\\', '/') : dir))
		assert.deepEqual(Object.keys(out.artifacts), [file])
		assert.equal(readFileSync(file, 'utf8'), 'contract A {}')
		for (const d of out.diagnostics) if (d.sourceLocation) assert.equal(d.sourceLocation.file, file)
	}
})

test('relative Hardhat selectors resolve directory links for files and imports', {
	skip: process.platform === 'win32',
}, (t) => {
	const root = workspace(t),
		file = join(root, 'shared/A.sol'),
		entry = join(root, 'Entry.sol')
	mkdirSync(join(root, 'shared'))
	mkdirSync(join(root, 'artifacts/build-info'), { recursive: true })
	require('node:fs').symlinkSync('shared', join(root, 'contracts'))
	writeFileSync(file, 'contract A{}')
	writeFileSync(entry, 'import "./shared/A.sol";contract Entry is A{}')
	const outputSelection = { 'contracts/A.sol': { '*': ['abi'] } }
	writeFileSync(
		join(root, 'artifacts/build-info/old.json'),
		JSON.stringify({ solcVersion: '0.8.30', input: { settings: { outputSelection } } }),
	)
	const c = Compiler.fromHardhatRoot(root)
	for (const out of [c.compileFiles([file]), c.compileFiles([entry], { solcSettings: { outputSelection } })]) {
		assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.errors))
		const contract = out.artifacts[file].contracts.A
		assert.deepEqual(contract.abi, [])
		assert.equal(contract.creationBytecode, null)
	}
})

// Match Foundry 0.19.5. solc hashes "<source unit>:<library>" into each
// placeholder, so its name must agree with the link reference.
test('library relocations and AST paths agree with the names of each build kind', (t) => {
	const root = workspace(t),
		a = join(root, 'contracts/A.sol'),
		l = join(root, 'contracts/L.sol')
	mkdirSync(join(root, 'contracts'))
	writeFileSync(l, 'library L { function f() external pure returns(uint){return 1;} }')
	writeFileSync(a, 'import "./L.sol";contract A{function f()external pure returns(uint){return L.f();}}')
	const opts = { slashPaths: false, cacheEnabled: false }
	const placeholders = (out, unit) => {
		assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.errors))
		const raw = out.artifactsJson
		assert.deepEqual(Object.keys(raw.contracts).sort(), [a, l])
		assert.equal(out.artifacts[a].contracts.A.creationBytecode, null)
		const { ast } = raw.sources[a]
		const directive = ast.nodes.find((node) => node.nodeType === 'ImportDirective')
		assert.deepEqual([ast.absolutePath, directive.absolutePath], [unit(a), unit(l)])
		assert.equal(directive.file, './L.sol')
		return ['bytecode', 'deployedBytecode'].map((kind) => {
			const code = raw.contracts[a].A.evm[kind]
			assert.deepEqual(Object.keys(code.linkReferences), [unit(l)])
			const [{ start, length }] = code.linkReferences[unit(l)].L
			return code.object.slice(start * 2, (start + length) * 2)
		})
	}
	const relative = (file) => file.slice(root.length + 1).replaceAll('\\', '/')
	const c = Compiler.fromHardhatRoot(root, opts)
	const project = placeholders(c.compileProject(), relative)
	const files = placeholders(c.compileFiles([a, l]), (file) => file)
	// Without a project layout solc itself receives the absolute names.
	const plain = placeholders(Compiler.fromRoot(root, opts).compileFiles([a, l]), (file) => file)
	assert.match(plain[0], /^__\$[\da-f]{34}\$__$/)
	assert.deepEqual(files, plain)
	// Neither name depends on the other selected outputs.
	writeFileSync(
		a,
		'import "./L.sol";contract A{struct S{uint v;} S s;function f()external view returns(uint){return L.f()+s.v;}}',
	)
	const select = (...fields) => ({ solcSettings: { outputSelection: { '*': { '*': fields } } } })
	for (const [kind, unit] of [
		['compileFiles', (file) => file],
		['compileProject', relative],
	]) {
		const build = (fields) =>
			kind === 'compileFiles' ? c.compileFiles([a, l], select(...fields)) : c.compileProject(select(...fields))
		const { evm } = build(['evm.bytecode.object', 'evm.deployedBytecode.object']).artifactsJson.contracts[a].A
		const expected = (kind === 'compileFiles' ? files : project)[0]
		for (const code of [evm.bytecode, evm.deployedBytecode]) {
			assert.deepEqual(code.object.match(/__\$[\da-f]{34}\$__/g), [expected])
			assert.deepEqual(code.linkReferences, {})
		}
		const out = build(['storageLayout'])
		for (const layout of [out.artifacts[a].contracts.A.storageLayout, out.artifactsJson.contracts[a].A.storageLayout]) {
			const members = Object.values(layout.types).flatMap((type) => type.members ?? [])
			assert.deepEqual(
				[...layout.storage, ...members].map((slot) => slot.contract),
				[unit(a) + ':A', unit(a) + ':A'],
			)
		}
	}
	// Inline sources also keep the unit name that solc received.
	const inline = Compiler.fromRoot(root, { slashPaths: false }).compileSource(
		'library L { function f() external pure returns(uint){return 1;} } contract A { function f() external pure returns(uint){return L.f();} }',
	).artifactsJson
	const [file] = Object.keys(inline.contracts)
	assert.equal(relative(file), inline.sources[file].ast.absolutePath)
	assert.deepEqual(Object.keys(inline.contracts[file].A.evm.bytecode.linkReferences), [relative(file)])
	assert.notEqual(project[0], files[0])
})

test('releases before solc 0.6 publish ABIs without the replaced mutability flags', (t) => {
	const source =
		'contract A { uint public x; event E(uint a); constructor() public payable {} function() external payable {} function f() public pure {} }'
	for (const solcVersion of ['0.4.26', '0.5.17'].filter((v) => Compiler.isSolcVersionInstalled(v))) {
		const root = workspace(t),
			a = join(root, 'contracts', 'A.sol')
		mkdirSync(join(root, 'contracts'))
		writeFileSync(a, source)
		const compiler = Compiler.fromHardhatRoot(root, { solcVersion, cacheEnabled: false })
		for (const out of [compiler.compileSource(source), compiler.compileFiles([a]), compiler.compileProject()]) {
			const [{ abi }] = Object.values(Object.values(out.artifacts)[0].contracts)
			assert.deepEqual(
				abi.map((item) => [item.type, item.name, item.stateMutability]),
				[
					['constructor', undefined, 'payable'],
					['fallback', undefined, 'payable'],
					['function', 'f', 'pure'],
					['function', 'x', 'view'],
					['event', 'E', undefined],
				],
			)
			assert.ok(abi.every((item) => !('constant' in item) && !('payable' in item)))
			assert.deepEqual(Object.values(out.artifactsJson.contracts)[0].A.abi, abi)
		}
	}
})

test('solc 0.4.26 placeholders follow the published library names', {
	skip: !Compiler.isSolcVersionInstalled('0.4.26'),
}, (t) => {
	const root = workspace(t),
		a = join(root, 'contracts/A.sol'),
		l = join(root, 'contracts/L.sol')
	mkdirSync(join(root, 'contracts'))
	writeFileSync(l, 'library L { function f() external pure returns(uint){return 1;} }')
	writeFileSync(a, 'import "./L.sol";contract A{function f()external pure returns(uint){return L.f();}}')
	const c = Compiler.fromHardhatRoot(root, { solcVersion: '0.4.26', slashPaths: false, cacheEnabled: false })
	const label = (name) => ('__' + name.slice(0, 36)).padEnd(40, '_')
	for (const fields of [['evm.bytecode'], ['evm.bytecode.object']]) {
		const opts = { solcSettings: { outputSelection: { '*': { '*': fields } } } }
		for (const [out, name] of [
			[c.compileFiles([a, l], opts), l + ':L'],
			[c.compileProject(opts), 'contracts/L.sol:L'],
		]) {
			assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.errors))
			assert.deepEqual(out.artifactsJson.contracts[a].A.evm.bytecode.object.match(/__.{38}/g), [label(name)])
			assert.equal(out.artifacts[a].contracts.A.creationBytecode, null)
		}
	}
})

test('Windows publishes drive paths and accepts native paths in settings', {
	skip: process.platform !== 'win32',
}, (t) => {
	const dir = workspace(t),
		root = join(dir, 'app'),
		deps = join(dir, 'deps'),
		a = join(root, 'contracts', 'A.sol'),
		l = join(deps, 'L.sol')
	mkdirSync(join(root, 'contracts'), { recursive: true })
	mkdirSync(deps)
	const library = 'library L { function f() external pure returns(uint){return 1;} }'
	const body = '; contract A { uint x; function f() external pure returns(uint){return L.f();} }'
	writeFileSync(l, library)
	writeFileSync(a, 'import "' + l.replaceAll('\\', '/') + '"' + body)
	const outputSelection = { '*': { '*': ['evm.bytecode', 'storageLayout'], '': ['ast'] } }
	const options = { slashPaths: false, cacheEnabled: false, allowPaths: [deps], solcSettings: { outputSelection } }
	const project = Compiler.fromHardhatRoot(root, options)
	for (const out of [project.compileProject(), project.compileContract('A'), project.compileFiles([a])]) {
		assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.errors))
		const raw = out.artifactsJson
		assert.doesNotMatch(JSON.stringify(raw), /@drive/)
		assert.deepEqual(Object.keys(raw.contracts[a].A.evm.bytecode.linkReferences), [l])
		const directive = raw.sources[a].ast.nodes.find((node) => node.nodeType === 'ImportDirective')
		assert.equal(directive.absolutePath, l)
	}
	writeFileSync(l, 'library L {')
	const failed = project.compileProject()
	assert.equal(failed.hasCompilerErrors(), true)
	assert.doesNotMatch(JSON.stringify([failed.errors, failed.artifactsJson]), /@drive/)

	// Without a project layout, sources, settings and remappings share a name.
	writeFileSync(l, library)
	writeFileSync(a, 'import "pkg/L.sol"' + body)
	const address = '12'.repeat(20)
	const out = Compiler.fromRoot(root, { slashPaths: false, cacheEnabled: false }).compileFiles(['\\\\?\\' + a, l], {
		remappings: ['pkg/=' + deps + '\\'],
		solcSettings: {
			libraries: { [l]: { L: '0x' + address } },
			outputSelection: { [a]: { A: ['abi', 'evm.bytecode.object'] } },
		},
	})
	assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.errors))
	assert.deepEqual(Object.keys(out.artifactsJson.contracts), [a])
	assert.ok(out.artifacts[a].contracts.A.creationBytecode.hex.includes(address))
})

test('external inventory closures retain explicit files behind callback imports', (t) => {
	const dir = workspace(t),
		root = join(dir, 'app'),
		src = join(dir, 'contracts')
	mkdirSync(join(root, 'lib/shared'), { recursive: true })
	mkdirSync(src)
	writeFileSync(join(root, 'foundry.toml'), '[profile.default]\nsrc="../contracts"\n')
	writeFileSync(join(src, 'Main.sol'), 'import "lib/shared/Base.sol"; contract Main is Base {}')
	writeFileSync(join(root, 'lib/shared/Base.sol'), 'import "../../../contracts/I.sol"; contract Base is I {}')
	writeFileSync(join(src, 'I.sol'), 'contract I { function inherited() external {} }')
	const compiler = Compiler.fromFoundryRoot(root)
	const all = compiler.compileProject()
	assert.equal(all.hasCompilerErrors(), false, JSON.stringify(all.errors))
	writeFileSync(join(src, 'Bad.sol'), 'contract Bad is Missing{}')
	for (const name of ['Main', 'Base']) {
		const out = compiler.compileContract(name)
		assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.errors))
		assert.equal(out.artifact.contracts[name].abi[0].name, 'inherited')
	}
})

test('absolute aliases cannot turn missing imports into include path lookups', (t) => {
	const root = workspace(t),
		a = join(root, 'contracts/A.sol'),
		b = join(root, 'contracts/T.sol')
	for (const path of ['contracts', 'vendor/contracts']) mkdirSync(join(root, path), { recursive: true })
	const prefix = b.replaceAll('\\', '/')
	writeFileSync(a, 'import "' + prefix + '"; import "' + prefix + 'Extra.sol"; contract A is T, Extra{}')
	writeFileSync(b, 'contract T{}')
	writeFileSync(join(root, 'vendor/contracts/T.solExtra.sol'), 'contract Extra{}')
	const c = Compiler.fromHardhatRoot(root, { includePaths: ['vendor'] })
	for (const out of [c.compileFiles([a, b]), c.compileProject(), c.compileContract('A')]) {
		assert.equal(out.hasCompilerErrors(), true)
		assert.match(JSON.stringify(out.errors), /T.solExtra.sol/)
	}
})

test('absolute imports reach units that solc cannot read under that name', {
	skip: process.platform === 'win32',
}, (t) => {
	for (const solcVersion of ['0.6.12', '0.8.7', '0.8.30'].filter((v) => Compiler.isSolcVersionInstalled(v))) {
		for (const [layout, target, setup] of [
			['a supplied file', 'contracts/T.sol', () => {}],
			[
				'a linked package',
				'node_modules/pkg/T.sol',
				(root, dir) => {
					mkdirSync(join(root, 'node_modules'))
					mkdirSync(join(dir, 'pkg'))
					require('node:fs').symlinkSync(join(dir, 'pkg'), join(root, 'node_modules/pkg'))
				},
			],
		]) {
			const dir = workspace(t),
				root = join(dir, 'app'),
				a = join(root, 'contracts/A.sol')
			for (const path of ['contracts', 'vendor']) mkdirSync(join(root, path), { recursive: true })
			setup(root, dir)
			writeFileSync(join(root, target), 'contract T {}')
			writeFileSync(
				join(root, 'vendor/Dep.sol'),
				`import "${root}/${target}"; import "${root}/vendor/Late.sol"; contract Dep is T {}`,
			)
			// solc reaches this importer only after the first recovery.
			writeFileSync(join(root, 'vendor/Late.sol'), `import "${root}/${target}"; contract Late is T {}`)
			writeFileSync(a, `import "../${target}"; import "../vendor/Dep.sol"; contract A is Dep { T t; }`)
			const files = target.startsWith('contracts/') ? [a, join(root, target)] : [a]
			const c = Compiler.fromHardhatRoot(root, { solcVersion, cacheEnabled: false })
			for (const out of [c.compileProject(), c.compileFiles(files), c.compileContract('A')]) {
				assert.equal(out.hasCompilerErrors(), false, `${solcVersion} ${layout}: ${JSON.stringify(out.errors)}`)
				const units = Object.keys(out.artifactsJson.sources).filter((path) => path.endsWith('T.sol'))
				assert.deepEqual(units, [join(root, target)])
			}
		}
	}
})

test('import order does not decide whether a linked package is found', { skip: process.platform === 'win32' }, (t) => {
	const dir = workspace(t),
		root = join(dir, 'app')
	for (const path of ['contracts', 'node_modules']) mkdirSync(join(root, path), { recursive: true })
	mkdirSync(join(dir, 'pkg'))
	require('node:fs').symlinkSync(join(dir, 'pkg'), join(root, 'node_modules/pkg'))
	writeFileSync(join(dir, 'pkg/T.sol'), 'contract T {}')
	const imports = [`import "${root}/node_modules/pkg/T.sol";`, 'import "../node_modules/pkg/T.sol";']
	const c = Compiler.fromHardhatRoot(root, { cacheEnabled: false })
	for (const [a, b] of [imports, imports.toReversed()]) {
		writeFileSync(join(root, 'contracts/A.sol'), a + ' import "./B.sol"; contract A is B { T t; }')
		writeFileSync(join(root, 'contracts/B.sol'), b + ' contract B is T {}')
		const out = c.compileProject()
		assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.errors))
	}
	// The request supplies neither the library nor the file behind the link.
	mkdirSync(join(root, 'lib'))
	writeFileSync(join(root, 'lib/T.sol'), 'contract T {}')
	writeFileSync(join(dir, 'pkg/B.sol'), 'import "./T.sol"; contract B is T {}')
	for (const solcVersion of ['0.6.12', '0.8.30'].filter((v) => Compiler.isSolcVersionInstalled(v))) {
		const versioned = Compiler.fromHardhatRoot(root, { solcVersion, cacheEnabled: false })
		for (const [absolute, other] of [
			['lib/T.sol', '../lib/T.sol'],
			['node_modules/pkg/T.sol', '../node_modules/pkg/B.sol'],
		]) {
			writeFileSync(
				join(root, 'contracts/A.sol'),
				`import "${root}/${absolute}"; import "./B.sol"; contract A { T t; }`,
			)
			writeFileSync(join(root, 'contracts/B.sol'), `import "${other}";`)
			for (const out of [versioned.compileProject(), versioned.compileFiles([join(root, 'contracts/A.sol')])]) {
				assert.equal(out.hasCompilerErrors(), false, `${solcVersion} ${absolute}: ${JSON.stringify(out.errors)}`)
				const units = Object.keys(out.artifactsJson.sources).filter((path) => path.endsWith('T.sol'))
				assert.deepEqual(units, [join(root, absolute)])
			}
		}
	}
	// The include path finds this name. The project has no such file.
	writeFileSync(join(root, 'contracts/A.sol'), 'import "pkg/T.sol"; contract A is T {}')
	writeFileSync(join(root, 'contracts/B.sol'), `import "${root}/pkg/T.sol"; contract B is T {}`)
	const out = c.compileProject()
	assert.equal(out.hasCompilerErrors(), true)
	assert.ok(JSON.stringify(out.errors).includes(root + '/pkg/T.sol'))
})

test('solc 0.4.11 compiles a contract selected by name', {
	skip: !Compiler.isSolcVersionInstalled('0.4.11'),
}, (t) => {
	const root = workspace(t)
	for (const path of ['contracts', 'vendor']) mkdirSync(join(root, path))
	writeFileSync(join(root, 'contracts/A.sol'), 'import "../vendor/B.sol"; contract A is B {}')
	writeFileSync(join(root, 'vendor/B.sol'), 'contract B { function f() public {} }')
	writeFileSync(join(root, 'contracts/Bad.sol'), 'contract Bad is Missing {}')
	const c = Compiler.fromHardhatRoot(root, { solcVersion: '0.4.11', cacheEnabled: false })
	for (const name of ['A', 'B']) {
		const out = c.compileContract(name)
		assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.errors))
		assert.deepEqual(
			out.artifact.contracts[name].abi.map((item) => item.name),
			['f'],
		)
	}
})

test('a contract selected from a dependency keeps the unit names of its project', {
	skip: process.platform === 'win32',
}, (t) => {
	for (const [layout, src] of [
		['fromFoundryRoot', 'src'],
		['fromHardhatRoot', 'contracts'],
	]) {
		const base = workspace(t)
		const root = join(base, 'app')
		const external = join(base, 'external')
		for (const dir of [join(root, src), join(root, 'lib'), external]) mkdirSync(dir, { recursive: true })
		if (layout === 'fromFoundryRoot') writeFileSync(join(root, 'foundry.toml'), '[profile.default]\n')
		// Each dependency reaches one project file by two names.
		const helper = `import "${root}/${src}/Helper.sol"; import "${src}/Helper.sol";`
		writeFileSync(join(root, src, 'Helper.sol'), 'contract Helper {}')
		writeFileSync(join(root, 'lib/Dep.sol'), `import "../${src}/Helper.sol"; ${helper} contract Dep is Helper {}`)
		writeFileSync(join(external, 'Ext.sol'), `${helper} contract Ext is Helper {}`)
		writeFileSync(
			join(root, src, 'A.sol'),
			`import "${root}/lib/Dep.sol"; import "${external}/Ext.sol"; contract A { Dep d; Ext e; }`,
		)
		for (const solcVersion of ['0.6.12', '0.8.4', '0.8.30']) {
			const c = Compiler[layout](root, { solcVersion, cacheEnabled: false, allowPaths: [external] })
			const units = (out) => Object.values(out.artifactsJson.sources).map((source) => source.ast.absolutePath)
			const project = units(c.compileProject())
			for (const [name, unit] of [
				['Dep', 'lib/Dep.sol'],
				['Ext', join(external, 'Ext.sol')],
			]) {
				const out = c.compileContract(name)
				const label = `${layout} ${solcVersion} ${name}`
				assert.equal(out.hasCompilerErrors(), false, `${label}: ${JSON.stringify(out.errors)}`)
				assert.ok(out.artifact.contracts[name], label)
				for (const each of [unit, `${src}/Helper.sol`]) assert.ok(units(out).includes(each), `${label}: ${units(out)}`)
				for (const each of units(out)) assert.ok(project.includes(each), `${label}: ${each} is not in ${project}`)
			}
		}
	}
})

test('a contract build keeps the unit of a project file that an include path also has', {
	skip: process.platform === 'win32',
}, (t) => {
	for (const [layout, src] of [
		['fromFoundryRoot', 'src'],
		['fromHardhatRoot', 'contracts'],
	]) {
		const root = workspace(t)
		for (const dir of [src, 'lib', `vendor/${src}`]) mkdirSync(join(root, dir), { recursive: true })
		if (layout === 'fromFoundryRoot') writeFileSync(join(root, 'foundry.toml'), '[profile.default]\n')
		writeFileSync(join(root, src, 'T.sol'), 'contract T { uint public own; }')
		writeFileSync(join(root, 'vendor', src, 'T.sol'), 'contract T { uint public copy; }')
		writeFileSync(join(root, 'lib/Dep.sol'), `import "${root}/${src}/T.sol"; contract Dep is T {}`)
		writeFileSync(
			join(root, src, 'A.sol'),
			`import "${root}/${src}/T.sol"; import "../lib/Dep.sol"; contract A is T { Dep d; }`,
		)
		for (const solcVersion of ['0.6.12', '0.8.4', '0.8.30']) {
			const c = Compiler[layout](root, { solcVersion, cacheEnabled: false, includePaths: [join(root, 'vendor')] })
			const units = (out) => Object.values(out.artifactsJson.sources).map((source) => source.ast.absolutePath)
			for (const [name, unit] of [
				['A', `${src}/A.sol`],
				['Dep', 'lib/Dep.sol'],
			]) {
				const out = c.compileContract(name)
				const label = `${layout} ${solcVersion} ${name}`
				assert.equal(out.hasCompilerErrors(), false, `${label}: ${JSON.stringify(out.errors)}`)
				assert.ok(
					out.artifact.contracts[name].abi.some((item) => item.name === 'own'),
					label,
				)
				for (const each of [unit, `${src}/T.sol`]) assert.ok(units(out).includes(each), `${label}: ${units(out)}`)
				assert.ok(!units(out).includes(`${root}/${src}/T.sol`), `${label}: ${units(out)}`)
			}
		}
	}
})

test('project folders and allowed paths can contain a comma', { skip: process.platform === 'win32' }, (t) => {
	for (const [layout, src, lib] of [
		['fromFoundryRoot', 'src', 'lib/dep/src'],
		['fromHardhatRoot', 'contracts', 'node_modules/dep'],
	]) {
		const base = join(workspace(t), 'Acme, Inc')
		const root = join(base, 'app')
		const shared = join(base, 'shared')
		for (const dir of [join(root, src), join(root, lib), shared]) mkdirSync(dir, { recursive: true })
		if (layout === 'fromFoundryRoot') writeFileSync(join(root, 'foundry.toml'), '[profile.default]\n')
		writeFileSync(join(root, lib, 'D.sol'), 'import "./E.sol"; contract D is E {}')
		writeFileSync(join(root, lib, 'E.sol'), 'contract E {}')
		writeFileSync(join(shared, 'S.sol'), 'contract S {}')
		writeFileSync(join(root, src, 'A.sol'), `import "dep/D.sol"; import "${shared}/S.sol"; contract A is D, S {}`)
		for (const solcVersion of ['0.4.26', '0.6.8', '0.6.12', '0.8.7', '0.8.30']) {
			const c = Compiler[layout](root, { solcVersion, cacheEnabled: false, allowPaths: [shared] })
			const file = join(root, src, 'A.sol')
			for (const [name, out] of [
				['project', c.compileProject()],
				['files', c.compileFiles([file])],
				['contract', c.compileContract('A')],
				['source', c.compileSource('import "dep/D.sol"; contract A is D {}')],
			]) {
				const errors = (out.errors ?? []).filter((error) => error.severity === 'error').map((error) => error.message)
				assert.deepEqual(errors, [], `${layout} ${solcVersion} ${name}`)
				const artifacts = name === 'project' || name === 'files' ? [out.artifacts[file]] : [out.artifact]
				assert.ok(artifacts[0].contracts.A.creationBytecode.hex, `${layout} ${solcVersion} ${name}`)
			}
		}
	}
})

test('solc installs download through the configured proxy', async (t) => {
	const requests = []
	let tunnels = false
	const proxy = require('node:http').createServer()
	proxy.on('connect', (request, socket, head) => {
		requests.push([request.url, request.headers['proxy-authorization']])
		if (!tunnels) return socket.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n')
		const [host, port] = request.url.split(':')
		const target = require('node:net').connect(port, host, () => {
			socket.write('HTTP/1.1 200 Connection established\r\n\r\n')
			target.write(head)
			socket.pipe(target).pipe(socket)
		})
		target.on('error', () => socket.destroy())
		socket.on('error', () => target.destroy())
	})
	await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve))
	const home = workspace(t)
	mkdirSync(join(home, '.svm'))
	for (const name of [
		'HTTPS_PROXY',
		'https_proxy',
		'ALL_PROXY',
		'all_proxy',
		'NO_PROXY',
		'no_proxy',
		'SSL_CERT_FILE',
		'SSL_CERT_DIR',
		'HOME',
		'USERPROFILE',
	]) {
		const value = process.env[name]
		delete process.env[name]
		t.after(() => {
			if (value == null) delete process.env[name]
			else process.env[name] = value
		})
	}
	t.after(() => proxy.close())
	process.env.HOME = process.env.USERPROFILE = home
	process.env.https_proxy = `http://user:p%40ss@127.0.0.1:${proxy.address().port}`
	// A malformed certificate or a wrong path must neither stop the process nor
	// fail the install.
	process.env.SSL_CERT_FILE = process.env.SSL_CERT_DIR = join(home, 'roots.pem')
	writeFileSync(process.env.SSL_CERT_FILE, '-----BEGIN CERTIFICATE-----\nMAA=\n-----END CERTIFICATE-----\n')
	await assert.rejects(Compiler.installSolcVersion('0.4.11'), /ProxyRefusedConnection/)
	assert.equal(requests.length, 1)
	assert.match(requests[0][0], /^(binaries\.soliditylang\.org|raw\.githubusercontent\.com):443$/)
	assert.equal(requests[0][1], 'Basic ' + Buffer.from('user:p@ss').toString('base64'))
	assert.equal(Compiler.isSolcVersionInstalled('0.4.11'), false)
	// The rest needs the release server.
	if (!process.env.CI) return
	tunnels = true
	await Compiler.installSolcVersion('0.4.11')
	assert.equal(Compiler.isSolcVersionInstalled('0.4.11'), true)
	assert.equal(requests.length, 3)
})

test('a blocked optional cache preserves memory builds and retries persistence', (t) => {
	for (const layout of ['fromHardhatRoot', 'fromFoundryRoot']) {
		const root = workspace(t)
		const obstacle = join(root, '.tevm')
		writeFileSync(obstacle, 'blocked')
		const c = Compiler[layout](root)
		for (let i = 0; i < 2; i++) assert.ok(c.compileSource('contract A {}').artifact.contracts.A)
		assert.ok(c.compileSources({ 'B.sol': 'contract B {}' }).artifacts['B.sol'].contracts.B)
		assert.equal(readFileSync(obstacle, 'utf8'), 'blocked')
		rmSync(obstacle)
		assert.ok(c.compileSources({ 'B.sol': 'contract B {}' }).artifacts['B.sol'].contracts.B)
		assert.equal(readdirSync(join(obstacle, 'cache/zig-v1')).filter((name) => name.endsWith('.bin')).length, 1)
	}
})

for (const solcVersion of ['0.5.17', '0.6.8', '0.6.12']) {
	const skip = !Compiler.isSolcVersionInstalled(solcVersion)
	test('absolute imports keep one identity on solc ' + solcVersion + ' without a parsing mode', { skip }, (t) => {
		const root = workspace(t),
			dir = join(root, 'contracts')
		mkdirSync(dir)
		const [a, b, c] = ['A.sol', 'B.sol', 'C.sol'].map((f) => join(dir, f))
		const literal = b.replaceAll('\\', '/')
		writeFileSync(
			a,
			'import {C} from "./C.sol"; import {B} from "' +
				literal +
				'"; contract A is C { function run(B b) external pure { take(b); } }',
		)
		writeFileSync(b, 'contract B {}')
		writeFileSync(c, 'import "./B.sol"; contract C { function take(B) internal pure {} }')
		const compiler = Compiler.fromHardhatRoot(root, { solcVersion, slashPaths: false, includePaths: ['vendor'] })
		for (const out of [compiler.compileProject(), compiler.compileContract('A'), compiler.compileFiles([a, b, c])]) {
			assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.errors))
			assert.equal(out.artifacts[a].contracts.A.abi[0].name, 'run')
		}
		// The rule for B.sol must not turn a longer missing name into a lookup.
		mkdirSync(join(root, 'vendor/contracts'), { recursive: true })
		writeFileSync(join(root, 'vendor/contracts/B.solExtra.sol'), 'contract Extra {}')
		writeFileSync(a, 'import "' + literal + '"; import "' + literal + 'Extra.sol"; contract A is B, Extra {}')
		for (const out of [compiler.compileProject(), compiler.compileFiles([a, b, c])]) {
			assert.equal(out.hasCompilerErrors(), true)
			assert.match(JSON.stringify(out.errors), /B.solExtra.sol/)
		}
		// A configured absolute prefix keeps its target beside such a rule.
		mkdirSync(join(root, 'vendor/shared'))
		writeFileSync(join(root, 'vendor/shared/D.sol'), 'contract D { function shared() external {} }')
		writeFileSync(a, 'import "' + literal + '"; import "/virtual/lib/D.sol"; contract A is B, D {}')
		const remappings = ['/virtual/lib/=vendor/shared/']
		for (const out of [compiler.compileProject({ remappings }), compiler.compileFiles([a, b, c], { remappings })]) {
			assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.errors))
			assert.equal(out.artifacts[a].contracts.A.abi[0].name, 'shared')
		}
	})
}

test('Windows inventories on two roots keep one identity without a parsing mode', {
	skip: process.platform !== 'win32' || !Compiler.isSolcVersionInstalled('0.7.2'),
}, (t) => {
	const dir = workspace(t),
		root = join(dir, 'app'),
		deps = join(dir, 'deps'),
		[a, b] = ['A.sol', 'B.sol'].map((name) => join(root, 'contracts', name)),
		l = join(deps, 'L.sol')
	mkdirSync(join(root, 'contracts'), { recursive: true })
	mkdirSync(deps)
	const literal = (file) => file.replaceAll('\\', '/')
	writeFileSync(l, 'contract L {}')
	writeFileSync(
		b,
		'import {L} from "../../deps/L.sol"; contract B { function same(B) internal pure {} function take(L) internal pure {} }',
	)
	writeFileSync(
		a,
		'import {B} from "./B.sol"; import {B as Other} from "' +
			literal(b) +
			'"; import {L} from "' +
			literal(l) +
			'"; contract A is B { function run(Other b, L l) external pure { same(b); take(l); } }',
	)
	for (const allowPaths of [[], [deps]]) {
		const compiler = Compiler.fromHardhatRoot(root, { solcVersion: '0.7.2', slashPaths: false, allowPaths })
		const out = compiler.compileFiles([a, b, l])
		assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.errors))
		assert.deepEqual(Object.keys(out.artifacts).sort(), [a, b, l].sort())
		assert.equal(out.artifacts[a].contracts.A.abi[0].name, 'run')
	}
})

test('Windows drive imports in callback dependencies keep one identity', {
	skip: process.platform !== 'win32',
}, (t) => {
	const dir = workspace(t),
		root = join(dir, 'app'),
		deps = join(dir, 'deps'),
		a = join(root, 'contracts', 'A.sol'),
		literal = (...parts) => join(dir, ...parts).replaceAll('\\', '/')
	mkdirSync(join(root, 'contracts'), { recursive: true })
	mkdirSync(deps)
	writeFileSync(join(deps, 'C.sol'), 'contract C {}')
	writeFileSync(
		join(deps, 'B.sol'),
		'import "' + literal('deps', 'C.sol') + '"; contract B { function take(C) internal pure {} }',
	)
	writeFileSync(join(root, 'contracts', 'D.sol'), 'contract D {}')
	const remappings = [
		'pkg/=' + deps + '\\',
		join(dir, 'alias') + '\\=' + deps + '\\',
		join(dir, 'own') + '\\=' + join(root, 'contracts') + '\\',
		join(dir, 'near') + '\\=contracts\\',
	]
	for (const solcVersion of ['0.7.2', '0.8.30'].filter((v) => Compiler.isSolcVersionInstalled(v))) {
		const options = { solcVersion, slashPaths: false, allowPaths: [deps], remappings, cacheEnabled: false }
		const compiler = Compiler.fromHardhatRoot(root, options)
		for (const source of [
			'import "pkg/B.sol"; import "pkg/C.sol"; contract A is B { function run(C c) external pure { take(c); } }',
			// A remapped drive prefix can name a file that was not supplied.
			'import {C} from "' +
				literal('alias', 'C.sol') +
				'"; import {C as Same} from "pkg/C.sol"; contract A { function run(C c, Same d) external pure returns (bool) { return c == d; } }',
			'import {D} from "' +
				literal('own', 'D.sol') +
				'"; import {D as Same} from "./D.sol"; contract A { function run(D c, Same d) external pure returns (bool) { return c == d; } }',
			'import {D} from "' +
				literal('near', 'D.sol') +
				'"; contract A { function run(D c, D d) external pure returns (bool) { return c == d; } }',
		]) {
			writeFileSync(a, source)
			for (const out of [compiler.compileProject(), compiler.compileContract('A'), compiler.compileFiles([a])]) {
				assert.equal(out.hasCompilerErrors(), false, solcVersion + JSON.stringify(out.errors))
				assert.equal(out.artifacts[a].contracts.A.abi[0].name, 'run')
			}
		}
	}
})

test('Windows drive imports first seen in callback dependencies follow configured rules', {
	skip: process.platform !== 'win32',
}, (t) => {
	const dir = workspace(t),
		root = join(dir, 'app'),
		deps = join(dir, 'deps'),
		a = join(root, 'contracts', 'A.sol'),
		shared = join(root, 'contracts', 'Shared.sol'),
		literal = (...parts) => join(dir, ...parts).replaceAll('\\', '/')
	for (const path of [join(root, 'contracts'), join(root, 'lib', 'pkg'), deps]) mkdirSync(path, { recursive: true })
	// No supplied source has a drive import. Only solc's callback finds them.
	writeFileSync(
		a,
		'import "lib/Dep.sol"; import "lib/Take.sol"; contract A is Dep, Take { function run(Base b) external pure { take(b); } }',
	)
	writeFileSync(shared, 'contract Base {}')
	writeFileSync(join(root, 'lib', 'pkg', 'Base.sol'), 'contract Base {}')
	writeFileSync(join(root, 'lib', 'Dep.sol'), 'import "' + literal('deps', 'Ext.sol') + '"; contract Dep is Ext {}')
	writeFileSync(join(deps, 'Base.sol'), 'contract Base {}')
	// solc only reaches this importer after it has loaded the other files.
	writeFileSync(join(root, 'lib', 'Late.sol'), 'import "' + literal('deps', 'Base.sol') + '"; contract Late {}')
	for (const solcVersion of ['0.7.2', '0.8.30'].filter((v) => Compiler.isSolcVersionInstalled(v))) {
		for (const [name, target, remappings] of [
			['pkg/Base.sol', 'lib/pkg/Base.sol', [deps + '\\:pkg/=lib/pkg/']],
			[literal('deps', 'Base.sol'), literal('deps', 'Base.sol'), []],
			['lib/Late.sol', literal('deps', 'Base.sol'), []],
			[literal('app', 'contracts', 'Shared.sol'), 'contracts/Shared.sol', []],
		]) {
			writeFileSync(join(deps, 'Ext.sol'), 'import "' + name + '"; contract Ext is Base {}')
			writeFileSync(
				join(root, 'lib', 'Take.sol'),
				'import "' + target + '"; contract Take { function take(Base) internal pure {} }',
			)
			const options = { solcVersion, slashPaths: false, allowPaths: [deps], remappings, cacheEnabled: false }
			const compiler = Compiler.fromHardhatRoot(root, options)
			for (const [label, compile] of [
				['project', () => compiler.compileProject()],
				['contract', () => compiler.compileContract('A')],
				['files', () => compiler.compileFiles([a, shared])],
				['dependency', () => compiler.compileContract('Ext')],
			]) {
				const out = compile(),
					context = [solcVersion, name, label, JSON.stringify(out.errors)].join(' ')
				assert.equal(out.hasCompilerErrors(), false, context)
				assert.doesNotMatch(JSON.stringify(out.artifactsJson), /@drive/, context)
				if (label === 'dependency') assert.ok(out.artifacts[join(deps, 'Ext.sol')].contracts.Ext, context)
				else assert.equal(out.artifacts[a].contracts.A.abi[0].name, 'run', context)
			}
		}
	}
})

test('Windows builds without a project layout keep plain drive names', {
	skip: process.platform !== 'win32',
}, (t) => {
	const dir = workspace(t),
		[a, b, c] = ['A.sol', 'deps/B.sol', 'deps/C.sol'].map((name) => join(dir, ...name.split('/'))),
		literal = (file) => file.replaceAll('\\', '/')
	mkdirSync(join(dir, 'deps'))
	writeFileSync(
		a,
		'import "' +
			literal(b) +
			'"; import "./deps/C.sol"; contract A is B { function run(C c) external pure { take(c); } }',
	)
	writeFileSync(b, 'import "' + literal(c) + '"; contract B { function take(C) internal pure {} }')
	writeFileSync(c, 'contract C {}')
	const paths = [join(dir, 'deps')]
	for (const solcVersion of ['0.7.2', '0.8.30'].filter((v) => Compiler.isSolcVersionInstalled(v))) {
		for (const search of [{}, { allowPaths: paths }, { includePaths: paths }, { libraryPaths: paths }]) {
			const compiler = new Compiler({ solcVersion, slashPaths: false, cacheEnabled: false, ...search })
			// solc only loads the other files from an allowed directory.
			for (const files of search.allowPaths || search.includePaths || search.libraryPaths
				? [[a], [a, b, c]]
				: [[a, b, c]]) {
				const out = compiler.compileFiles(files),
					context = [solcVersion, JSON.stringify(search), files.length, JSON.stringify(out.errors)].join(' ')
				assert.equal(out.hasCompilerErrors(), false, context)
				assert.deepEqual(Object.keys(out.artifacts).sort(), [a, b, c].sort(), context)
			}
		}
	}
})

test('parsed imports publish file paths when solc omits the imported units', (t) => {
	const dir = workspace(t),
		root = join(dir, 'app'),
		deps = join(dir, 'deps'),
		a = join(root, 'contracts', 'A.sol'),
		vendored = join(root, 'vendor', 'L.sol'),
		{ sep } = require('node:path')
	for (const path of [join(root, 'contracts'), join(root, 'vendor'), deps]) mkdirSync(path, { recursive: true })
	writeFileSync(vendored, 'contract L {}')
	writeFileSync(a, 'import "L.sol"; contract A is L {}')
	const options = { slashPaths: false, includePaths: ['vendor'], allowPaths: [deps], cacheEnabled: false }
	const compiler = Compiler.fromHardhatRoot(root, options)
	const imported = (out) => {
		assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.errors))
		return out.artifactsJson.sources[a].ast.nodes.find((node) => node.nodeType === 'ImportDirective').absolutePath
	}
	// An absolute rule makes every unit name in the graph absolute.
	const remappings = [join(root, 'unused') + sep + '=' + join(root, 'contracts') + sep]
	const parsing = { solcSettings: { stopAfter: 'parsing' } }
	for (const opts of [{}, parsing])
		assert.equal(imported(compiler.compileFiles([a], { remappings, ...opts })), vendored)
	if (process.platform !== 'win32') return
	const l = join(deps, 'L.sol')
	writeFileSync(l, 'contract L {}')
	writeFileSync(a, 'import "' + l.replaceAll('\\', '/') + '"; contract A is L {}')
	for (const out of [compiler.compileProject(parsing), compiler.compileFiles([a], parsing)])
		assert.equal(imported(out), l)
})

test('legacy inline builds do not write to the Windows working directory', {
	skip: process.platform !== 'win32' || !Compiler.isSolcVersionInstalled('0.7.2'),
}, (t) => {
	const root = workspace(t),
		original = process.cwd(),
		past = new Date('2020-01-01T00:00:00Z'),
		{ statSync, utimesSync } = require('node:fs')
	try {
		process.chdir(root)
		utimesSync(root, past, past)
		const out = new Compiler({ solcVersion: '0.7.2', cacheEnabled: false }).compileSource('contract A {}')
		assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.errors))
		assert.equal(statSync(root).mtimeMs, past.getTime())
	} finally {
		process.chdir(original)
	}
})

test('named builds find a contract that legacy discovery had to exclude', {
	skip: process.platform === 'win32' || !Compiler.isSolcVersionInstalled('0.6.12'),
}, (t) => {
	const dir = workspace(t),
		root = join(dir, 'app'),
		file = join(root, 'contracts/A.sol')
	for (const path of ['app/contracts', 'app/node_modules', 'store/pkg']) mkdirSync(join(dir, path), { recursive: true })
	require('node:fs').symlinkSync(join(dir, 'store/pkg'), join(root, 'node_modules/pkg'))
	writeFileSync(join(dir, 'store/pkg/B.sol'), 'contract B { function base() external {} }')
	writeFileSync(file, 'import "node_modules/pkg/B.sol"; contract A is B {}')
	const out = Compiler.fromHardhatRoot(root, { solcVersion: '0.6.12' }).compileContract('A')
	assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.errors))
	assert.deepEqual(Object.keys(out.artifacts), [file])
	assert.equal(out.artifact.contracts.A.abi[0].name, 'base')
})

test('Foundry directory remappings accept native separators', (t) => {
	const dir = workspace(t),
		root = join(dir, 'app'),
		deps = join(dir, 'deps'),
		file = join(root, 'src/A.sol')
	for (const path of [join(root, 'src'), deps]) mkdirSync(path, { recursive: true })
	const { sep } = require('node:path')
	const alias = join(dir, 'alias') + sep
	writeFileSync(
		join(root, 'foundry.toml'),
		"[profile.default]\nallow_paths=['../deps']\nremappings=['" +
			alias +
			'=' +
			deps +
			sep +
			"', 'pkg/=" +
			deps +
			sep +
			"']\n",
	)
	writeFileSync(join(deps, 'B.sol'), 'contract B {}')
	writeFileSync(join(deps, 'C.sol'), 'import "./B.sol"; contract C { function take(B) internal pure {} }')
	writeFileSync(
		file,
		'import {C} from "pkg/C.sol"; import {B} from "' +
			alias.replaceAll('\\', '/') +
			'B.sol"; contract A is C { function run(B b) external pure { take(b); } }',
	)
	const out = Compiler.fromFoundryRoot(root, { slashPaths: false }).compileProject()
	assert.equal(out.hasCompilerErrors(), false, JSON.stringify(out.errors))
	assert.deepEqual(Object.keys(out.artifacts).sort(), [file, join(deps, 'B.sol'), join(deps, 'C.sol')].sort())
})
