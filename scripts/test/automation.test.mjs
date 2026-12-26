import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'

// Each command gets a private home, temp directory and stub tools. Never call a
// real downloader, compiler, package manager or proof solver from these tests.
function fixture(t) {
	const root = mkdtempSync(resolve('.workspace-test-'))
	t.after(() => rmSync(root, { recursive: true, force: true }))
	const read = (file) => readFileSync(join(root, file), 'utf8')
	const write = (file, content) => {
		const path = join(root, file)
		mkdirSync(dirname(path), { recursive: true })
		writeFileSync(path, content, { mode: 0o755 })
	}
	const stub = (name, body) => write(`bin/${name}`, `#!/bin/bash\nset -eu\n${body}\n`)
	const run = (script, args = [], env = {}) => {
		const command = script.endsWith('.mjs') ? process.execPath : '/bin/bash'
		const result = spawnSync(command, [resolve('scripts', script), ...args], {
			cwd: root,
			env: { HOME: root, TMPDIR: root, PATH: `${root}/bin:/usr/bin:/bin`, ...env },
			encoding: 'utf8',
			timeout: 5000,
		})
		assert.ifError(result.error)
		assert.equal(result.signal, null)
		return result
	}
	return { root, read, write, stub, run }
}

test('versioning updates both checkout identities and leaves the registry package alone', (t) => {
	const { write, read, run } = fixture(t)
	const docs = ['README.md', 'skills/tevm-compiler/SKILL.md']
	const manifest = JSON.parse(readFileSync('libs/compiler/package.json', 'utf8'))
	const identity = (version) => `\`${manifest.name}\` ${version}`
	const [major, minor, patch] = manifest.version.split('.')
	const version = `${major}.${minor}.${Number.parseInt(patch, 10) + 1}`
	write('libs/compiler/package.json', JSON.stringify({ ...manifest, version }))
	for (const doc of docs) write(doc, readFileSync(doc, 'utf8'))
	for (let i = 0; i < 2; i++) {
		const result = run('sync-version.mjs')
		assert.equal(result.status, 0, result.stderr)
		for (const doc of docs) {
			assert.equal(read(doc), readFileSync(doc, 'utf8').replace(identity(manifest.version), identity(version)))
			assert.ok(read(doc).includes(identity(version)))
		}
	}
})

test('generated file checks catch stale specs and non-idempotent declarations', (t) => {
	const { write, stub, run } = fixture(t)
	write('libs/compiler/build/index.d.ts', 'types')
	write('libs/compiler/build/llms.txt', 'spec')
	write('libs/compiler/test/example.spec.ts', 'spec')
	stub('pnpm', `
if [[ $1 == all ]]; then
  cd libs/compiler
elif [[ $2 != build:docs ]]; then
  exit 0
fi
cat test/example.spec.ts > build/llms.txt
if [[ -n \${UNSTABLE:-} ]]; then echo changing >> build/index.d.ts; fi`)
	for (const args of [[], ['--all']]) {
		const result = run('check-generated.mjs', args)
		assert.equal(result.status, 0, result.stderr)
	}
	write('libs/compiler/test/example.spec.ts', 'changed')
	const stale = run('check-generated.mjs', ['--all'])
	assert.equal(stale.status, 1)
	assert.match(stale.stderr, /Generated file drift in libs\/compiler\/build\/llms\.txt/)
	const unstable = run('check-generated.mjs', [], { UNSTABLE: '1' })
	assert.equal(unstable.status, 1)
	assert.match(unstable.stderr, /Non-idempotent post-build for libs\/compiler\/build\/index\.d\.ts/)
})

