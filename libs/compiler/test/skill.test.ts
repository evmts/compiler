// Holds skills/tevm-compiler/SKILL.md to the built binding: every code block is
// a file in examples/skill/ whose output is checked, and every export and
// method the skill names exists. Named *.test.ts, not *.spec.ts, so that
// scripts/postbuild-generate-docs.js leaves it out of build/llms.txt.
import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import * as binding from '../build/index.js'

const root = new URL('../../../', import.meta.url)
const read = (path: string) => readFileSync(new URL(path, root), 'utf8')
const skillPath = 'skills/tevm-compiler/SKILL.md'
const skill = read(skillPath)
const readme = read('README.md')
const manifest = JSON.parse(read('libs/compiler/package.json')) as { name: string; version: string }
const exampleDir = 'libs/compiler/examples/skill/'
const examples = readdirSync(new URL(exampleDir, root))
	.filter((name) => name.endsWith('.mjs'))
	.sort()
const blocks = [...skill.matchAll(/```js\n([\s\S]*?)```/g)].map((match) => match[1])
const prose = skill.replace(/```[\s\S]*?```/g, '')
const exported = binding as unknown as Record<string, unknown>
// nx and GitHub Actions set FORCE_COLOR, and node then colours what console.log
// prints for objects, numbers and null. Node also warns on stderr when NO_COLOR
// is set beside FORCE_COLOR, so the examples run with FORCE_COLOR=0 alone.
const plainEnv = Object.fromEntries(
	Object.entries({ ...process.env, FORCE_COLOR: '0' }).filter(
		([key]) => key !== 'NO_COLOR' && key !== 'NODE_DISABLE_COLORS',
	),
)

describe('skills/tevm-compiler/SKILL.md', () => {
	test('frontmatter names the skill and says when to use it', () => {
		const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(skill)
		expect(frontmatter).not.toBeNull()
		expect(frontmatter?.[1]).toMatch(/^name: tevm-compiler$/m)
		const description = /^description: (.+)$/m.exec(frontmatter?.[1] ?? '')?.[1] ?? ''
		expect(description).toMatch(/^Use when /)
		expect(description.length).toBeGreaterThanOrEqual(80)
		expect(description.length).toBeLessThanOrEqual(1024)
	})

	test('every code block is an example file, and every example file is in the skill', () => {
		expect(examples.length).toBeGreaterThanOrEqual(1)
		expect(blocks.length).toBe(examples.length)
		for (const name of examples) {
			expect(blocks, `${name} is not in the skill verbatim`).toContain(read(exampleDir + name))
		}
	})

	for (const name of examples) {
		test(`${name} prints what its comments say`, () => {
			const expected = [...read(exampleDir + name).matchAll(/\/\/ => (.+)$/gm)].map((match) => match[1])
			expect(expected.length).toBeGreaterThan(0)
			const run = Bun.spawnSync({
				cmd: ['node', fileURLToPath(new URL(exampleDir + name, root))],
				env: plainEnv,
				stdout: 'pipe',
				stderr: 'pipe',
			})
			expect(run.stderr.toString()).toBe('')
			expect(run.stdout.toString().trimEnd().split('\n')).toEqual(expected)
		})
	}

	test('the exports the skill lists are the exports of the binding', () => {
		const row = /^\| Exports \| (.+?) \| (.+?) \|$/m.exec(prose)
		expect(row).not.toBeNull()
		const listed = [...(row?.[2] ?? '').matchAll(/`(\w+)`/g)].map((match) => match[1]).sort()
		const actual = Object.keys(exported)
			.filter((name) => name !== 'default' && !name.startsWith('Js'))
			.sort()
		expect(listed).toEqual(actual)
	})

	test('every method the skill names exists on its class', () => {
		const calls = [...skill.matchAll(/\b(Compiler|Ast|Contract|CompileOutput)\.(\w+)/g)]
		expect(calls.length).toBeGreaterThanOrEqual(6)
		for (const [, className, member] of calls) {
			const target = exported[className] as { prototype: object } & Record<string, unknown>
			const found = member in target || member in target.prototype
			expect(found, `${className}.${member} does not exist`).toBe(true)
		}
	})

	test('the skill and the README state the package identity that package.json has', () => {
		const identity = `\`${manifest.name}\` ${manifest.version}`
		for (const [name, text] of [
			[skillPath, skill],
			['README.md', readme],
		]) {
			expect(text, `${name} does not state ${identity}`).toContain(identity)
			expect(text, `${name} does not say how to check the published package`).toContain(
				'npm view @tevm/compiler repository.directory',
			)
		}
	})

	test('the README links the skill and gives its install line', () => {
		expect(readme).toMatch(/^npx skills add evmts\/compiler --skill tevm-compiler$/m)
		expect(readme).toContain(`(${skillPath})`)
	})
})
