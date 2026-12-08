const runtime = require('../shared/runtime.cjs');
const { spawn } = require('node:child_process');
const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
const args = process.argv.slice(2);
const flags = args.filter(arg => arg === '--dev' || arg === '--preview');
const launch = runtime.electron('editor', [...args.filter(arg => !flags.includes(arg)), ...flags]);
const child = spawn(launch.binary, launch.args, { windowsHide: false, env, stdio: 'inherit' });
child.on('error', e => { console.error(e); process.exitCode = 1; });
child.on('exit', code => { process.exitCode = code || 0; });
