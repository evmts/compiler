'use strict'
const suffix = { darwin: '', linux: '-gnu', win32: '-msvc' }[process.platform]
if (suffix == null) throw new Error(`Unsupported compiler platform ${process.platform}`)
module.exports = require(`./compiler.${process.platform}-${process.arch}${suffix}.node`)
