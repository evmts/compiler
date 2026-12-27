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
	assert.equal(data.input.sources[file].content, 'contract C {}')
	assert.ok(data.output.contracts[file].C)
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
