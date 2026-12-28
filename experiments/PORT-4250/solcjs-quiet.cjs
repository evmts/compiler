// Lets solc-js stand in for native solc. It prints a notice before its JSON, gives up when a pipe
// is briefly empty or full, and can exit before a large write has finished. None of that is the
// behaviour under test.
const fs = require('node:fs')
const pause = new Int32Array(new SharedArrayBuffer(4))
const retry = (io) => {
	for (;;) {
		try { return io() } catch (error) {
			if (error.code !== 'EAGAIN') throw error
			Atomics.wait(pause, 0, 0, 2)
		}
	}
}
if (/solc/.test(process.argv[1] ?? '')) {
	const { readFileSync, readSync, writeSync } = fs
	fs.readFileSync = (path, options) => {
		if (path !== 0) return readFileSync(path, options)
		const chunks = []
		for (;;) {
			const chunk = Buffer.alloc(65536)
			const size = retry(() => readSync(0, chunk))
			if (size === 0) break
			chunks.push(chunk.subarray(0, size))
		}
		const all = Buffer.concat(chunks)
		return options ? all.toString('utf8') : all
	}
	const log = console.log
	console.log = (...args) => {
		if (typeof args[0] !== 'string') return log(...args)
		if (args[0].startsWith('>>> Cannot retry')) return
		const bytes = Buffer.from(`${args[0]}\n`)
		for (let at = 0; at < bytes.length; ) at += retry(() => writeSync(1, bytes, at))
	}
}
