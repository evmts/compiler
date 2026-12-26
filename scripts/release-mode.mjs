import { readdirSync, readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

export async function releaseMode(env, files, manifest, registry = fetch) {
	if (env.GITHUB_EVENT_NAME === 'pull_request' || env.GITHUB_REF !== 'refs/heads/main') return 'preview'
	if (files.includes('pre.json')) return 'skip'
	const { name, version } = manifest
	if (name !== '@tevm/compiler-rs') throw new Error('Wrong compiler release identity')
	if (files.some((f) => f.endsWith('.md') && f !== 'README.md')) return 'version'
	if (!/^\d+\.\d+\.\d+$/.test(version) || version === '0.0.0') throw new Error('Expected a stable Changesets version')
	const response = await registry(`https://registry.npmjs.org/@tevm%2fcompiler-rs/${version}`)
	if (response.status === 404) return 'release'
	if (response.status !== 200) throw new Error(`Cannot confirm npm version status: ${response.status}`)
	return 'skip'
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const manifest = JSON.parse(readFileSync('libs/compiler/package.json', 'utf8'))
	console.log(`mode=${await releaseMode(process.env, readdirSync('.changeset'), manifest)}`)
}
