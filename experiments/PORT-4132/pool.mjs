import { Worker } from 'node:worker_threads'
/** A pool of long-lived solc instances: the strongest form of "just run the existing compiler better". */
export function createPool(size) {
	const waiting = [], jobs = new Map(); let seq = 0
	const idle = Array.from({ length: size }, () => {
		const w = new Worker(new URL('./solc-worker.mjs', import.meta.url))
		w.on('message', ({ id, out }) => { jobs.get(id)(out); jobs.delete(id); idle.push(w); pump() })
		return w
	})
	const all = [...idle]
	const pump = () => { while (idle.length && waiting.length) { const [input, done] = waiting.shift(); const id = seq++; jobs.set(id, done); idle.pop().postMessage({ id, input }) } }
	return { compile: (input) => new Promise((done) => { waiting.push([input, done]); pump() }), close: () => Promise.all(all.map((w) => w.terminate())) }
}