test('solc replacement preserves the old executable and cleans up after each failure', (t) => {
	const { root, write, read, stub, run } = fixture(t)
	const dir = '.svm/0.8.29'
	const file = `${dir}/solc-0.8.29`
	write(file, '#!/bin/bash\necho previous\n')
	stub('curl', `
case "$*" in
  *0.8.29*) version='0.8.29+commit.ab55807c' ;;
  *0.8.30*) version='0.8.30+commit.73712a01' ;;
  *) exit 2 ;;
esac
while [[ $1 != --output ]]; do shift; done
if [[ $FAIL == download ]]; then echo partial > "$2"; exit 18; fi
if [[ $FAIL == version ]]; then version=0.8.28; fi
printf '#!/bin/bash\\necho "Version: %s.Linux.g++"\\n' "$version" > "$2"`)
	stub('sha256sum', `
read -r digest path
[[ -f "$path" && \${#digest} == 64 && $FAIL != checksum ]]`)
	for (const FAIL of ['download', 'checksum', 'version']) {
		const result = run('install-solc.sh', [], { FAIL })
		assert.notEqual(result.status, 0, FAIL)
		assert.equal(read(file), '#!/bin/bash\necho previous\n')
		assert.deepEqual(readdirSync(join(root, dir)), ['solc-0.8.29'])
	}
	const success = run('install-solc.sh', [], { FAIL: '' })
	assert.equal(success.status, 0, success.stderr)
	assert.match(read(file), /Version: 0\.8\.29\+commit\.ab55807c/)
	assert.match(read('.svm/0.8.30/solc-0.8.30'), /Version: 0\.8\.30\+commit\.73712a01/)
})

test('scheduled native checks provision a Cargo-only runner and reuse installed compilers', (t) => {
	const { write, read, stub, run } = fixture(t)
	stub('uname', 'echo Linux x86_64')
	stub('vyper', 'exit 1')
	stub('cargo', `
test -x "$HOME/.svm/0.8.30/solc-0.8.30"
test -x "$HOME/.svm/0.8.29/solc-0.8.29"
vyper --version | grep -q '0.4.3'
echo "$*" >> calls`)
	write('scripts/install-solc.sh', `
echo solc >> calls
for v in 0.8.29 0.8.30; do
  mkdir -p "$HOME/.svm/$v"
  printf '#!/bin/bash\\necho Version: %s+commit.mock\\n' "$v" > "$HOME/.svm/$v/solc-$v"
  chmod +x "$HOME/.svm/$v/solc-$v"
done`)
	write('scripts/install-vyper.sh', `
echo vyper >> calls
mkdir -p "$HOME/.local/bin"
printf '#!/bin/bash\\necho 0.4.3\\n' > "$HOME/.local/bin/vyper"
chmod +x "$HOME/.local/bin/vyper"`)
	for (const args of [[], ['--lint']]) {
		const result = run('test-native.sh', args)
		assert.equal(result.status, 0, result.stderr)
	}
	assert.deepEqual(read('calls').trim().split('\n'), [
		'solc',
		'vyper',
		'test --locked',
		'fmt --all -- --check',
		'clippy --locked --all-targets',
		'test --locked',
	])
})

test('the negative control requires a valid copy and only accepts the injected source drift', (t) => {
	const { write, stub, run } = fixture(t)
	write('verify/smt/run_smt_suite.py', '')
	write('libs/compiler/src/ast/utils.rs', 'original\n')
	stub('python3', `
[[ $2 == --check && -f "$1" ]]
file="\${1%/verify/smt/*}/libs/compiler/src/ast/utils.rs"
if [[ $MODE != broken ]] && ! grep -q '// drift' "$file"; then exit 0; fi
case "$MODE" in
  accepted) exit 0 ;;
  unrelated) echo 'Incomplete proof inventory' >&2 ;;
  wrong) echo "Review model drift: $file.other" >&2 ;;
  *) echo "Review model drift: $file" >&2 ;;
esac
exit 1`)
	for (const MODE of ['detected', 'broken', 'accepted', 'unrelated', 'wrong']) {
		const result = run('check-model-drift.sh', [], { MODE })
		assert.equal(result.status, MODE === 'detected' ? 0 : 1, `${MODE} ${result.stderr}`)
	}
})
