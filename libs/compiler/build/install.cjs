'use strict'
const { X509Certificate } = require('node:crypto')
const { existsSync, readdirSync, readFileSync } = require('node:fs')
const { join } = require('node:path')
const tls = require('node:tls')
const { workerData } = require('node:worker_threads')
// The Rust installer read these variables and also bundled root certificates.
const read = (...names) => names.map((name) => process.env[name]).find(Boolean) ?? ''
const dir = read('SSL_CERT_DIR')
// OpenSSL names the certificates in this directory by their hash.
const hashed = existsSync(dir) ? readdirSync(dir).filter((name) => /^[\da-f]{8}\.\d$/i.test(name)) : []
const files = [read('SSL_CERT_FILE'), ...hashed.map((name) => join(dir, name))]
const pattern = /-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/g
const configured = files.filter(existsSync).flatMap((file) => readFileSync(file, 'utf8').match(pattern) ?? [])
// Zig's parser stops the process on a malformed certificate. Skip those here.
const valid = configured.filter((pem) => {
	try {
		return new X509Certificate(pem)
	} catch {
		return false
	}
})
const certificates = [...(tls.getCACertificates?.('default') ?? tls.rootCertificates), ...valid]
const network = {
	// Every download uses HTTPS.
	proxy: read('HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy'),
	bypass: read('NO_PROXY', 'no_proxy'),
	certificates: certificates.join('\n'),
}
require('./native.cjs')('{}')(JSON.stringify({ ...workerData, network }))
