import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const files = ['libs/compiler/build/index.d.ts', 'libs/compiler/build/llms.txt']
const snapshot = () => files.map((file) => readFileSync(file))

function postBuild() {
	for (const step of ['copy-types', 'dts', 'typecheck', 'docs']) {
		execFileSync('pnpm', ['run', `build:${step}`], { cwd: 'libs/compiler', stdio: 'inherit' })
	}
}

// In CI the first post-build runs inside "all". Snapshot before it replaces the checkout.
const before = snapshot()
if (process.argv.includes('--all')) execFileSync('pnpm', ['all'], { stdio: 'inherit' })
else postBuild()
const first = snapshot()
postBuild()
const second = snapshot()
for (const [i, file] of files.entries()) {
	if (!first[i].equals(second[i])) throw new Error(`Non-idempotent post-build for ${file}`)
	if (!before[i].equals(first[i])) throw new Error(`Generated file drift in ${file}. Run pnpm nx run compiler:post-build`)
}
console.log('Generated declarations and documentation match the checkout across two runs.')
