#!/usr/bin/env node
import { runCli } from '../lib/cli.js'

runCli(process.argv.slice(2))
  .then(code => {
    if (code !== 0) process.exitCode = code
  })
  .catch(err => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
    process.exitCode = 1
  })
