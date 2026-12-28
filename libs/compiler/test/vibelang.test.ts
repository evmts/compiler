// Runs examples/vibelang through a real VibeLang checkout: its CLI and plugin
// host on one side, the built binding on the other. VibeLang's plugin host is
// not on npm, so set VIBELANG_ROOT to packages/compiler of a checkout after
// `npm ci --ignore-scripts` there. Without it these tests are skipped.
import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Compiler } from '../build/index.js'

// Each build starts Node and loads the native binding, unoptimized in a dev build.
setDefaultTimeout(60_000)

const vibelang = process.env.VIBELANG_ROOT
const example = join(import.meta.dir, '..', 'examples', 'vibelang')
const plugin = join(example, 'solidity-plugin.mjs')
const pinned = JSON.parse(readFileSync(join(example, 'app', 'vibe.config.json'), 'utf8')).plugins[0].options
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== 'FORCE_COLOR'))

const node = (...args: string[]) => {
	const { status, stdout, stderr } = spawnSync('node', args, { encoding: 'utf8', env })
	return { status, output: stdout + stderr }
}

/** Copy the app somewhere new, so no test shares output or edits the example. */
function project(options: Record<string, unknown> | null = pinned) {
	const root = join(realpathSync(mkdtempSync(join(tmpdir(), 'compiler-vibelang-'))), 'app')
	cpSync(join(example, 'app'), root, { recursive: true, filter: (path) => !path.endsWith('dist') })
	writeFileSync(
		join(root, 'vibe.config.json'),
		JSON.stringify({ plugins: options ? [{ package: pathToFileURL(plugin).href, options }] : [] }),
	)
	const path = (name: string) => join(root, name)
	return {
		path,
		edit(name: string, from: string, to: string) {
			const before = readFileSync(path(name), 'utf8')
			expect(before).toContain(from)
			writeFileSync(path(name), before.replaceAll(from, to))
		},
		build: () => node(join(vibelang!, 'bin', 'vibelang'), '-p', root, '--pretty', 'false'),
	}
}

const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const errorCount = (output: string) => output.match(/error TS\d+/g)?.length ?? 0

describe.skipIf(!vibelang)('examples/vibelang', () => {
	test('uses a VibeLang version that has the plugin host', async () => {
		const host = await import(pathToFileURL(join(vibelang!, 'core', 'index.mjs')).href)
		expect(host.loadPlugins).toBeFunction()
		expect(host.definePlugin((await import(plugin)).default).name).toBe('solidity')
	})

	test('compiles the contract into a typed module that runs', () => {
		const app = project()
		expect(app.build()).toEqual({ status: 0, output: '' })
		const run = node(
			'--input-type=module',
			'-e',
			`const m = await import(${JSON.stringify(pathToFileURL(app.path('dist/index.js')).href)})
			console.log(JSON.stringify([m.setNumber(42n), m.increment(), m.creationCode]))`,
		)
		const direct = new Compiler({
			solcVersion: '0.8.30',
			cacheEnabled: false,
			solcSettings: { metadata: { bytecodeHash: 'none' } },
		}).compileFiles([app.path('src/Counter.sol')])
		// The selectors are the first four bytes of keccak256 of each signature.
		expect(JSON.parse(run.output)).toEqual([
			`0x3fb5c1cb${'2a'.padStart(64, '0')}`,
			'0xd09de08a',
			direct.artifacts[app.path('src/Counter.sol')]!.contracts.Counter!.creationBytecode!.hex,
		])
	})

	test('emits the same bytes from different directories', () => {
		const outputs = Array.from({ length: 3 }, () => {
			const app = project()
			expect(app.build().status).toBe(0)
			return ['dist/index.js', 'dist/index.d.ts'].map((name) => digest(readFileSync(app.path(name), 'utf8'))).join()
		})
		expect(new Set(outputs).size).toBe(1)
	})

	test('needs the plugin to be selected', () => {
		const result = project(null).build()
		expect(result.status).not.toBe(0)
		expect(result.output).toContain("TS2307: Cannot find module './Counter.sol'")
	})

	test('reports a Solidity error at the import and emits nothing', () => {
		const app = project()
		app.edit('src/Counter.sol', 'number = newNumber;', 'number = missing;')
		const { status, output } = app.build()
		expect(status).toBe(1)
		expect(output).toMatch(
			/src\/index\.ts\(1,25\): error TS95001: solidity: src\/Counter\.sol@\d+: Undeclared identifier\./,
		)
		expect(errorCount(output)).toBe(1)
		expect(existsSync(app.path('dist'))).toBe(false)
	})

	test('reports a contract the source does not define', () => {
		const app = project()
		app.edit('src/index.ts', 'import { Counter }', 'import { Missing as Counter }')
		const { status, output } = app.build()
		expect(status).toBe(1)
		expect(output).toContain('./Counter.sol has no contract Missing; found Counter')
		expect(errorCount(output)).toBe(1)
	})

	test('turns a changed signature into a type error at the caller', () => {
		const app = project({ solcVersion: '0.8.30' })
		app.edit('src/Counter.sol', 'setNumber(uint256', 'setNumber(uint128')
		const { status, output } = app.build()
		expect(status).toBe(1)
		expect(output).toMatch(/src\/index\.ts\(\d+,\d+\): error TS\d+:.*setNumber\(uint256\)/)
		expect(existsSync(app.path('dist'))).toBe(false)
	})

	test('rejects changed contract output that still type checks', () => {
		const app = project()
		app.edit('src/Counter.sol', 'number++;', 'number += 2;')
		const { status, output } = app.build()
		expect(status).toBe(1)
		expect(output).toContain('src/Counter.sol:Counter changed: digest is ')
		expect(errorCount(output)).toBe(1)
		expect(existsSync(app.path('dist'))).toBe(false)
	})

	test('rejects a different installed solc through the digest', () => {
		const { status, output } = project({ ...pinned, solcVersion: '0.8.29' }).build()
		expect(status).toBe(1)
		expect(output).toContain('src/Counter.sol:Counter changed: digest is ')
	})

	test('reports a missing solc instead of downloading it', () => {
		const { status, output } = project({ ...pinned, solcVersion: '0.8.999' }).build()
		expect(status).toBe(1)
		expect(output).toContain('solidity: solc 0.8.999 is not installed')
	})

	test('reports a pragma that excludes the pinned solc', () => {
		const app = project()
		app.edit('src/Counter.sol', '^0.8.20', '=0.8.29')
		const { status, output } = app.build()
		expect(status).toBe(1)
		expect(output).toContain('Source file requires different compiler version')
	})

	test('rejects unknown options and inexact versions', () => {
		expect(project({ ...pinned, solc: '0.8.30' }).build().output).toContain('solidity: unknown option solc')
		expect(project({ solcVersion: '^0.8.30' }).build().output).toContain('set options.solcVersion to an exact version')
	})
})
