import assert from 'node:assert/strict'

// Project outputs expose freshly compiled contracts in artifactsJson and merge
// both compiled and cached contracts into artifacts. Paths differ for virtual files.
export function contractSnapshot(output, names, { cacheHit = false } = {}) {
	assert.equal(output.hasCompilerErrors(), false, JSON.stringify(output.diagnostics))
	if (cacheHit) assert.deepEqual(output.artifactsJson.contracts, {}, 'Expected a cache hit, but solc ran again')
	const contracts = Object.assign({}, ...Object.values(output.artifacts).map((source) => source.contracts))
	return names.map((name) => {
		const contract = contracts[name]
		assert.ok(contract, `Missing artifact for ${name}`)
		const creation = contract.creationBytecode.hex
		const deployed = contract.deployedBytecode.hex
		assert.match(creation, /^0x[\da-f]+$/)
		assert.match(deployed, /^0x[\da-f]+$/)
		return { creation, deployed, abi: contract.abi }
	})
}

export function checkFuzzCase({ uncached, cached, reopen }, sources, malformed, index) {
	const reference = uncached.compileSources(sources)
	const first = cached.compileSources(sources)
	if (malformed) {
		const messages = (output) => {
			assert.equal(output.hasCompilerErrors(), true, `case ${index}`)
			return output.diagnostics.map((d) => d.message)
		}
		assert.deepEqual(messages(first), messages(reference), `case ${index}`)
		return
	}

	const expected = contractSnapshot(reference, ['F'])
	assert.deepEqual(contractSnapshot(first, ['F']), expected, `case ${index}, cold cache`)
	const replay = (compiler) => contractSnapshot(compiler.compileSources(sources), ['F'], { cacheHit: true })
	assert.deepEqual(replay(cached), expected, `case ${index}, warm cache`)
	assert.deepEqual(replay(reopen()), expected, `case ${index}, reopened cache`)
}
