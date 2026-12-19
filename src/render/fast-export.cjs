// Segmented hybrid GPU export:
// - Native persistent D3D11 / MediaFoundation (NVDEC) / HLSL / Async-NVENC daemon
//   handles all pure-video, multi-layer, VFR, animated-transform, fade, and
//   built-in dissolve frames across up to 3 parallel warm NVENC workers.
// - Parallel Electron+NVENC workers handle only frames that require Chromium
//   (HTML graphics, custom effects, or non-dissolve transitions).
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const runtime = require('../shared/runtime.cjs');
const { at } = require('./timeline.cjs');
const { frameIndex } = require('./decoder.cjs');
const { renderNativePlan } = require('./native/daemon.cjs');

const MAX_NATIVE_WORKERS = 3;
const MAX_CHROMIUM_WORKERS = 3;

function isBuiltinDissolve(transition, projectMedia) {
  if (!transition) return false;
  const asset = projectMedia.find(m => m.id === transition.assetId);
  return asset?.metadata?.builtin === 'dissolve';
}

function buildNativeFrameLayers(items, projectMedia, media) {
  if (items.length === 0) return [];
  // Check for a built-in dissolve pair.
  if (items.length === 2 && items[0].transition && items[1].transition?.id === items[0].transition.id) {
    const tr = items[0].transition;
    if (!isBuiltinDissolve(tr, projectMedia)) return null;
    const a = items[0].clipId === tr.fromClipId ? items[0] : items[1];
    const b = a === items[0] ? items[1] : items[0];
    if (a.kind !== 'video' || b.kind !== 'video' || a.effects?.length || b.effects?.length) return null;
    const ma = media[a.mediaId], mb = media[b.mediaId];
    if (!ma?.file || !mb?.file || !ma.pts?.length || !mb.pts?.length) return null;
    let prog = tr.progress;
    if (tr.params?.curve === 'smooth') prog = prog * prog * (3 - 2 * prog);
    return [
      { item: a, opacity: a.opacity * (1 - prog), additive: 0 },
      { item: b, opacity: b.opacity * prog, additive: 1 }
    ];
  }
  // General single or multi-layer video frames (with any transform, fade, speed, VFR).
  const layers = [];
  for (const item of items) {
    if (item.kind !== 'video' || item.effects?.length || item.transition) return null;
    const m = media[item.mediaId];
    if (!m?.file || !m.pts?.length) return null;
    layers.push({ item, opacity: item.opacity, additive: 0 });
  }
  return layers;
}

function classifySegments({ plan, project, media, begin, end }) {
  const fps = project.fps.num / project.fps.den;
  const total = Math.ceil((end - begin) * fps - 1e-8);
  const frameLayers = new Array(total);
  const segments = [];

  for (let f = 0; f < total; f++) {
    const time = begin + f / fps;
    const items = at(plan, time).filter(i => i.kind !== 'audio');
    const layers = buildNativeFrameLayers(items, project.media, media);
    frameLayers[f] = layers;
    const type = layers ? 'native' : 'chromium';
    const prev = segments.at(-1);
    if (prev && prev.type === type) {
      prev.count++;
    } else {
      segments.push({ type, start: f, count: 1 });
    }
  }

  return { total, segments, frameLayers };
}

function splitNativeChunks(nativeSegments) {
  const totalNative = nativeSegments.reduce((s, x) => s + x.count, 0);
  if (!totalNative) return [];
  // Split long native runs across up to 3 warm NVENC workers to saturate RTX multi-NVENC.
  const desired = totalNative >= 240 ? MAX_NATIVE_WORKERS : totalNative >= 90 ? 2 : 1;
  const chunks = [];
  for (const seg of nativeSegments) {
    if (nativeSegments.length < desired && seg.count >= 90) {
      const pieces = Math.min(desired, Math.max(1, Math.floor(seg.count / 45)));
      let offset = 0;
      for (let p = 0; p < pieces; p++) {
        const pieceCount = Math.floor((seg.count - offset) / (pieces - p));
        chunks.push({ start: seg.start + offset, count: pieceCount });
        offset += pieceCount;
      }
    } else {
      chunks.push({ start: seg.start, count: seg.count });
    }
  }
  return chunks;
}

