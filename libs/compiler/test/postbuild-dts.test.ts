// Runs scripts/postbuild-dts.js on small fixtures in a temporary package. Named
// *.test.ts, not *.spec.ts, so that build/llms.txt does not include it.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('../scripts/postbuild-dts.js', import.meta.url))
const modules = dirname(dirname(createRequire(import.meta.url).resolve('typescript/package.json')))
let root = ''
let output = ''

const merge = () => {
	const run = Bun.spawnSync({
		cmd: ['node', join(root, 'scripts/postbuild-dts.js')],
		env: { ...process.env, NODE_PATH: modules },
		stdout: 'pipe',
		stderr: 'pipe',
	})
	expect(run.stderr.toString()).toBe('')
	expect(run.exitCode).toBe(0)
}
const mergeSources = (generated: string, extensions: string) => {
	writeFileSync(output, generated)
	writeFileSync(join(root, 'src/types/extensions.ts'), extensions)
	merge()
	return readFileSync(output, 'utf8')
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), 'postbuild-dts-'))
	for (const dir of ['scripts', 'src/types', 'build']) mkdirSync(join(root, dir), { recursive: true })
	copyFileSync(script, join(root, 'scripts/postbuild-dts.js'))
	output = join(root, 'build/index.d.ts')
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const generated = `/** Options docs. */
export interface Options {
  /** Docs for a. */
  a?: any
  /** Docs for b. */
  b?: any
}

export declare function run(options: Options): Result

export interface Result {
  value: any
}
`
const extensions = `export interface Options {
	a?: 'first' | 'second' | 'third'
	b?: number
}

export interface Result {
	value: Map<string, number>
}
`

describe('postbuild-dts', () => {
	test('narrows several declarations and keeps the generated docs on their members', () => {
		const merged = mergeSources(generated, extensions)
		expect(merged).toMatch(/\/\*\* Options docs\. \*\/\nexport interface Options \{/)
		expect(merged).toMatch(
			/\/\*\* Docs for a\. \*\/\n\s*a\?: 'first' \| 'second' \| 'third'\n\s*\/\*\* Docs for b\. \*\/\n\s*b\?: number\n\}/,
		)
		expect(merged).toMatch(/\nexport interface Result \{\n\s*value: Map<string, number>\n\}\n$/)
		expect(merged).toContain('\nexport declare function run(options: Options): Result\n')
		expect(merged).not.toContain('any')
	})

	test('a second run does not change the file', () => {
		const merged = mergeSources(generated, extensions)
		merge()
		expect(readFileSync(output, 'utf8')).toBe(merged)
	})

	test('member docs in the extension replace the generated docs', () => {
		const merged = mergeSources(generated, 'export interface Options {\n\t/** Own docs. */\n\ta?: string\n}\n')
		expect(merged).toMatch(/\{\n\s*\/\*\* Own docs\. \*\/\n\s*a\?: string\n\}/)
		expect(merged).not.toContain('Docs for a.')
	})

	test('an interface extension leaves the class with the same name alone', () => {
		const merged = mergeSources(
			'export declare class Ast {\n  parse(): void\n}\n\nexport interface Ast {\n  tag: any\n}\n',
			"export interface Ast {\n\ttag: 'solidity'\n}\n",
		)
		expect(merged).toMatch(/export declare class Ast \{\n\s*parse\(\): void\n\}/)
		expect(merged).toMatch(/export interface Ast \{\n\s*tag: 'solidity'\n\}/)
		expect(merged).not.toContain('any')
	})

	test('appends a new type once when the generated file has no final newline', () => {
		const merged = mergeSources('export declare const version: string', 'export type Extra = 1 | 2\n')
		expect(merged).toBe('export declare const version: string\n\nexport type Extra = 1 | 2\n')
	})

	test('does not create declarations when the native build made none', () => {
		writeFileSync(join(root, 'src/types/extensions.ts'), extensions)
		merge()
		expect(existsSync(output)).toBe(false)
	})
})
