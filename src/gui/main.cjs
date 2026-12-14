const runtime = require('../shared/runtime.cjs');
const lifecycle = require('../shared/lifecycle.cjs');
const projectDialogs = require('../desktop/projects.cjs');
const { app, BrowserWindow, Menu, ipcMain, dialog, protocol, shell, clipboard, screen } = require('electron');
const { execFile } = require('node:child_process');
const { once } = require('node:events');
const { promisify } = require('node:util');
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const execFileAsync = promisify(execFile);

// Renaming the checkout's macOS runtime must not move the existing editor profile.
if (process.platform === 'darwin' && !app.isPackaged) {
  app.setPath('userData', path.join(app.getPath('appData'), 'Electron'));
}

protocol.registerSchemesAsPrivileged([{ scheme: 'afclip-media', privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true, corsEnabled:true } },
  { scheme: 'afclip-graphic', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }]);
const args = process.argv.slice(2);
let projectDir = args[0] && !args[0].startsWith('--') ? path.resolve(args[0]) : undefined;
let previewWindow = args.includes('--preview');
const editorSize = {width:1460, height:940, minWidth:1080, minHeight:680};
const workspace = () => ({role:'editor', project:projectDir, ...(previewWindow ? {preview:true} : {})});
const option = name => { const index = args.indexOf(name); return index < 0 ? undefined : args[index + 1]; };
let window, endpoint, streamController, captureTimer, captured = false;
let previewSession, previewGeneration = 0;
let mediaLibraryEndpoint, raster, sourceMedia;
let switchingProject = false, ipcBlocked = false;
const pendingRequests = new Set();
const previewFiles = new Map();
const previewGraphics = { graphics: {} };
const files = new Map();
const sourceFiles = new Map(), libraryResources = new Map();
const outputs = new Set();
function grantSourceFile(file) {
  const id = createHash('sha256').update(path.resolve(file)).digest('hex');
  sourceFiles.set(id, path.resolve(file));
  return `afclip-media://${id}/source`;
}
function grantLibraryResource(route, ep) {
  const url = new URL(route, ep.url), base = new URL(ep.url);
  if (url.origin !== base.origin || !/^\/v1\/(media|artifacts)\//.test(url.pathname)) throw new Error('Invalid library media resource');
  const token = new URL(ep.readerGui).searchParams.get('token');
  const id = createHash('sha256').update(url.href + token).digest('hex');
  libraryResources.set(id, { url: url.href, token });
  return `afclip-media://${id}/library`;
}
async function getMediaLibraryEndpoint() {
  if (!mediaLibraryEndpoint) {
    mediaLibraryEndpoint = execFileAsync(runtime.node, [path.resolve(__dirname, '../library/cli.ts'), 'endpoint'], { windowsHide:true, timeout:15000 })
      .then(result => JSON.parse(result.stdout).result).catch(error => { mediaLibraryEndpoint = null; throw error; });
  }
  return mediaLibraryEndpoint;
}
app.commandLine.appendSwitch('force-color-profile', 'srgb');
// Chromium 152's DirectComposition VSync fallback sleeps for a rounded-up 17 ms
// on this Windows setup, delivering only ~56 fps. Use the GPU-backed EGL window
// compositor with Chromium's deadline scheduler instead of that hardware wait.
// This changes only the editor process; export workers retain their own settings.
const presentation = option('--presentation') || process.env.AFCLIP_PRESENTATION || (process.platform === 'win32' ? 'compatibility' : 'default');
if (!['default', 'compatibility', 'direct-composition'].includes(presentation)) throw new Error('Unknown presentation mode');
if (process.platform === 'win32' && presentation === 'compatibility') {
  app.commandLine.appendSwitch('disable-direct-composition');
  app.commandLine.appendSwitch('disable-gpu-vsync');
}

async function request(route, payload) {
  const response = await fetch(endpoint.url + route, {
    method: payload ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${endpoint.token}`, ...(payload ? { 'Content-Type': 'application/json' } : {}) },
    body: payload ? JSON.stringify(payload) : undefined,
    signal: payload?.command === 'collect' ? undefined : AbortSignal.timeout(30000),
  });
  const reply = await response.json();
  if (!reply.ok) throw new Error(`${reply.error?.code || 'Command failed'}: ${reply.error?.message || response.statusText}`);
  allowOutputs(reply.result);
  return reply.result;
}

function allowOutputs(value) {
  if (!value || typeof value !== 'object') return;
  if (typeof value.output === 'string' && path.isAbsolute(value.output)) outputs.add(path.resolve(value.output));
  for (const item of Object.values(value)) if (item && typeof item === 'object') allowOutputs(item);
}

function checkSender(event) {
  if (event.sender !== window?.webContents || event.senderFrame !== window.webContents.mainFrame) throw new Error('Unknown window');
}

function handle(name, fn) {
  ipcMain.handle(`afclip:${name}`, async (event, ...values) => {
    checkSender(event);
    lifecycle.assertAvailable();
    if (ipcBlocked) throw new Error('Project is switching');
    const work = Promise.resolve().then(() => fn(...values));
    // Switching waits for existing operations, never for its own IPC request.
    const tracked = !['open-project', 'new-project', 'updates'].includes(name);
    if (tracked) pendingRequests.add(work);
    try { return await work; }
    finally { pendingRequests.delete(work); }
  });
}

async function connectProject(destination) {
  const result = await execFileAsync(runtime.node, [path.resolve(__dirname, '../cli.ts'), 'endpoint', destination], { windowsHide: true, timeout: 30000, maxBuffer: 4 * 1024 * 1024 });
  const reply = JSON.parse(result.stdout.trim());
  if (!reply.ok || !reply.result?.url || !reply.result?.token) throw new Error(reply.error?.message || 'Could not connect to project');
  const parsed = new URL(reply.result.url);
  if (parsed.hostname !== '127.0.0.1' || parsed.protocol !== 'http:') throw new Error('The project endpoint must be local');
  return reply.result;
}

async function rememberProject() {
  const file = path.join(app.getPath('userData'), 'last-project.json');
  try {
    await fs.mkdir(path.dirname(file), { recursive: true });
    const temporary = `${file}.${process.pid}.tmp`;
    await fs.writeFile(temporary, JSON.stringify({ path: projectDir }));
    await fs.rename(temporary, file);
  } catch (error) { console.warn('Could not save last project:', error.message); }
}

function bindProject() {
  previewSession = new (require('./preview-session.cjs'))(projectDir,
    value => { if (!window.isDestroyed()) window.webContents.send('afclip:preview', value); },
    (file, id) => { previewFiles.set(id, file); return `afclip-media://${id}/asset`; },
    graphics => { raster.close(); previewGraphics.graphics = structuredClone(graphics); },
    id => previewFiles.delete(id));
  sourceMedia = require('../shared/source-media.cjs')({
    projectDir, inspect: () => request('/inspect'), libraryEndpoint: getMediaLibraryEndpoint,
    grantFile: grantSourceFile, grantLibrary: grantLibraryResource,
    invalidateLibrary: () => { mediaLibraryEndpoint = null; },
  });
}

async function switchProject(destination) {
  if (switchingProject) throw new Error('Project is already switching');
  switchingProject = true;
  try {
    // A failed connection leaves the current editor intact.
    const nextEndpoint = await connectProject(destination);
    ipcBlocked = true;
    await Promise.allSettled([...pendingRequests]);
    streamController?.abort();
    previewGeneration++;
    previewSession.close();
    raster.close();
    // Unload the old renderer before exposing the new project's IPC state.
    await window.loadURL('about:blank');
    files.clear(); sourceFiles.clear(); libraryResources.clear(); outputs.clear();
    previewFiles.clear(); previewGraphics.graphics = {};
    projectDir = destination;
    endpoint = nextEndpoint;
    bindProject();
    ipcBlocked = false;
    await window.loadFile(path.join(__dirname, 'index.html'));
    await watchEvents();
    await rememberProject();
    return { path: destination };
  } finally { ipcBlocked = false; switchingProject = false; }
}

async function watchEvents(asPreview = previewWindow) {
  const controller = new AbortController();
  const headers = { Authorization: `Bearer ${endpoint.token}` };
  if (asPreview) headers['X-AFClip-Preview-Pid'] = String(process.pid);
  const response = await fetch(endpoint.url + '/events', { headers, signal: controller.signal });
  if (!response.ok) throw new Error(`Project connection returned ${response.status}`);
  streamController?.abort();
  streamController = controller;
  void readEvents(response, controller);
}

async function readEvents(response, controller) {
  try {
    const decoder = new TextDecoder();
    let pending = '';
    for await (const bytes of response.body) {
      if (controller.signal.aborted) return;
      pending += decoder.decode(bytes, { stream: true }).replace(/\r\n/g, '\n');
      let boundary;
      while ((boundary = pending.indexOf('\n\n')) >= 0) {
        const block = pending.slice(0, boundary); pending = pending.slice(boundary + 2);
        const name = block.match(/^event: ?(.+)$/m)?.[1] || 'message';
        const data = block.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
        if (!data) continue;
        const value = JSON.parse(data);
        if (name === 'preview-refresh') {
          if (!previewWindow || window.isDestroyed()) continue;
          if (window.isMinimized()) window.restore();
          window.show();
          window.focus();
        }
        allowOutputs(value);
        if (!window?.isDestroyed()) window.webContents.send('afclip:event', { type: name, value });
      }
    }
  } catch (error) {
    if (!controller.signal.aborted && !window?.isDestroyed()) window.webContents.send('afclip:event', { type: 'disconnected', value: { message: error.message } });
  }
}

async function capture() {
  if (captured || !option('--capture') || !window || window.isDestroyed()) return;
  captured = true;
  clearTimeout(captureTimer);
  const destination = path.resolve(option('--capture'));
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.writeFile(destination, (await window.webContents.capturePage()).toPNG());
  console.log(JSON.stringify({ capture: destination }));
  if (args.includes('--quit-after-capture')) { previewSession?.close(); streamController?.abort(); app.exit(0); }
}

app.whenReady().then(async () => {
  await lifecycle.register('editor', {busy: () => pendingRequests.size > 0 || switchingProject, close: () => app.quit(), workspace});
  const lastProjectFile = path.join(app.getPath('userData'), 'last-project.json');
  if (!projectDir) {
    try {
      const saved = JSON.parse(await fs.readFile(lastProjectFile, 'utf8'));
      if (typeof saved.path === 'string' && path.isAbsolute(saved.path)) {
        await fs.access(path.join(saved.path, 'project.json'));
        projectDir = saved.path;
      }
    } catch (error) {
      if (error.code !== 'ENOENT') console.warn('Could not restore last project:', error.message);
    }
    if (!projectDir) {
      projectDir = await projectDialogs.firstLaunch();
      if (!projectDir) {app.quit(); return;}
    }
  }
  while (true) {
    try {
      await fs.access(path.join(projectDir, 'project.json')).catch(() => {
        throw new Error(`Choose a project folder containing a readable project.json: ${projectDir}`);
      });
      endpoint = await connectProject(projectDir);
      break;
    } catch (error) {
      if (previewWindow || !runtime.packaged || args.includes('--quit-after-capture')) throw error;
      await dialog.showMessageBox({type:'error',message:'Could not open project',detail:projectDialogs.commandError(error),buttons:['OK']});
      projectDir = await projectDialogs.firstLaunch();
      if (!projectDir) {app.quit(); return;}
    }
  }
  require('../render/graphic-protocol.cjs')(protocol, previewGraphics);
  raster=require('../render/asset-raster.cjs')(()=>previewGraphics.graphics);
  handle('asset-raster',data=>raster.render(data));
  app.on('before-quit',()=>raster.close());

  protocol.handle('afclip-media', async req => {
    const id = new URL(req.url).hostname;
    const remote = libraryResources.get(id);
    if (remote) {
      try {
        const headers = { Authorization: `Bearer ${remote.token}` };
        if (req.headers.has('range')) headers.Range = req.headers.get('range');
        const response = await fetch(remote.url, { method: req.method, headers, signal: req.signal });
        const forwarded = new Headers();
        for (const name of ['Content-Type', 'Content-Length', 'Content-Range', 'Accept-Ranges']) if (response.headers.has(name)) forwarded.set(name, response.headers.get(name));
        forwarded.set('Access-Control-Allow-Origin', 'file://');
        return new Response(response.body, { status: response.status, headers: forwarded });
      } catch { return new Response('Library media unavailable', { status: 502 }); }
    }
    const file = files.get(id) || previewFiles.get(id) || sourceFiles.get(id);
    if (!file) return new Response('Not found', { status: 404 });
    // Chromium needs real byte-range responses to seek a mixed WAV or export.
    let stat;
    try { stat = await fs.stat(file); } catch { return new Response('Not found', { status: 404 }); }
    const range = req.headers.get('range');
    let start = 0, end = stat.size - 1;
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (!match || (!match[1] && !match[2])) return new Response(null, { status: 416 });
      if (!match[1]) start = Math.max(0, stat.size - Number(match[2]));
      else { start = Number(match[1]); if (match[2]) end = Math.min(end, Number(match[2])); }
      if (start > end || start >= stat.size) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${stat.size}` } });
    }
    const type = { '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.flac': 'audio/flac', '.ogg': 'audio/ogg', '.mp4': 'video/mp4', '.mov': 'video/mp4', '.webm': 'video/webm', '.mkv': 'video/x-matroska', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' }[path.extname(file).toLowerCase()] || 'application/octet-stream';
    const headers = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Length': String(end - start + 1), 'Access-Control-Allow-Origin':'file://',
      ...(range ? { 'Content-Range': `bytes ${start}-${end}/${stat.size}` } : {}) };
    const stream = req.method === 'HEAD' ? null : require('node:stream').Readable.toWeb(require('node:fs').createReadStream(file, { start, end }));
    return new Response(stream, { status: range ? 206 : 200, headers });
  });

  // The renderer owns every shortcut, so drop Electron's default menu accelerators (reload, devtools, close).
  Menu.setApplicationMenu(null);
  const size = previewWindow ? {width:800, height:540, minWidth:480, minHeight:300} : editorSize;
  window = new BrowserWindow({ ...size, backgroundColor: '#191919', title: 'AFClip', show: false,
    icon: path.resolve(__dirname, '../../assets/icons', process.platform === 'win32' ? 'afclip.ico' : 'afclip.png'),
    titleBarStyle: 'hidden', titleBarOverlay: { color: '#191919', symbolColor: '#bdbdbd', height: 36 },
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.on('console-message', details => { if (details.level === 'error' || details.level === 'warning') console.error('GUI:', details.message); });
  bindProject();
  handle('expand-editor', async () => {
    if (!previewWindow) return;
    await watchEvents(false);
    previewWindow = false;
    const area = screen.getDisplayMatching(window.getBounds()).workArea;
    const width = Math.min(editorSize.width, area.width), height = Math.min(editorSize.height, area.height);
    window.setMinimumSize(Math.min(editorSize.minWidth, width), Math.min(editorSize.minHeight, height));
    if (!window.isMaximized() && !window.isFullScreen()) {
      window.setBounds({width, height, x:area.x + Math.floor((area.width-width)/2), y:area.y + Math.floor((area.height-height)/2)});
    }
    await rememberProject();
  });
  handle('preview-open', async mode => {
    if (!['gpu', 'software'].includes(mode)) throw new Error('Invalid preview mode');
    const generation = ++previewGeneration;
    raster.close(); previewFiles.clear(); previewGraphics.graphics = {};
    const state = await request('/inspect');
    if (generation !== previewGeneration) return { id: null, revision: state.project.revision };
    return previewSession.open(state.project, mode);
  });
  handle('preview-close', () => { previewGeneration++; raster.close(); previewFiles.clear(); previewGraphics.graphics = {}; previewSession.close(); });
  handle('preview-audio', async ({ sessionId, revision }) => {
    const state = await request('/inspect');
    if (state.project.revision !== revision) throw new Error('Project changed while preparing audio');
    return previewSession.audio(sessionId, state.project);
  });
  ipcMain.on('afclip:preview-frame', (event, value) => { checkSender(event); if (!ipcBlocked) previewSession.frame(value); });
  handle('inspect', () => request('/inspect'));
  handle('media-thumbnail', id => sourceMedia.thumbnail(id));
  handle('source-preview', id => sourceMedia.preview(id));
  handle('source-waveform', (id, options) => sourceMedia.waveform(id, options));
  handle('copy-text', text => {
    if (typeof text !== 'string' || text.length > 10000) throw new Error('Invalid clipboard text');
    clipboard.writeText(text);
  });
  handle('waveform', async id => {
    const { project } = await request('/inspect');
    const clip = project.clips.find(c => c.id === id);
    const media = clip && project.media.find(m => m.id === clip.mediaId);
    if (!media || !['audio', 'video'].includes(media.kind) || media.metadata?.hasAudio === false) throw new Error('Clip has no audio');
    const seconds = t => t.num / t.den;
    const { sourceAt } = require('../render/timeline.cjs');
    const start = seconds(clip.sourceIn), duration = seconds(clip.duration), span = sourceAt(clip, duration) - start;
    if (!span) return new Float32Array(2048);
    const peaks = await require('../render/waveform.cjs').waveform(path.resolve(projectDir, media.path), start, span);
    if (clip.timing?.rate === undefined) return peaks;
    return peaks.map((_, i) => {
      const t = duration * (i + .5) / peaks.length;
      const bin = Math.floor((sourceAt(clip,t)-start) / span * peaks.length);
      return sourceAt(clip,t,true) > 0 ? peaks[Math.min(peaks.length-1,bin)] : 0;
    });
  });
  handle('library', async (id, folder) => {
    await request('/command', {command:'library-sync'});
    const result = await execFileAsync(runtime.node, [path.resolve(__dirname, '../library/cli.ts'), 'endpoint'], { windowsHide:true });
    const ep = JSON.parse(result.stdout).result;
    const url = new URL(ep.gui);
    if (id) url.searchParams.set('asset', id);
    if (folder) url.searchParams.set('folder', folder);
    const env = {...process.env}; delete env.ELECTRON_RUN_AS_NODE;
    const launch = runtime.electron('library', ['--project',projectDir,url.toString()]);
    const child = require('node:child_process').spawn(launch.binary, launch.args, { windowsHide:true, detached:true, stdio:'ignore', env });
    await once(child, 'spawn');
    child.unref(); return {opened:true};
  });
  handle('edit-library', async id => {
    const {project} = await request('/inspect');
    if (!project.media.some(m => m.metadata?.library?.assetId === id)) throw new Error('Asset is not in this project');
    await execFileAsync(runtime.node, [path.resolve(__dirname, '../library/cli.ts'), 'gui', '--id', id], {windowsHide:true});
    return {opened:true};
  });
  handle('library-media', async () => {
    const { project } = await request('/inspect');
    if (!project.media.some(m => m.metadata?.library)) return {};
    try {
      return await require('./library-media.cjs')(project.media, await getMediaLibraryEndpoint());
    } catch (error) { mediaLibraryEndpoint = null; throw error; }
  });
  handle('command', payload => {
    if (!payload || !['asset-duplicate', 'asset-builtin', 'text-fields', 'text-set', 'graphic-source', 'apply', 'undo', 'redo', 'status', 'cancel', 'checkpoint', 'checkpoints', 'restore', 'library-import', 'library-sync', 'source-insert', 'source-prepare', 'source-jobs', 'source-cancel', 'generation-start', 'generation-status', 'generation-voices', 'generation-select', 'generation-accept'].includes(payload.command)) throw new Error('Unsupported editor command');
    return request('/command', payload);
  });
  handle('new-project', async () => {
    const destination = await projectDialogs.create(window,path.dirname(projectDir));
    return destination ? switchProject(destination) : null;
  });
  handle('open-project', async () => {
    const destination = await projectDialogs.open(window,path.dirname(projectDir));
    return destination ? switchProject(destination) : null;
  });
  handle('collect', async revision => {
    const selected = await dialog.showSaveDialog(window, {title:'Collect project folder', buttonLabel:'Collect', defaultPath:path.join(path.dirname(projectDir), path.basename(projectDir)+'-collected')});
    if (selected.canceled) return null;
    return request('/command', {command:'collect', output:selected.filePath, revision});
  });
  handle('relink', async (id, revision) => {
    const {project} = await request('/inspect');
    const media = project.media.find(m => m.id === id);
    if (!media || media.kind === 'graphic') throw new Error('Select video, audio or an image to relink');
    const selected = await dialog.showOpenDialog(window, {title: 'Relink media', properties: ['openFile'], defaultPath: path.resolve(projectDir, media.path)});
    if (selected.canceled) return null;
    return request('/command', {command:'relink', id, revision, path:selected.filePaths[0]});
  });
  handle('import-images', async paths => {
    if (!Array.isArray(paths) || !paths.length || paths.some(file => typeof file !== 'string' || !path.isAbsolute(file) || !['.png', '.jpg', '.jpeg', '.webp', '.bmp'].includes(path.extname(file).toLowerCase()))) {
      throw new Error('Drop PNG, JPG, WebP or BMP image files');
    }
    const imported = [];
    try {
      for (const file of paths) imported.push(await request('/command', { command: 'import', path: file }));
    } catch (error) {
      throw new Error(`Imported ${imported.length} of ${paths.length} images. ${error.message}`);
    }
    return imported;
  });
  handle('import', async kind => {
    const graphic = kind === 'graphic';
    const selected = graphic
      ? await dialog.showOpenDialog(window, { title: 'Import graphic folder', properties: ['openDirectory'] })
      : await dialog.showOpenDialog(window, { title: 'Import media', properties: ['openFile', 'multiSelections'], filters: [{ name: 'Media', extensions: ['mp4', 'mov', 'mkv', 'webm', 'wav', 'mp3', 'm4a', 'flac', 'png', 'jpg', 'jpeg'] }] });
    if (selected.canceled) return null;
    const imported = [];
    for (const file of selected.filePaths) imported.push(await request('/command', { command: 'import', path: file, ...(graphic ? { kind: 'graphic' } : {}) }));
    return imported;
  });
  handle('render', async ({ kind, mode, frameTime, range, verification = 'quick' }) => {
    if (!['frame', 'export'].includes(kind) || !['gpu', 'software'].includes(mode || 'gpu')) throw new Error('Invalid render request');
    if (!['quick', 'full'].includes(verification)) throw new Error('Invalid verification mode');
    let output;
    if (kind === 'frame') {
      const cache = path.join(projectDir, 'cache', 'gui');
      await fs.mkdir(cache, { recursive: true });
      output = path.join(cache, 'preview.png');
    } else {
      const chosen = await dialog.showSaveDialog(window, { title: 'Export MP4', defaultPath: path.join(projectDir, 'exports', `edit-${new Date().toISOString().replace(/[:.]/g, '-')}.mp4`), filters: [{ name: 'MP4 video', extensions: ['mp4'] }] });
      if (chosen.canceled) return null;
      output = chosen.filePath;
      await fs.mkdir(path.dirname(output), { recursive: true });
    }
    outputs.add(path.resolve(output));
    return request('/command', { command: 'render', kind, mode: mode || 'gpu', verification, frameTime, range: kind === 'export' ? range : undefined, output });
  });
  handle('media-url', async file => {
    if (typeof file !== 'string' || !outputs.has(path.resolve(file))) throw new Error('This file is not a render result');
    const id = randomUUID(); files.set(id, path.resolve(file));
    if (files.size > 20) files.delete(files.keys().next().value);
    return `afclip-media://${id}/media`;
  });
  handle('show-output', file => { if (typeof file !== 'string' || !outputs.has(path.resolve(file))) throw new Error('This file is not a render result'); shell.showItemInFolder(path.resolve(file)); });
  const agentClient = await import('../agents/local.mjs');
  handle('api-keys', require('./api-keys.cjs'));
  handle('agents', async (action, payload) => {
    const result = await agentClient.agents(projectDir, action, payload);
    const imageRoot = path.resolve(agentClient.location(projectDir).dir, 'images') + path.sep;
    function grantImages(value) {
      if (!value || typeof value !== 'object') return;
      if (Array.isArray(value.images)) for (const image of value.images) {
        if (typeof image.path === 'string' && path.resolve(image.path).startsWith(imageRoot)) image.dataUrl = grantSourceFile(image.path);
      }
      for (const child of Object.values(value)) if (child && typeof child === 'object') grantImages(child);
    }
    grantImages(result);
    return result;
  });
  handle('ready', async () => { if (option('--capture')) { clearTimeout(captureTimer); captureTimer = setTimeout(() => capture().catch(console.error), Number(option('--capture-delay') || 1200)); } });
  await window.loadFile(path.join(__dirname, 'index.html'), previewWindow ? {query:{view:'preview'}} : {});
  window.show();
  let updates;
  try {updates = require('../desktop/updates.cjs')(window, workspace());}
  catch(error) {updates = {show: () => dialog.showMessageBox(window,{type:'error',message:'Updates unavailable',detail:error.message,buttons:['OK']})};}
  handle('updates', () => updates.show());
  if(process.platform==='darwin')require('../desktop/mac-setup.cjs').menu(window,updates);
  if (!previewWindow) await rememberProject();
  await watchEvents();
  if (process.connected) process.send({type:'project-ready'});
  if (args.includes('--dev')) require('./dev-reload.cjs')(window, () => {
    previewGeneration++; previewSession.close(); raster.close(); previewFiles.clear(); previewGraphics.graphics = {};
  });
  if (option('--capture')) captureTimer = setTimeout(() => capture().catch(console.error), 45000);
}).catch(error => {
  console.error(error.stack || error.message);
  if (process.connected) process.send({type:'project-error', message:projectDialogs.commandError(error)}, () => app.exit(1));
  else {
    if (!args.includes('--quit-after-capture')) dialog.showErrorBox('AFClip could not open the project', error.message);
    app.exit(1);
  }
});

app.on('window-all-closed', () => { previewSession?.close(); streamController?.abort(); app.quit(); });
app.on('before-quit', () => { previewSession?.close(); streamController?.abort(); clearTimeout(captureTimer); });
