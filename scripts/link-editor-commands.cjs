const fs = require('node:fs');
const path = require('node:path');
const {editorNames, occupiedCommand} = require('../src/shared/cli-aliases.cjs');

// npm's static bin map would claim both names, including Apple's afclip.
// Only register checkout launchers when npm links this package globally.
const unlink = process.argv[2] === '--unlink';
if (!unlink && process.env.npm_command !== 'link' && process.env.npm_config_global !== 'true') return;

const windows = process.platform === 'win32';
const prefix = process.env.npm_config_global_prefix;
const directory = windows ? prefix : path.join(prefix, 'bin');
const modules = path.join(prefix, windows ? '' : 'lib', 'node_modules');
const entry = path.join(modules, 'afclip-prototypes', 'src', 'cli.ts');
if (!fs.existsSync(entry) || fs.realpathSync(entry) !== fs.realpathSync(path.join(__dirname, '../src/cli.ts'))) return;

const relative = path.relative(directory, entry);
// Reuse npm's shell, cmd and PowerShell launchers, including argument quoting.
const extensions = windows ? ['.cmd', '.ps1', ''] : [''];
for (const name of editorNames) {
  if (!unlink && occupiedCommand(name, directory)) continue;
  for (const ext of extensions) {
    const file = path.join(directory, name + ext);
    const shim = windows && fs.readFileSync(path.join(directory, 'af-lib' + ext), 'utf8')
      .replaceAll(/src([\\/])library[\\/]cli\.ts/g, 'src$1cli.ts');
    if (unlink) {
      const stat = fs.lstatSync(file, {throwIfNoEntry: false});
      const owned = windows ? stat?.isFile() && fs.readFileSync(file, 'utf8') === shim
        : stat?.isSymbolicLink() && path.resolve(directory, fs.readlinkSync(file)) === entry;
      if (owned) fs.unlinkSync(file);
    } else {
      try {
        if (windows) fs.writeFileSync(file, shim, {flag: 'wx', mode: 0o755});
        else fs.symlinkSync(relative, file);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        break;
      }
    }
  }
}
