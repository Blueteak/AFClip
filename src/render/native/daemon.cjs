// Client for the persistent warm native GPU compositor daemon pool.
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const buildCompositor = require('./build-compositor.cjs');

const ENDPOINT_FILE = path.join(os.tmpdir(), 'afclip-gpu-daemon.json');

function httpRequest(port, token, method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: urlPath,
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {})
      }
    }, res => {
      let data = '';
      res.on('data', d => { data += d; });
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data || '{}');
          if (res.statusCode >= 200 && res.statusCode < 300) resolve(parsed);
          else reject(new Error(parsed.error || `GPU daemon HTTP ${res.statusCode}`));
        } catch (e) {
          reject(new Error(`GPU daemon invalid JSON: ${data}`));
        }
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function readLiveEndpoint(exePath, exeMtime) {
  if (!fs.existsSync(ENDPOINT_FILE)) return null;
  try {
    const info = JSON.parse(fs.readFileSync(ENDPOINT_FILE, 'utf8'));
    const health = await httpRequest(info.port, info.token, 'GET', '/health');
    if (health.ok && health.exePath === exePath && Number(health.exeMtime) === exeMtime) {
      return info;
    }
    // Stale binary: ask old daemon to shut down cleanly.
    await httpRequest(info.port, info.token, 'POST', '/shutdown').catch(() => {});
  } catch {}
  return null;
}

let starting = null;

async function ensureDaemon() {
  const exePath = await buildCompositor();
  if (!exePath) return null;
  const exeMtime = Math.floor(fs.statSync(exePath).mtimeMs);
  const existing = await readLiveEndpoint(exePath, exeMtime);
  if (existing) return existing;

  if (!starting) {
    starting = (async () => {
      const serverScript = path.join(__dirname, 'gpu-daemon-server.cjs');
      const env = { ...process.env };
      delete env.ELECTRON_RUN_AS_NODE;
      const child = spawn(process.execPath, [serverScript, exePath, ENDPOINT_FILE, String(exeMtime)], {
        detached: true,
        windowsHide: true,
        stdio: 'ignore',
        env
      });
      child.unref();

      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 25));
        const ep = await readLiveEndpoint(exePath, exeMtime);
        if (ep) return ep;
      }
      throw new Error('Timed out waiting for native GPU compositor daemon');
    })().finally(() => { starting = null; });
  }
  return starting;
}

async function renderNativePlan(planPath) {
  const ep = await ensureDaemon();
  if (!ep) return null;
  return httpRequest(ep.port, ep.token, 'POST', '/render', { planPath });
}

module.exports = { ensureDaemon, renderNativePlan };
