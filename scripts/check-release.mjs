import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export const bindings = ['darwin-arm64', 'darwin-x64', 'linux-arm64-gnu', 'linux-x64-gnu', 'win32-x64-msvc']

// Inspect files in the installed tarball, never the build directory of the checkout.
export function checkPackage(dir, version) {
	const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
	assert.equal(manifest.name, '@tevm/compiler-rs')
	assert.equal(manifest.version, version)
	for (const file of ['index.js', 'index.d.ts', 'native.cjs', 'install.cjs', ...bindings.map((platform) => `compiler.${platform}.node`)]) {
		const path = join(dir, 'build', file)
		const stat = statSync(path)
		assert.ok(stat.isFile() && stat.size > 0, `Missing or empty ${path}`)
		// A binding that Zig builds without an explicit target needs the C
		// library of the build machine. Node.js itself needs glibc 2.28.
		if (!file.includes('.linux-')) continue
		const versions = [...readFileSync(path, 'latin1').matchAll(/GLIBC_2\.(\d+)/g)].map((match) => Number(match[1]))
		assert.ok(Math.max(0, ...versions) <= 28, `${path} needs glibc 2.${Math.max(...versions)}`)
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const dir = resolve(process.argv[2])
	const { version } = JSON.parse(readFileSync('libs/compiler/package.json', 'utf8'))
	checkPackage(join(dir, 'node_modules', '@tevm', 'compiler-rs'), version)
}
