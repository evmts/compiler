// Usage: node check-upgrade.mjs <deployed-sources> <candidate-sources> <ContractName>
// Exit codes: 0 safe to upgrade, 1 the upgrade would corrupt storage, 2 the check could not run.
import { compareLayouts, readLayout, readSources } from './storage-layout.mjs'

const [deployedDir, candidateDir, contractName] = process.argv.slice(2)

function load(dir) {
	try {
		return readLayout(readSources(dir), contractName)
	} catch (error) {
		throw new Error(`Cannot read the layout from ${dir}: ${error.message}`)
	}
}

try {
	if (!contractName) {
		throw new Error('Usage: node check-upgrade.mjs <deployed-sources> <candidate-sources> <ContractName>')
	}
	const changes = compareLayouts(load(deployedDir), load(candidateDir))
	const unsafe = changes.filter((change) => change.fixes)

	console.log(`${contractName}: ${deployedDir} -> ${candidateDir}`)
	for (const { kind, path, detail } of changes) {
		if (kind !== 'kept') console.log(`  ${kind.padEnd(8)} ${path}: ${detail}`)
	}
	if (unsafe.length === 0) {
		const kept = changes.filter((change) => change.kind === 'kept')
		console.log(`Safe to upgrade. Deployed values that stay in place: ${kept.length}`)
	} else {
		console.log(`Do not upgrade. Deployed values that would be misread: ${unsafe.length}`)
		for (const fix of new Set(unsafe.flatMap((change) => change.fixes))) console.log(`  fix: ${fix}`)
		process.exitCode = 1
	}
} catch (error) {
	console.error(error.message)
	process.exitCode = 2
}
