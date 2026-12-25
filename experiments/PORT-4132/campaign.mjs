// The user's task: which small bugs would this call script fail to notice?
import { artifact, compileJson, compileVariants, discover, errorsOf, makeInput, plainSources, select } from './variants.mjs'
import { observe, same } from './evm.mjs'

// Mirrors the binding's default: full artifacts for every contract plus file ASTs.
export const DEFAULT_SELECTION = { '*': { '': ['ast'], '*': ['abi', 'metadata', 'evm.bytecode', 'evm.deployedBytecode', 'evm.methodIdentifiers'] } }

export async function original(project) {
	const out = compileJson(makeInput(project, project.sources))
	if (errorsOf(out).length) throw new Error(errorsOf(out)[0].formattedMessage)
	const art = artifact(project, out)
	return { art, golden: await observe(Buffer.from(art.bytecode, 'hex'), art.methods, project.script) }
}

const verdict = async (project, code, methods, golden) => (same(await observe(code, methods, project.script, golden), golden) ? 'survived' : 'killed')

export async function compileEach(project, mutants, golden, { compile = compileJson, selection, concurrency = 1 } = {}) {
	const result = new Map(), queue = [...mutants]
	await Promise.all(Array.from({ length: concurrency }, async () => {
		for (let m; (m = queue.shift()); ) {
			const out = await compile(makeInput(project, plainSources(project, m), selection))
			const art = !errorsOf(out).length && artifact(project, out)
			result.set(m.id, art ? await verdict(project, Buffer.from(art.bytecode, 'hex'), art.methods, golden) : 'invalid')
		}
	}))
	return result
}

export async function compileOnce(project, mutants, golden, compile = compileJson) {
	const built = await compileVariants(project, mutants, compile)
	// Leftovers take the ordinary path, so nothing is silently dropped.
	const result = await compileEach(project, built.leftover, golden, { compile })
	for (const m of mutants) {
		const image = built.imageOf(m.id)
		if (image) result.set(m.id, await verdict(project, select(image, m.id), image.methods, golden))
	}
	return { result, built }
}

export { discover }
