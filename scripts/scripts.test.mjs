import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'

// Each script gets a private home and stub tools, so these tests never reach a
// real downloader, compiler or solver.
function fixture(t) {
	const root = mkdtempSync(join(tmpdir(), 'compiler scripts-'))
	t.after(() => rmSync(root, { recursive: true, force: true }))
	const write = (file, content) => {
		const path = join(root, file)
		mkdirSync(dirname(path), { recursive: true })
		writeFileSync(path, content, { mode: 0o755 })
	}
	const stub = (name, body) => write(`bin/${name}`, `#!/bin/bash\nset -eu\n${body}\n`)
	const run = (script, env) => {
		const result = spawnSync('/bin/bash', [resolve(import.meta.dirname, script)], {
			cwd: root,
			env: { HOME: root, TMPDIR: root, PATH: `${root}/bin:/usr/bin:/bin`, ...env },
			encoding: 'utf8',
			timeout: 60_000,
		})
		assert.ifError(result.error)
		return result
	}
	return { root, write, stub, run, read: (file) => readFileSync(join(root, file), 'utf8') }
}

test('a failed solc download, checksum or version check keeps the installed binary', (t) => {
	const { root, write, read, stub, run } = fixture(t)
	const dir = '.svm/0.4.26'
	const previous = '#!/bin/bash\necho previous\n'
	write(`${dir}/solc-0.4.26`, previous)
	stub(
		'curl',
		`
args="$*"; version=\${args#*solc-linux-amd64-v}; version=\${version%% *}
while [[ $1 != --output ]]; do shift; done
if [[ $FAIL == download ]]; then echo partial > "$2"; exit 18; fi
if [[ $FAIL == version ]]; then version=0.8.28+commit.00000000; fi
printf '#!/bin/bash\\necho solc; echo "Version: %s.Linux.g++"\\n' "$version" > "$2"`,
	)
	stub('sha256sum', 'read -r digest path; [[ -f "$path" && ${#digest} == 64 && $FAIL != checksum ]]')
	for (const FAIL of ['download', 'checksum', 'version']) {
		assert.notEqual(run('install-solc.sh', { FAIL }).status, 0, FAIL)
		assert.equal(read(`${dir}/solc-0.4.26`), previous, FAIL)
		assert.deepEqual(readdirSync(join(root, dir)), ['solc-0.4.26'], FAIL)
	}
	const success = run('install-solc.sh', { FAIL: '' })
	assert.equal(success.status, 0, success.stderr)
	assert.match(read(`${dir}/solc-0.4.26`), /Version: 0\.4\.26\+commit\.4563c3fc/)
	assert.match(read('.svm/0.8.30/solc-0.8.30'), /Version: 0\.8\.30\+commit\.73712a01/)
})

test('the drift control accepts only the drift it injected', (t) => {
	const { write, stub, run } = fixture(t)
	write('verify/smt/run_smt_suite.py', '')
	const sources = readFileSync(join(import.meta.dirname, 'check-model-drift.sh'), 'utf8').match(
		/^for source in (.*); do$/m,
	)[1]
	for (const source of sources.split(' ')) write(`libs/compiler/${source}`, 'original\n')
	stub(
		'python3',
		`
[[ $2 == --check && -f "$1" ]]
file=$(grep -rl '// drift' "\${1%/verify/smt/*}/libs" || true)
if [[ -z "$file" && $MODE != broken ]]; then exit 0; fi
case "$MODE" in
  accepted) exit 0 ;;
  unrelated) echo 'Incomplete proof inventory' >&2 ;;
  wrong) echo "Review model drift: $file.other" >&2 ;;
  *) echo "Review model drift: $file" >&2 ;;
esac
exit 1`,
	)
	for (const MODE of ['detected', 'broken', 'accepted', 'unrelated', 'wrong']) {
		const result = run('check-model-drift.sh', { MODE })
		assert.equal(result.status, MODE === 'detected' ? 0 : 1, `${MODE}: ${result.stderr}`)
	}
})
