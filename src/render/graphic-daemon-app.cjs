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
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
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
const sharedPool = [];
const SHARED_POOL_SIZE = 3;
const sharedWaiters = [];

function spawnGpuChild(exePath) {
  const child = spawn(exePath, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const rl = createInterface({ input: child.stdout });
  let stderr = '';
  child.stderr.on('data', d => { stderr = (stderr + d.toString()).slice(-4096); });
  const gpu = { child, exePath, dead: false, pending: null };
  rl.on('line', line => {
    let msg;
    try { msg = JSON.parse(line); } catch {
      if (gpu.pending) { const p = gpu.pending; gpu.pending = null; p.reject(new Error(`Malformed GPU reply: ${line}`)); }
      return;
    }
    if (gpu.pending) { const p = gpu.pending; gpu.pending = null; p.resolve(msg); }
  });
  const onDeath = reason => {
    gpu.dead = true;
    if (gpu.pending) { const p = gpu.pending; gpu.pending = null; p.reject(new Error(`GPU child exited (${reason}): ${stderr}`)); }
  };
  child.on('error', e => onDeath(e.message));
  child.on('exit', c => onDeath(`code ${c}`));
  gpu.cmd = line => new Promise((resolve, reject) => {
    if (gpu.dead) { reject(new Error('GPU child is dead')); return; }
    gpu.pending = { resolve, reject };
    child.stdin.write(line + '\n');
  });
  gpu.ready = new Promise((resolve, reject) => {
    gpu.pending = { resolve: m => m.ready ? resolve(gpu) : reject(new Error('Unexpected GPU boot reply')), reject };
  });
  return gpu;
}

async function acquireSharedSlot(exePath, width, height) {
  const captureHeight = height + 8;
  let slot = sharedPool.find(s => !s.busy);
  if (!slot && sharedPool.length < SHARED_POOL_SIZE) {
    slot = { id: sharedPool.length, busy: true, win: null, gpu: null, width: 0, captureHeight: 0, pending: null, busyTex: false, queuedTex: null };
    sharedPool.push(slot);
  }
  if (!slot) {
    slot = await new Promise(resolve => sharedWaiters.push(resolve));
  }
  slot.busy = true;
  if (!slot.gpu || slot.gpu.dead || slot.gpu.exePath !== exePath) {
    if (slot.gpu && !slot.gpu.dead) { try { slot.gpu.child.stdin.write('quit\n'); slot.gpu.child.kill(); } catch {} }
    slot.gpu = spawnGpuChild(exePath);
    await slot.gpu.ready;
  }
  if (!slot.win || slot.win.isDestroyed()) {
    const win = new BrowserWindow({
      width, height: captureHeight, useContentSize: true, show: false,
      transparent: true, backgroundColor: '#00000000',
      webPreferences: {
        offscreen: { useSharedTexture: true },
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
    slot.win = win;
    slot.width = width;
    slot.captureHeight = captureHeight;
    const consume = async texture => {
      if (!slot.pending) { texture.release(); return; }
      if (slot.busyTex) { slot.queuedTex?.release(); slot.queuedTex = texture; return; }
      slot.busyTex = true;
      const req = slot.pending;
      try {
        const handle = texture.textureInfo?.handle?.ntHandle;
        if (!handle || handle.length !== 8) throw new Error('Shared texture NT handle unavailable');
        const ack = await slot.gpu.cmd(`stream_overlay ${handle.readBigUInt64LE().toString(16)} ${req.token}`);
        if (!ack.ok) throw new Error(ack.error || 'stream_overlay failed');
        if (ack.accepted) { slot.pending = null; req.resolve(ack); }
      } catch (e) {
        if (slot.pending === req) slot.pending = null;
        req.reject(e);
      } finally {
        texture.release();
        slot.busyTex = false;
        if (slot.queuedTex) { const next = slot.queuedTex; slot.queuedTex = null; consume(next); }
      }
    };
    win.webContents.on('paint', e => { if (e.texture) consume(e.texture); });
    await win.loadFile(path.join(__dirname, 'graphic-overlay.html'));
  } else if (slot.width !== width || slot.captureHeight !== captureHeight) {
    slot.width = width;
    slot.captureHeight = captureHeight;
    slot.win.setContentSize(width, captureHeight);
  }
  return slot;
}

function releaseSharedSlot(slot) {
  slot.queuedTex?.release();
  slot.queuedTex = null;
  slot.pending = null;
  if (sharedWaiters.length) {
    const next = sharedWaiters.shift();
    next(slot);
  } else {
    slot.busy = false;
  }
}

async function handleStreamChunk(reqBody) {
  const t0 = performance.now();
  const { exePath, planPath, width, height, logicalWidth, logicalHeight, graphics, clips, graphicFrames, totalFrames } = reqBody;
  Object.assign(dynamicGraphics.graphics, graphics);
  const slot = await acquireSharedSlot(exePath, width, height);
  try {
    const beginAck = await slot.gpu.cmd(`stream_begin ${process.pid} ${JSON.stringify(planPath.replaceAll('\\', '/'))}`);
    if (!beginAck.ok) throw new Error(beginAck.error || 'stream_begin failed');

    await slot.win.webContents.executeJavaScript(`window.initJob(${JSON.stringify({
      width, height, logicalWidth, logicalHeight, graphics, clips
    })})`);

    const graphicMap = new Map(graphicFrames.map(g => [g.localFrame, g.items]));
    let f = 0;
    while (f < totalFrames) {
      if (!graphicMap.has(f)) {
        const runStart = f;
        while (f < totalFrames && !graphicMap.has(f)) f++;
        const ack = await slot.gpu.cmd(`stream_video ${f - runStart}`);
        if (!ack.ok) throw new Error(ack.error || 'stream_video failed');
        continue;
      }
      const items = graphicMap.get(f);
      const wanted = ++tokenCounter;
      let timer;
      const painted = new Promise((resolve, reject) => {
        timer = setTimeout(() => {
          if (slot.pending?.token === wanted) slot.pending = null;
          reject(new Error(`Shared graphic frame ${f} timed out`));
        }, 15000);
        slot.pending = { token: wanted, resolve, reject };
      });
      painted.catch(() => {});
      try {
        await slot.win.webContents.executeJavaScript(`window.renderSharedFrame(${JSON.stringify(items)},${wanted})`);
        await painted;
      } finally {
        clearTimeout(timer);
      }
      f++;
    }

    const endAck = await slot.gpu.cmd('stream_end');
    if (!endAck.ok) throw new Error(endAck.error || 'stream_end failed');
    return { ok: true, frames: endAck.frames, ms: performance.now() - t0 };
  } finally {
    releaseSharedSlot(slot);
  }
}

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
  for (const slot of sharedPool) {
    if (slot.win && !slot.win.isDestroyed()) slot.win.destroy();
    if (slot.gpu && !slot.gpu.dead) { try { slot.gpu.child.stdin.write('quit\n'); slot.gpu.child.kill(); } catch {} }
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
    if (req.method === 'POST' && req.url === '/stream-chunk') {
      let body = '';
      for await (const chunk of req) body += chunk;
      activeJobs++;
      try {
        const result = await handleStreamChunk(JSON.parse(body));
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
