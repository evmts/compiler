import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('the README shadowing example typechecks against the public package', () => {
	const root = join(import.meta.dir, '..')
	const readme = readFileSync(join(root, 'README.md'), 'utf8')
	const example = /### Manipulate ASTs for shadowing contracts\s+```ts\n([\s\S]*?)```/.exec(readme)?.[1]
	expect(example).toContain("from '@tevm/compiler-rs'")

	const consumer = mkdtempSync(join(tmpdir(), 'compiler-readme-'))
	try {
		const scope = join(consumer, 'node_modules/@tevm')
		mkdirSync(scope, { recursive: true })
		symlinkSync(root, join(scope, 'compiler-rs'), 'junction')
		writeFileSync(join(consumer, 'example.ts'), example ?? '')
		const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc')
		execFileSync(
			'node',
			[
				tsc,
				'--strict',
				'--noEmit',
				'--skipLibCheck',
				'--module',
				'esnext',
				'--moduleResolution',
				'bundler',
				'--target',
				'es2022',
				'example.ts',
			],
			{ cwd: consumer, stdio: 'inherit' },
		)
	} finally {
		rmSync(consumer, { recursive: true, force: true })
	}
})
