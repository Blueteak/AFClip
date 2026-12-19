// Detached machine-local warm pool of native gpu-compositor.exe workers.
// Eliminates D3D11/MediaFoundation/HLSL/NVENC cold-boot overhead across
// sequential `af-clip export` and `af-clip review` invocations.
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');

const exePath = process.argv[2];
const endpointFile = process.argv[3];
const exeMtime = Number(process.argv[4] || 0);
const POOL_SIZE = 3;
const IDLE_MS = 10 * 60 * 1000;

const token = crypto.randomBytes(24).toString('hex');
const workers = [];
const queue = [];
let activeJobs = 0;
let lastActivity = Date.now();
let shuttingDown = false;

function spawnWorker() {
  const child = spawn(exePath, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const rl = createInterface({ input: child.stdout });
  const worker = {
    child,
    busy: true,
    dead: false,
    pending: null,
    ready: null
  };
  let stderr = '';
  child.stderr.on('data', d => { stderr = (stderr + d.toString()).slice(-4096); });
  rl.on('line', line => {
    let msg;
    try { msg = JSON.parse(line); } catch (e) {
      if (worker.pending) { const p = worker.pending; worker.pending = null; p.reject(new Error(`Malformed worker reply: ${line}`)); }
      return;
    }
    if (worker.pending) {
      const p = worker.pending;
      worker.pending = null;
      p.resolve(msg);
    }
  });
  const onDeath = reason => {
    if (worker.dead) return;
    worker.dead = true;
    const idx = workers.indexOf(worker);
    if (idx >= 0) workers.splice(idx, 1);
    if (worker.pending) {
      const p = worker.pending;
      worker.pending = null;
      p.reject(new Error(`GPU compositor worker exited (${reason}): ${stderr}`));
    }
    pump();
  };
  child.on('error', e => onDeath(e.message));
  child.on('exit', code => onDeath(`code ${code}`));

  worker.ready = new Promise((resolve, reject) => {
    worker.pending = {
      resolve: msg => {
        if (msg.ready) { worker.busy = false; resolve(worker); pump(); }
        else reject(new Error('Unexpected worker boot reply'));
      },
      reject
    };
  });
  workers.push(worker);
  return worker;
}

function sendRender(worker, planPath) {
  worker.busy = true;
  return new Promise((resolve, reject) => {
    worker.pending = {
      resolve: msg => {
        worker.busy = false;
        pump();
        if (msg.ok) resolve(msg);
        else reject(new Error(msg.error || 'GPU compositor render failed'));
      },
      reject: err => {
        worker.busy = false;
        pump();
        reject(err);
      }
    };
    worker.child.stdin.write(`render ${JSON.stringify(planPath.replaceAll('\\', '/'))}\n`);
  });
}

function pump() {
  while (queue.length) {
    const free = workers.find(w => !w.dead && !w.busy);
    if (free) {
      const task = queue.shift();
      sendRender(free, task.planPath).then(task.resolve, task.reject);
      continue;
    }
    if (workers.length < POOL_SIZE) {
      const w = spawnWorker();
      w.ready.catch(() => {});
      return;
    }
    return;
  }
}

function runRender(planPath) {
  return new Promise((resolve, reject) => {
    queue.push({ planPath, resolve, reject });
    pump();
  });
}

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    const cur = JSON.parse(fs.readFileSync(endpointFile, 'utf8'));
    if (cur.pid === process.pid) fs.rmSync(endpointFile, { force: true });
  } catch {}
  for (const w of [...workers]) {
    try { w.child.stdin.write('quit\n'); } catch {}
    try { w.child.kill(); } catch {}
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 500).unref();
}

const server = http.createServer(async (req, res) => {
  lastActivity = Date.now();
  if (req.headers.authorization !== `Bearer ${token}`) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
    return;
  }
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, pid: process.pid, exePath, exeMtime, workers: workers.length }));
    return;
  }
  if (req.method === 'POST' && req.url === '/shutdown') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    shutdown();
    return;
  }
  if (req.method === 'POST' && req.url === '/render') {
    let body = '';
    for await (const chunk of req) body += chunk;
    activeJobs++;
    try {
      const { planPath } = JSON.parse(body);
      const result = await runRender(planPath);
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
  const info = { pid: process.pid, port, token, exePath, exeMtime };
  const tmp = `${endpointFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(info));
  fs.renameSync(tmp, endpointFile);
  // Pre-warm one worker immediately so the first render has zero D3D11 boot delay.
  spawnWorker().ready.catch(() => {});
});

setInterval(() => {
  if (activeJobs === 0 && queue.length === 0 && Date.now() - lastActivity > IDLE_MS) {
    shutdown();
  }
}, 30000).unref();

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
