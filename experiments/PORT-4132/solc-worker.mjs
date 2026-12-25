import { parentPort } from 'node:worker_threads'
import { compileJson } from './variants.mjs'
parentPort.on('message', ({ id, input }) => parentPort.postMessage({ id, out: compileJson(input) }))
