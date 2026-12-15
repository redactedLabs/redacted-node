#!/usr/bin/env node
'use strict'
// Built entry (`npm run build` first); during development `npm run cli -- <command>` runs the TypeScript directly.
require('../dist/tools/partner-verify/src/cli.js').main(process.argv.slice(2))
