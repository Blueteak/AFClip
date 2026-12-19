// Persistent warm Electron daemon for transparent HTML graphic overlay rasterization.
// Renders ONLY HTML graphics (never video), supports both zero-paint Canvas ImageBitmap
// assets and transparent OSR DOM graphics, deduplicates identical frames, and packs
// unique overlays into a single binary file for gpu-compositor.exe.
const { app, BrowserWindow, protocol } = require('electron');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { performance } = require('node:perf_hooks');

const endpointFile = process.argv[2];
const codeVersion = process.argv[3] || '1';
const IDLE_MS = 10 * 60 * 1000;

app.commandLine.appendSwitch('force-device-scale-factor', '1');
app.commandLine.appendSwitch('force-color-profile', 'srgb');
app.commandLine.appendSwitch('force_high_performance_gpu');
app.setPath('userData', path.join(os.tmpdir(), 'afclip-graphic-daemon-profile'));
protocol.registerSchemesAsPrivileged([
  { scheme: 'afclip-graphic', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }
]);

const token = crypto.randomBytes(24).toString('hex');
const dynamicGraphics = { graphics: {} };
let server = null;
let lastActivity = Date.now();
let activeJobs = 0;
let jobQueue = Promise.resolve();
let tokenCounter = 1;
const windowPool = [];

async function getWindow(slot, width, height) {
  const captureHeight = height + 8;
  let entry = windowPool[slot];
  if (!entry || entry.win.isDestroyed()) {
    const win = new BrowserWindow({
      width,
      height: captureHeight,
      useContentSize: true,
      show: false,
      transparent: true,
      backgroundColor: '#00000000',
      webPreferences: {
        offscreen: true,
        backgroundThrottling: false,
        sandbox: false,
        nodeIntegration: false,
        contextIsolation: true,
        preload: path.join(__dirname, 'graphic-overlay-preload.cjs')
      }
    });
    win.webContents.setFrameRate(240);
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', e => e.preventDefault());
    win.webContents.on('will-frame-navigate', (e, details) => {
      if (details?.url && !details.url.startsWith('afclip-graphic:')) e.preventDefault();
    });
    entry = { win, width, captureHeight, pending: null };
    win.webContents.on('paint', (_event, _dirty, image) => {
      const req = entry.pending;
      if (!req) return;
      try {
        const bytes = image.toBitmap();
        if (bytes.length !== entry.width * entry.captureHeight * 4) return;
        const p = ((entry.captureHeight - 4) * entry.width + entry.width - 4) * 4;
        // Premultiplied BGRA on opaque token pixel (alpha = 255): B=bytes[p], G=bytes[p+1], R=bytes[p+2]
        if ((bytes[p + 2] | (bytes[p + 1] << 8) | (bytes[p] << 16)) !== req.token) return;
        entry.pending = null;
        req.resolve(Buffer.from(bytes.subarray(0, entry.width * (entry.captureHeight - 8) * 4)));
      } catch (e) {
        entry.pending = null;
        req.reject(e);
      }
    });
    await win.loadFile(path.join(__dirname, 'graphic-overlay.html'));
    windowPool[slot] = entry;
  } else if (entry.width !== width || entry.captureHeight !== captureHeight) {
    entry.width = width;
    entry.captureHeight = captureHeight;
    entry.win.setContentSize(width, captureHeight);
  }
  return entry;
}

async function rasterDomSlice(slot, cfg, sliceFrames) {
  const entry = await getWindow(slot, cfg.width, cfg.height);
  await entry.win.webContents.executeJavaScript(`window.initJob(${JSON.stringify({
    width: cfg.width,
    height: cfg.height,
    logicalWidth: cfg.logicalWidth,
    logicalHeight: cfg.logicalHeight,
    graphics: cfg.graphics,
    clips: cfg.clips
  })})`);

  const out = [];
  for (const f of sliceFrames) {
    const wanted = ++tokenCounter;
    let timer;
    const painted = new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        if (entry.pending?.token === wanted) entry.pending = null;
        reject(new Error(`Graphic frame ${f.frame} timed out`));
      }, 15000);
      entry.pending = { token: wanted, resolve, reject };
    });
    painted.catch(() => {});
    try {
      await entry.win.webContents.executeJavaScript(
        `window.renderDomFrame(${JSON.stringify(f.items)},${wanted})`
      );
      const buf = await painted;
      clearTimeout(timer);
      out.push({ frame: f.frame, buf, isBgra: 1, premultiplied: 1 });
    } catch (e) {
      clearTimeout(timer);
      entry.pending = null;
      throw e;
    }
  }
  return out;
}

