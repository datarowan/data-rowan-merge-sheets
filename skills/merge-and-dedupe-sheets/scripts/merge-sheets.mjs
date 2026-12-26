#!/usr/bin/env node
// Combines spreadsheet files and removes duplicate rows, on this computer only. The program is in engine/cli.js.
// This file is kept simple, so that an old Node.js can still read it and say what is missing.
var version = process.versions.node.split('.').map(Number);
var enough = version[0] > 22 || (version[0] === 22 && version[1] >= 2) || (version[0] === 20 && version[1] >= 15);
if (enough) {
    import('./engine/cli.js').then(function (cli) { return cli.run(process.argv.slice(2)); });
} else {
    console.error('ERROR: This needs Node.js 20.15, 22.2 or newer. This is ' + process.versions.node + '. Nothing was written.');
    process.exitCode = 1;
}
