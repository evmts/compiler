// Content addresses solc embeds in metadata. Only the documented framing (Swarm BMT chunks,
// UnixFS/dag-pb) lives here; the hash functions come from @noble/hashes and node:crypto.
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const noble = process.env.NOBLE_HASHES_SHA3
	? pathToFileURL(process.env.NOBLE_HASHES_SHA3).href
	: pathToFileURL(createRequire(import.meta.url).resolve('@noble/hashes/sha3.js')).href
const { keccak_256: keccak } = await import(noble)

const CHUNK = 4096
const BRANCH = CHUNK / 32

function bmtChunk(payload, span) {
	let level = new Uint8Array(CHUNK)
	level.set(payload)
	while (level.length > 32) {
		const next = new Uint8Array(level.length / 2)
		for (let i = 0; i < level.length; i += 64) next.set(keccak(level.subarray(i, i + 64)), i / 2)
		level = next
	}
	const framed = new Uint8Array(40)
	new DataView(framed.buffer).setBigUint64(0, BigInt(span), true)
	framed.set(level, 8)
	return keccak(framed)
}

function swarm(data) {
	if (data.length <= CHUNK) return bmtChunk(data, data.length)
	let part = CHUNK
	while (part * BRANCH < data.length) part *= BRANCH
	const refs = []
	for (let i = 0; i < data.length; i += part) {
		const slice = data.subarray(i, i + part)
		// solc wraps a trailing slice of exactly one chunk once more when its siblings are deeper.
		refs.push(slice.length === CHUNK && part > CHUNK ? bmtChunk(swarm(slice), CHUNK) : swarm(slice))
	}
	return bmtChunk(Buffer.concat(refs), data.length)
}

const varint = (n) => {
	const out = []
	for (; n > 127; n = Math.floor(n / 128)) out.push((n % 128) | 128)
	return Buffer.from([...out, n])
}
const field = (tag, bytes) => Buffer.concat([Buffer.from([tag]), varint(bytes.length), bytes])
const number = (tag, n) => Buffer.concat([Buffer.from([tag]), varint(n)])
const multihash = (bytes) => Buffer.concat([Buffer.from([0x12, 0x20]), createHash('sha256').update(bytes).digest()])
const IPFS_CHUNK = 256 * 1024

function ipfsLeaf(data) {
	const file = Buffer.concat([number(0x08, 2), ...(data.length ? [field(0x12, data)] : []), number(0x18, data.length)])
	const node = field(0x0a, file)
	return { hash: multihash(node), total: node.length, size: data.length }
}

export function ipfsMultihash(data) {
	if (data.length <= IPFS_CHUNK) return ipfsLeaf(data).hash
	const leaves = []
	for (let i = 0; i < data.length; i += IPFS_CHUNK) leaves.push(ipfsLeaf(data.subarray(i, i + IPFS_CHUNK)))
	if (leaves.length > 174) throw new Error('files above 43.5 MiB are not supported')
	const links = leaves.map((l) => field(0x12, Buffer.concat([field(0x0a, l.hash), field(0x12, Buffer.alloc(0)), number(0x18, l.total)])))
	const file = Buffer.concat([number(0x08, 2), number(0x18, data.length), ...leaves.map((l) => number(0x20, l.size))])
	return multihash(Buffer.concat([...links, field(0x0a, file)]))
}

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
function base58(bytes) {
	let n = BigInt(`0x${bytes.toString('hex')}`)
	let out = ''
	for (; n > 0n; n /= 58n) out = ALPHABET[Number(n % 58n)] + out
	return out
}

const hex = (bytes) => Buffer.from(bytes).toString('hex')

export function sourceAddress(data) {
	return {
		keccak256: `0x${hex(keccak(data))}`,
		urls: [`bzz-raw://${hex(swarm(data))}`, `dweb:/ipfs/${base58(ipfsMultihash(data))}`],
	}
}
