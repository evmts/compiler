import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const read = (file) => readFileSync(file, 'utf8')
const manifest = JSON.parse(read('package.json'))
const ci = read('.github/workflows/ci.yml')
const setup = read('.github/actions/setup/action.yml')
const lock = read('pnpm-lock.yaml')

test('Changesets only creates version PRs until native packaging is ready', () => {
	const release = read('.github/workflows/release.yml')
	assert.match(release, /uses: changesets\/action@/)
	assert.match(release, /version: pnpm release:version/)
	assert.doesNotMatch(release, /^\s*(publish|id-token):|\b(?:changeset|pnpm|npm) publish\b/m)
	assert.equal(manifest.scripts['release:publish'], undefined)
	assert.equal(manifest.scripts['release:version'], 'changeset version && node scripts/sync-version.mjs')
})

test('contributor pins follow the workspace and CI', () => {
	const pnpm = manifest.packageManager.split('@')[1]
	const node = /node-version: ["']?([\d.]+)/.exec(setup)[1]
	const bun = /bun-version: ["']?([\d.]+)/.exec(ci)[1]
	assert.ok(lock.includes(`pnpm@${pnpm}:`))
	for (const path of ['AGENTS.md', 'skills/tevm-compiler/SKILL.md']) {
		const text = read(path)
		for (const pin of [`Node.js ${node}`, `pnpm ${pnpm}`, `Bun ${bun}`]) {
			assert.ok(text.includes(pin), `${path} needs ${pin}`)
		}
	}
})

test('Rust plugin and N-API peers resolve to compatible workspace versions', () => {
	const deps = manifest.devDependencies
	const importer = lock.split('\nimporters:\n').at(-1).split('\n  libs/compiler:')[0]
	const snapshots = lock.split('\nsnapshots:\n').at(-1).split('\n\n')
	const snapshot = (pkg) => {
		const [, version] = /version: (.+)/.exec(importer.split(`      '${pkg}':\n`)[1])
		const entry = snapshots.find((block) => block.startsWith(`  '${pkg}@${version}':`))
		assert.ok(entry, `No snapshot for ${pkg}`)
		return entry
	}
	assert.ok(snapshot('@monodon/rust').includes(`'@nx/devkit': ${deps.nx}(nx@${deps.nx}(`))
	const runtime = deps['@emnapi/runtime']
	// The CLI requires ^1.1.0 and the WASM runtime accepts stable releases from ^1.7.1.
	const [major, minor, patch] = runtime.split('.').map(Number)
	assert.ok(major === 1 && (minor > 7 || (minor === 7 && patch >= 1)))
	assert.ok(snapshot('@napi-rs/cli').includes(`'@emnapi/runtime': ${runtime}\n`))
	assert.ok(snapshot('@napi-rs/wasm-runtime').includes(`'@emnapi/runtime': ${runtime}\n`))
	assert.match(setup, /pnpm install --frozen-lockfile --strict-peer-dependencies/)
})

test('cached Nx targets inherit workspace Biome and Rust inputs', () => {
	const { namedInputs } = JSON.parse(read('nx.json'))
	assert.ok(namedInputs.default.includes('sharedGlobals'))
	assert.ok(namedInputs.production.includes('default'))
	for (const file of ['biome.json', 'Cargo.toml', 'Cargo.lock', '.cargo/config.toml']) {
		assert.ok(namedInputs.sharedGlobals.includes(`{workspaceRoot}/${file}`), file)
	}
})

test('the dedicated fuzz gate runs all Rust tests regardless of property module names', () => {
	const rust = ['ast/utils', 'ast/stitcher', 'ast/instrumenter', 'contract/mod', 'contract/core']
	const properties = rust.flatMap((file) => {
		const source = read(`libs/compiler/src/${file}.rs`)
		const blocks = source.matchAll(/^  (?:proptest::)?proptest! \{([\s\S]*?)^  \}/gm)
		return Array.from(blocks).flatMap(([, body]) => Array.from(body.matchAll(/#\[test\]\s+fn (\w+)/g), (m) => m[1]))
	})
	assert.ok(properties.length >= 13)
	for (const name of [
		'renumbering_preserves_tree_and_assigns_contiguous_ids',
		'snapshot_prefix_and_fresh_suffix',
		'prop_contract_bytecode_hex_roundtrip',
	]) {
		assert.ok(properties.includes(name), name)
	}
	assert.equal(manifest.scripts['test:fuzz'], 'PROPTEST_CASES=512 cargo test --locked')
	assert.match(read('.github/workflows/fuzz.yml'), /run: pnpm run test:fuzz/)
})

test('CI and scheduled workflows use shared verification and toolchain setup', () => {
	const docs = read('.smithers/workflows/docs-lint.ts')
	assert.match(ci, /run: node scripts\/check-generated\.mjs --all/)
	assert.match(docs, /run: "node scripts\/check-generated\.mjs"/)
	for (const workflow of [ci, read('.github/workflows/fuzz.yml')]) {
		assert.match(workflow, /run: bash scripts\/install-solc\.sh/)
	}
	assert.match(docs, /run: "bash scripts\/test-native\.sh"/)
	assert.match(read('.smithers/workflows/gardening.ts'), /run: "bash scripts\/test-native\.sh --lint"/)
	assert.match(read('scripts/verify.sh'), /^bash scripts\/check-model-drift\.sh$/m)
})