function writeNativePlanFile({ planFile, outH264, chunk, frameLayers, renderConfig, isReview }) {
  const { project, media, width, height } = renderConfig;
  const qp = isReview ? 20 : 16;
  const preset = isReview ? 'p1' : 'p4';
  const lines = [];
  lines.push(`HEADER ${width} ${height} ${project.resolution.width} ${project.resolution.height} ${project.fps.num} ${project.fps.den} ${qp} ${preset} ${JSON.stringify(outH264.replaceAll('\\', '/'))}`);

  const srcIds = new Map();
  let nextSrcId = 1;
  const getSrcId = mediaId => {
    if (srcIds.has(mediaId)) return srcIds.get(mediaId);
    const id = nextSrcId++;
    srcIds.set(mediaId, id);
    const m = media[mediaId];
    lines.push(`SOURCE ${id} ${m.width} ${m.height} 0 ${JSON.stringify(m.file.replaceAll('\\', '/'))}`);
    return id;
  };

  for (let f = chunk.start; f < chunk.start + chunk.count; f++) {
    const layers = frameLayers[f];
    lines.push(`FRAME ${layers.length}`);
    for (const { item, opacity, additive } of layers) {
      const m = media[item.mediaId];
      const idx = frameIndex(m.pts, item.sourceTime);
      const tr = item.transform || {};
      lines.push(
        `LAYER ${getSrcId(item.mediaId)} ${m.pts[idx]} ${tr.x || 0} ${tr.y || 0} ${tr.scale ?? 1} ${tr.rotation || 0} ${tr.fit === 'fill' ? 1 : 0} ${tr.zoom ?? 1} ${tr.cropX ?? 0.5} ${tr.cropY ?? 0.5} ${opacity} ${additive}`
      );
    }
  }
  lines.push('END');
  fs.writeFileSync(planFile, lines.join('\n') + '\n');
}

function partitionChromiumWorkers(chromiumSegments, segDir) {
  if (!chromiumSegments.length) return [];
  const totalFrames = chromiumSegments.reduce((s, x) => s + x.count, 0);
  const workerCount = totalFrames >= 240 ? MAX_CHROMIUM_WORKERS : totalFrames >= 120 ? 2 : 1;

  const expanded = [];
  let seq = 0;
  for (const seg of chromiumSegments) {
    if (chromiumSegments.length < workerCount && seg.count >= 120) {
      const pieces = workerCount;
      let offset = 0;
      for (let p = 0; p < pieces; p++) {
        const pieceCount = Math.floor((seg.count - offset) / (pieces - p));
        expanded.push({ start: seg.start + offset, count: pieceCount, out: path.join(segDir, `chr-${String(seq++).padStart(4, '0')}.h264`) });
        offset += pieceCount;
      }
    } else {
      expanded.push({ start: seg.start, count: seg.count, out: path.join(segDir, `chr-${String(seq++).padStart(4, '0')}.h264`) });
    }
  }

  if (workerCount === 1) return [expanded];
  const buckets = Array.from({ length: Math.min(workerCount, expanded.length) }, () => ({ frames: 0, segs: [] }));
  for (const seg of expanded) {
    buckets.sort((a, b) => a.frames - b.frames);
    buckets[0].segs.push(seg);
    buckets[0].frames += seg.count;
  }
  return buckets.filter(b => b.segs.length).map(b => b.segs);
}

