'use strict'
const { workerData } = require('node:worker_threads')
require('./native.cjs')('{}')(JSON.stringify(workerData))
