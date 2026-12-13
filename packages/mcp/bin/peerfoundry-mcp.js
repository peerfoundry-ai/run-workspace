#!/usr/bin/env node
'use strict';

const { main } = require('../src/cli');

main(process.argv.slice(2), process.env)
  .then((code) => {
    // Let stdout flush, then stop. Signals and a closed stdin both end here.
    process.exitCode = code;
    process.stdout.write('', () => process.exit(code));
  })
  .catch((err) => {
    process.stderr.write(`[peerfoundry-mcp] fatal: ${err && err.message ? err.message : String(err)}\n`);
    process.exit(1);
  });
