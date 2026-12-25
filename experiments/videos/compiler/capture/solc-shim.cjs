#!/usr/bin/env node
// Stand-in for the native solc executable where only the npm build is reachable.
// It feeds stdin to the official `solc` npm package and prints the standard JSON
// reply. If SOLC_TRACE names a file, one JSON line per request is appended there,
// including the [id, nodeType] of every AST node in the reply.
const { appendFileSync, readFileSync } = require('node:fs')
const solc = require(process.env.SOLC_JS || 'solc')

if (process.argv.includes('--version')) {
	console.log('solc, the solidity compiler commandline interface')
	console.log(`Version: ${solc.version()}`)
	process.exit(0)
}
const request = readFileSync(0, 'utf8')
const reply = solc.compile(request)
if (process.env.SOLC_TRACE) {
	const input = JSON.parse(request)
	const output = JSON.parse(reply)
	const nodes = []
	const walk = (value) => {
		if (value === null || typeof value !== 'object') return
		if (value.nodeType) nodes.push([value.id, value.nodeType])
		Object.values(value).forEach(walk)
	}
	Object.values(output.sources ?? {}).forEach((source) => walk(source.ast))
	const line = {
		nodes,
		language: input.language,
		sources: Object.keys(input.sources),
		stopAfter: input.settings?.stopAfter ?? null,
		requestBytes: Buffer.byteLength(request),
		errors: (output.errors ?? []).filter((e) => e.severity === 'error').map((e) => e.formattedMessage),
	}
	appendFileSync(process.env.SOLC_TRACE, `${JSON.stringify(line)}\n`)
}
process.stdout.write(reply)
