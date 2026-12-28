import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { bindings, checkPackage } from './check-release.mjs'
import { releaseMode } from './release-mode.mjs'

test('rejects incomplete native releases, wrong versions and bundler name collisions', (t) => {
	const dir = mkdtempSync(join(tmpdir(), 'compiler-pack-'))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	const writeManifest = (name) => writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: '0.0.1' }))
	writeManifest('@tevm/compiler-rs')
	const build = join(dir, 'build')
	mkdirSync(build)
	const files = ['index.js', 'index.d.ts', 'native.cjs', 'install.cjs', ...bindings.map((target) => `compiler.${target}.node`)]
	for (const name of files) writeFileSync(join(build, name), 'fixture')
	const check = () => checkPackage(dir, '0.0.1')
	check()
	for (const name of files) {
		const file = join(build, name)
		rmSync(file)
		assert.throws(check, { code: 'ENOENT', path: file })
		mkdirSync(file)
		assert.throws(check, { message: `Missing or empty ${file}` })
		rmSync(file, { recursive: true })
		writeFileSync(file, '')
		assert.throws(check, { message: `Missing or empty ${file}` })
		writeFileSync(file, 'fixture')
	}
	check()
	const linux = join(build, 'compiler.linux-x64-gnu.node')
	writeFileSync(linux, 'GLIBC_2.2.5\0GLIBC_2.28\0')
	check()
	writeFileSync(linux, 'GLIBC_2.2.5\0GLIBC_2.39\0')
	assert.throws(check, { message: `${linux} needs glibc 2.39` })
	writeFileSync(linux, 'fixture')
	assert.throws(() => checkPackage(dir, '0.0.2'), assert.AssertionError)
	writeManifest('@tevm/compiler')
	assert.throws(check, assert.AssertionError)
})

test('only a new version on main with no pending changesets is a publication candidate', async () => {
	const main = { GITHUB_REF: 'refs/heads/main', GITHUB_EVENT_NAME: 'push' }
	const manifest = { name: '@tevm/compiler-rs', version: '0.0.1' }
	const status = (code) => async () => ({ status: code })
	for (const env of [
		{ ...main, GITHUB_EVENT_NAME: 'pull_request' },
		{ ...main, GITHUB_REF: 'refs/heads/feature' },
	]) {
		assert.equal(await releaseMode(env, [], manifest, status(404)), 'preview')
	}
	assert.equal(await releaseMode(main, ['release.md'], manifest, status(404)), 'version')
	assert.equal(await releaseMode(main, ['pre.json'], manifest, status(404)), 'skip')
	assert.equal(await releaseMode(main, ['README.md'], manifest, status(404)), 'release')
	assert.equal(await releaseMode(main, [], manifest, status(200)), 'skip')
	await assert.rejects(releaseMode(main, [], manifest, status(500)), /Cannot confirm/)
	await assert.rejects(releaseMode(main, [], { ...manifest, name: '@tevm/compiler' }, status(404)), /identity/)
	await assert.rejects(releaseMode(main, [], { ...manifest, version: '0.0.0' }, status(404)), /version/)
})

test('versions a pending changeset on main from the placeholder version', async () => {
	const main = { GITHUB_REF: 'refs/heads/main', GITHUB_EVENT_NAME: 'push' }
	const manifest = { name: '@tevm/compiler-rs', version: '0.0.0' }
	const registry = () => assert.fail('Versioning must not query the registry')
	assert.equal(await releaseMode(main, ['release.md'], manifest, registry), 'version')
})
