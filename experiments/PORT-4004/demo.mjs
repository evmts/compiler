// SOLC=<path to solc 0.8.30> node demo.mjs [modules]
import { DeltaCompiler } from './src/engine.mjs'
import { fixture } from './test/fixture.mjs'
import { cleanBuild, compare } from './test/oracle.mjs'

const solc = process.env.SOLC
const settings = { optimizer: { enabled: true, runs: 200 }, viaIR: true }
const files = fixture(Number(process.argv[2] ?? 25))
const engine = new DeltaCompiler({ solc, settings })

async function step(label, path, from, to) {
	const changes = path ? { [path]: files[path].replace(from, to) } : files
	Object.assign(files, changes)
	const { ok, stats, diagnostics } = await engine.update(changes)
	const started = performance.now()
	const clean = await cleanBuild(solc, settings, files)
	const cleanMs = performance.now() - started
	const same = compare(engine, { ok, diagnostics }, clean).length === 0
	console.log(
		`${label.padEnd(34)} ${stats.totalMs.toFixed(1).padStart(8)} ms   clean solc ${cleanMs.toFixed(0).padStart(6)} ms   code generated for ${String(stats.generated.length).padStart(3)} of ${engine.contracts().length}   ${ok ? 'ok' : 'error'}   ${same ? 'identical to clean build' : 'DIFFERENT'}`,
	)
}

await step(`cold build, ${Object.keys(files).length} files`)
await step('comment in shared library', 'lib/Ray.sol', '\treturn Ray', '\t// explain\n\treturn Ray')
await step('edit one contract', 'modules/Vault3.sol', 'amount - FEE', 'amount - 2 * FEE')
await step('edit library function vaults use', 'lib/Ray.sol', 'return Ray.wrap(value);', 'return Ray.wrap(value + 1);')
await step('new documentation', 'modules/IVault3.sol', 'Deposits for', 'Takes a deposit from')
await step('type error', 'modules/Vault3.sol', 'return rate +', 'return true +')
await step('fix it', 'modules/Vault3.sol', 'return true +', 'return rate +')
await step('edit base of every vault', 'base/Owned.sol', '++nonce', 'nonce += 2')
