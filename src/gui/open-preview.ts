import { spawn } from 'node:child_process';
import runtime from '../shared/runtime.cjs';

export function openPreview(projectDir: string) {
  const launch = runtime.electron('editor', [projectDir, '--preview']);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(launch.binary, launch.args, {
    env, detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  return new Promise<{pid: number}>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      finish(new Error('Timed out opening the preview window'));
    }, 45000);
    child.once('error', finish);
    child.once('exit', (code, signal) => finish(new Error(`Preview closed before opening (${signal || code})`)));
    child.on('message', (message: {type?: string, message?: string}) => {
      if (message?.type === 'project-ready') finish();
      if (message?.type === 'project-error') finish(new Error(message.message));
    });
    function finish(error?: Error) {
      clearTimeout(timer);
      if (child.connected) child.disconnect();
      child.unref();
      if (error) reject(error);
      else resolve({pid: child.pid!});
    }
  });
}
