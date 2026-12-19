// Client for the persistent warm headless Electron graphic overlay daemon.
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const runtime = require('../shared/runtime.cjs');

const ENDPOINT_FILE = path.join(os.tmpdir(), 'afclip-graphic-daemon.json');

function computeCodeVersion() {
  const files = [
    path.join(__dirname, 'graphic-daemon-app.cjs'),
    path.join(__dirname, 'graphic-overlay.html'),
    path.join(__dirname, 'graphic-overlay-preload.cjs'),
    path.join(__dirname, 'graphic-protocol.cjs'),
    path.join(__dirname, 'asset-bridge.js')
  ];
  return files.map(f => Math.floor(fs.statSync(f).mtimeMs)).join('-');
}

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
          else reject(new Error(parsed.error || `Graphic daemon HTTP ${res.statusCode}`));
        } catch {
          reject(new Error(`Graphic daemon invalid JSON: ${data}`));
        }
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function readLiveEndpoint(codeVersion) {
  if (!fs.existsSync(ENDPOINT_FILE)) return null;
  try {
    const info = JSON.parse(fs.readFileSync(ENDPOINT_FILE, 'utf8'));
    const health = await httpRequest(info.port, info.token, 'GET', '/health');
    if (health.ok && health.codeVersion === codeVersion) return info;
    await httpRequest(info.port, info.token, 'POST', '/shutdown').catch(() => {});
  } catch {}
  return null;
}

let starting = null;

async function ensureGraphicDaemon() {
  const codeVersion = computeCodeVersion();
  const existing = await readLiveEndpoint(codeVersion);
  if (existing) return existing;

  if (!starting) {
    starting = (async () => {
      const launch = runtime.electron('graphic-daemon', [ENDPOINT_FILE, codeVersion]);
      const env = { ...process.env };
      delete env.ELECTRON_RUN_AS_NODE;
      const child = spawn(launch.binary, launch.args, {
        detached: true,
        windowsHide: true,
        stdio: 'ignore',
        env
      });
      child.unref();

      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 40));
        const ep = await readLiveEndpoint(codeVersion);
        if (ep) return ep;
      }
      throw new Error('Timed out waiting for graphic overlay daemon');
    })().finally(() => { starting = null; });
  }
  return starting;
}

async function rasterGraphics(payload) {
  const ep = await ensureGraphicDaemon();
  return httpRequest(ep.port, ep.token, 'POST', '/raster', payload);
}

async function streamGraphicChunk(payload) {
  const ep = await ensureGraphicDaemon();
  return httpRequest(ep.port, ep.token, 'POST', '/stream-chunk', payload);
}

module.exports = { ensureGraphicDaemon, rasterGraphics, streamGraphicChunk };
