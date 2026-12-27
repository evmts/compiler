import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// Build the pinned historical implementation separately. A differential
// comparison must never load the production binding as its own oracle.
const cwd = fileURLToPath(new URL('../', import.meta.url))
const release = !process.argv.includes('--debug')
const args = ['build', '--locked', '--message-format=json-render-diagnostics']
if (release) args.push('--release')
const output = execFileSync('cargo', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 32 << 20 })
const artifact = output.trim().split('\n').map(line => JSON.parse(line)).find(message =>
	message.reason === 'compiler-artifact' && message.target.name === 'compiler' && message.target.kind.includes('cdylib'))
const binary = artifact?.filenames.find(name => /\.(so|dll|dylib)$/.test(name))
if (!binary) throw new Error('Cargo produced no compiler shared library')
const dest = join(cwd, 'zig-out/oracle')
mkdirSync(dest, { recursive: true })
copyFileSync(binary, join(dest, 'rust.node'))