async function renderFastExport({ config, renderConfig, work, scratch, run, emit, cancelCheck }) {
  const started = performance.now();
  const isReview = config.kind === 'review';
  const tempRoot = scratch || work;
  const { total, segments, frameLayers } = classifySegments(renderConfig);

  const nativeSegs = segments.filter(s => s.type === 'native');
  const chromiumSegs = segments.filter(s => s.type === 'chromium');
  const gpuFrames = nativeSegs.reduce((s, x) => s + x.count, 0);
  const chromiumFrames = chromiumSegs.reduce((s, x) => s + x.count, 0);

  if (gpuFrames === 0 && chromiumFrames <= 120) return null;

  const segDir = path.join(tempRoot, 'segments');
  fs.mkdirSync(segDir, { recursive: true });

  const nativeChunks = splitNativeChunks(nativeSegs).map((c, idx) => ({
    ...c,
    idx,
    planFile: path.join(segDir, `native-${String(idx).padStart(3, '0')}.plan`),
    out: path.join(segDir, `native-${String(idx).padStart(3, '0')}.h264`)
  }));
  const chromiumBatches = partitionChromiumWorkers(chromiumSegs, segDir);

  const orderedPieces = [];
  for (const c of nativeChunks) orderedPieces.push({ start: c.start, out: c.out });
  for (const batch of chromiumBatches) {
    for (const piece of batch) orderedPieces.push({ start: piece.start, out: piece.out });
  }
  orderedPieces.sort((a, b) => a.start - b.start);

  let completedFrames = 0;
  const report = delta => {
    completedFrames += delta;
    emit({
      type: 'progress',
      phase: 'render',
      progress: 0.1 + 0.85 * Math.min(1, completedFrames / Math.max(1, total)),
      frame: Math.min(total, completedFrames),
      totalFrames: total,
      fps: completedFrames * 1000 / Math.max(1, performance.now() - started),
      message: `Rendering ${Math.min(total, completedFrames)}/${total}`
    });
  };

  emit({ type: 'progress', phase: 'render', progress: 0.1, frame: 0, totalFrames: total, message: `Native GPU fast-path (${gpuFrames}/${total} VRAM frames)` });

  for (const chunk of nativeChunks) {
    writeNativePlanFile({ planFile: chunk.planFile, outH264: chunk.out, chunk, frameLayers, renderConfig, isReview });
  }

  const nativePromise = Promise.all(nativeChunks.map(async chunk => {
    cancelCheck();
    const res = await renderNativePlan(chunk.planFile);
    if (!res?.ok) throw new Error('Native GPU daemon unavailable');
    if (res.frames !== chunk.count) throw new Error(`Native GPU frame count mismatch (${res.frames} !== ${chunk.count})`);
    report(chunk.count);
  }));

  const chromiumStats = [];
  const chromiumPromise = Promise.all(chromiumBatches.map(async (batch, workerIdx) => {
    cancelCheck();
    const wConfigPath = path.join(tempRoot, `renderer-${workerIdx}.json`);
    const statsFile = path.join(tempRoot, `stats-${workerIdx}.json`);
    const profileDir = path.join(tempRoot, `profile-${workerIdx}`);
    const nativeLog = path.join(work, `native-${workerIdx}.log`);
    const workerConfig = {
      ...renderConfig,
      profileDir,
      statsFile,
      nativeLog,
      segments: batch.map(s => ({ start: s.start, count: s.count, out: s.out }))
    };
    fs.writeFileSync(wConfigPath, JSON.stringify(workerConfig));
    const launch = runtime.electron('render', [wConfigPath]);
    await run(`renderer-${workerIdx}`, launch.binary, launch.args, false, false);
    if (fs.existsSync(statsFile)) {
      chromiumStats.push(JSON.parse(fs.readFileSync(statsFile, 'utf8')));
    }
    report(batch.reduce((s, x) => s + x.count, 0));
  }));

  await Promise.all([nativePromise, chromiumPromise]);
  cancelCheck();

  const outH264 = path.join(tempRoot, 'video.h264');
  const fd = fs.openSync(outH264, 'w');
  try {
    for (const piece of orderedPieces) {
      fs.writeSync(fd, fs.readFileSync(piece.out));
    }
  } finally {
    fs.closeSync(fd);
  }

  const renderMs = performance.now() - started;
  const peakChromiumWorkingSetBytes = chromiumStats.reduce((m, s) => Math.max(m, s.peakChromiumWorkingSetBytes || 0), 0);
  const peakDecodedBytes = chromiumStats.reduce((m, s) => Math.max(m, s.peakDecodedBytes || 0), 0);
  const peakDecoders = chromiumStats.reduce((m, s) => Math.max(m, s.peakDecoders || 0), 0);
  const rejectedPaints = chromiumStats.reduce((sum, s) => sum + (s.rejectedPaints || 0), 0);

  return {
    videoPath: outH264,
    frames: total,
    renderMs,
    renderFps: total * 1000 / Math.max(1, renderMs),
    peakDecodedBytes,
    peakDecoders,
    peakChromiumWorkingSetBytes,
    fullFrameReadback: false,
    rejectedPaints,
    fastPath: {
      engine: 'native-d3d11-hlsl-nvenc',
      gpuFrames,
      chromiumFrames,
      nativeChunks: nativeChunks.length,
      chromiumWorkers: chromiumBatches.length
    }
  };
}

module.exports = { renderFastExport, classifySegments };
