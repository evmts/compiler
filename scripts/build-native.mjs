import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const dest = join(root, 'libs/compiler/build')
const source = join(root, 'zig-out/node')
const mode = process.argv.includes('--production') ? 'ReleaseSafe' : 'Debug'
const suffix = { darwin: '', linux: '-gnu', win32: '-msvc' }[process.platform]
if (suffix == null || !['x64', 'arm64'].includes(process.arch) || (process.platform === 'win32' && process.arch !== 'x64')) {
	throw new Error('Unsupported native compiler platform ' + process.platform + '-' + process.arch)
}
const binary = 'compiler.' + process.platform + '-' + process.arch + suffix + '.node'
const args = ['build', 'node', '-Doptimize=' + mode]
// Use Zig's bundled C runtime on Windows. The Node import library is
// generated from the six stable N-API declarations in bindings/node.def.
if (process.platform === 'win32') args.push('-Dtarget=x86_64-windows-gnu')
execFileSync('zig', args, { cwd: root, stdio: 'inherit' })
mkdirSync(dest, { recursive: true })
for (const name of [binary, 'index.js', 'native.cjs', 'install.cjs']) {
	copyFileSync(join(source, name), join(dest, name))
}
copyFileSync(join(root, 'libs/compiler/src/types/index.d.ts'), join(dest, 'index.d.ts'))
// Remove obsolete generated NAPI-RS browser shims from older checkouts.
for (const name of readdirSync(dest)) {
	if (['browser.js', 'compiler.wasi-browser.js', 'compiler.wasi.cjs', 'wasi-worker-browser.mjs', 'wasi-worker.mjs'].includes(name)) {
		unlinkSync(join(dest, name))
	}
}
