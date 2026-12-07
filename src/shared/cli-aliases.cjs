const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const editorNames = ['af-clip', 'afclip'];
const windows = process.platform === 'win32';

// Check the destination even when it isn't on PATH yet. Finder may also
// start the installer with a shorter PATH than the user's terminal.
function occupiedCommand(name, directory, bundledLauncher) {
  const directories = [directory, ...(process.env.PATH || '').split(path.delimiter)];
  if (process.platform === 'darwin') {
    directories.push('/usr/bin', '/usr/local/bin', '/opt/homebrew/bin', path.join(os.homedir(), '.local/bin'));
  }
  const extensions = windows
    ? ['', '.ps1', ...(process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';')]
    : [''];
  for (const entry of new Set(directories)) {
    const dir = windows ? entry.replace(/^"|"$/g, '') : entry;
    for (const extension of extensions) {
      const file = path.resolve(dir, name + extension);
      if (bundledLauncher && path.relative(bundledLauncher, file) === '') continue;
      try {
        if (path.relative(dir, directory) === '') fs.lstatSync(file);
        else {
          if (!fs.statSync(file).isFile()) continue;
          fs.accessSync(file, windows ? fs.constants.F_OK : fs.constants.X_OK);
        }
        return file;
      } catch (error) {
        if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes(error.code)) throw error;
      }
    }
  }
}

module.exports = {editorNames, occupiedCommand};