async function handleRaster(reqBody) {
  const t0 = performance.now();
  const { width, height, logicalWidth, logicalHeight, graphics, clips, frames, packFile } = reqBody;
  dynamicGraphics.graphics = graphics;

  // Fast path: try zero-IPC canvas batch directly to packFile first.
  const entry0 = await getWindow(0, width, height);
  await entry0.win.webContents.executeJavaScript(`window.initJob(${JSON.stringify({
    width, height, logicalWidth, logicalHeight, graphics, clips
  })})`);
  const canvasRes = await entry0.win.webContents.executeJavaScript(
    `window.renderCanvasBatch(${JSON.stringify(frames)},${JSON.stringify(packFile)},1)`
  );
  if (canvasRes) {
    return {
      ok: true,
      overlays: canvasRes.overlays,
      frameMap: canvasRes.frameMap,
      uniqueCount: canvasRes.overlays.length,
      totalCount: frames.length,
      ms: performance.now() - t0
    };
  }

  // DOM graphic path: use 2 parallel windows with VSync disabled.
  const useTwo = frames.length >= 60;
  let rendered;
  if (useTwo) {
    const mid = Math.ceil(frames.length / 2);
    const [a, b] = await Promise.all([
      rasterDomSlice(0, { width, height, logicalWidth, logicalHeight, graphics, clips }, frames.slice(0, mid)),
      rasterDomSlice(1, { width, height, logicalWidth, logicalHeight, graphics, clips }, frames.slice(mid))
    ]);
    rendered = [...a, ...b];
  } else {
    rendered = await rasterDomSlice(0, { width, height, logicalWidth, logicalHeight, graphics, clips }, frames);
  }

  // Deduplicate identical consecutive frames (e.g., static title holds) and pack into one file.
  const overlays = [];
  const frameMap = {};
  const fd = fs.openSync(packFile, 'w');
  let offset = 0;
  let nextOvId = 1;
  let prevBuf = null, prevOvId = 0, prevMeta = '';

  try {
    for (const item of rendered) {
      const meta = `${item.isBgra}:${item.premultiplied}`;
      if (prevBuf && prevMeta === meta && Buffer.compare(item.buf, prevBuf) === 0) {
        frameMap[item.frame] = prevOvId;
        continue;
      }
      const ovId = nextOvId++;
      fs.writeSync(fd, item.buf);
      overlays.push({ id: ovId, width, height, offset, isBgra: item.isBgra, premultiplied: item.premultiplied });
      frameMap[item.frame] = ovId;
      offset += item.buf.length;
      prevBuf = item.buf;
      prevOvId = ovId;
      prevMeta = meta;
    }
  } finally {
    fs.closeSync(fd);
  }

  return {
    ok: true,
    overlays,
    frameMap,
    uniqueCount: overlays.length,
    totalCount: rendered.length,
    ms: performance.now() - t0
  };
}

function shutdown() {
  try {
    const cur = JSON.parse(fs.readFileSync(endpointFile, 'utf8'));
    if (cur.pid === process.pid) fs.rmSync(endpointFile, { force: true });
  } catch {}
  for (const entry of windowPool) {
    if (entry && !entry.win.isDestroyed()) entry.win.destroy();
  }
  if (server) server.close();
  app.exit(0);
}

app.whenReady().then(() => {
  require('./graphic-protocol.cjs')(protocol, dynamicGraphics);

  server = http.createServer(async (req, res) => {
    lastActivity = Date.now();
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
      return;
    }
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, pid: process.pid, codeVersion }));
      return;
    }
    if (req.method === 'POST' && req.url === '/shutdown') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      shutdown();
      return;
    }
    if (req.method === 'POST' && req.url === '/raster') {
      let body = '';
      for await (const chunk of req) body += chunk;
      activeJobs++;
      const work = jobQueue.then(() => handleRaster(JSON.parse(body)));
      jobQueue = work.then(() => {}, () => {});
      try {
        const result = await work;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      } finally {
        activeJobs--;
        lastActivity = Date.now();
      }
      return;
    }
    res.writeHead(404);
    res.end();
  });

  server.listen(0, '127.0.0.1', () => {
    const port = server.address().port;
    const info = { pid: process.pid, port, token, codeVersion };
    const tmp = `${endpointFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(info));
    fs.renameSync(tmp, endpointFile);
  });

  setInterval(() => {
    if (activeJobs === 0 && Date.now() - lastActivity > IDLE_MS) shutdown();
  }, 30000).unref();
});
