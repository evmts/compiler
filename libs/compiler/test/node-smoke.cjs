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
