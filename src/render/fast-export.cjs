// Segmented hybrid GPU export: FFmpeg CUDA/NVENC fast-path for pure video
// (CFR, strided, and VFR), static transforms and built-in dissolves; parallel
// Electron+NVENC workers only for frames that actually require Chromium.
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const runtime = require('../shared/runtime.cjs');
const { at } = require('./timeline.cjs');
const { frameIndex } = require('./decoder.cjs');

const MAX_GPU_WORKERS = 4;
const MAX_CHROMIUM_WORKERS = 3;

function isBuiltinDissolve(transition, projectMedia) {
  if (!transition) return false;
  const asset = projectMedia.find(m => m.id === transition.assetId);
  return asset?.metadata?.builtin === 'dissolve';
}

function transformKey(tr) {
  if (!tr) return 'default';
  if (tr.rotation || tr.cropX != null || tr.cropY != null || tr.zoom != null) return null;
  const fit = tr.fit || 'contain';
  const scale = tr.scale ?? 1;
  const x = tr.x ?? 0;
  const y = tr.y ?? 0;
  return `${fit}|${scale}|${x}|${y}`;
}

function buildTransformFilter(m, tr, logicalW, logicalH, outW, outH) {
  if (tr && (tr.rotation || tr.cropX != null || tr.cropY != null || tr.zoom != null)) return null;
  const sw = m.width, sh = m.height;
  if (!sw || !sh) return null;
  const fit = tr?.fit || 'contain';
  const scale = tr?.scale ?? 1;
  const x = tr?.x ?? 0;
  const y = tr?.y ?? 0;
  const fitScale = fit === 'fill' ? Math.max(logicalW / sw, logicalH / sh) : Math.min(logicalW / sw, logicalH / sh);
  const scaleX = outW / logicalW, scaleY = outH / logicalH;
  const dw = Math.round(sw * fitScale * scale * scaleX);
  const dh = Math.round(sh * fitScale * scale * scaleY);
  if (dw <= 0 || dh <= 0) return null;
  const ox = Math.round(outW / 2 + x * scaleX - dw / 2);
  const oy = Math.round(outH / 2 + y * scaleY - dh / 2);
  if (ox === 0 && oy === 0 && dw === outW && dh === outH) {
    return {
      cudaOnly: true,
      filter: sw === outW && sh === outH ? null : `scale_cuda=${outW}:${outH}`,
      cpuFilter: sw === outW && sh === outH ? null : `scale=${outW}:${outH}:flags=bilinear`
    };
  }
  const left = Math.max(0, ox), top = Math.max(0, oy);
  const right = Math.min(outW, ox + dw), bottom = Math.min(outH, oy + dh);
  const visW = right - left, visH = bottom - top;
  if (visW <= 0 || visH <= 0) return { cudaOnly: false, black: true };
  const cropX = left - ox, cropY = top - oy;
  const parts = [];
  if (dw !== sw || dh !== sh) parts.push(`scale=${dw}:${dh}:flags=bilinear`);
  if (visW !== dw || visH !== dh || cropX !== 0 || cropY !== 0) parts.push(`crop=${visW}:${visH}:${cropX}:${cropY}:exact=1`);
  if (visW !== outW || visH !== outH || left !== 0 || top !== 0) parts.push(`pad=${outW}:${outH}:${left}:${top}:black`);
  const cpuFilter = parts.join(',') || null;
  return { cudaOnly: false, filter: cpuFilter, cpuFilter };
}

function checkConstantStride(indices) {
  if (!indices.length) return 0;
  if (indices.length === 1) return 1;
  const stride = indices[1] - indices[0];
  if (stride < 1) return 0;
  for (let i = 2; i < indices.length; i++) {
    if (indices[i] - indices[i - 1] !== stride) return 0;
  }
  return stride;
}

function isMonotonicNonDecreasing(indices) {
  for (let i = 1; i < indices.length; i++) {
    if (indices[i] < indices[i - 1]) return false;
  }
  return true;
}

function classifyAndSegment({ plan, project, media, begin, end, width, height }) {
  const fps = project.fps.num / project.fps.den;
  const total = Math.ceil((end - begin) * fps - 1e-8);
  const logicalW = project.resolution.width, logicalH = project.resolution.height;
  const clipById = new Map(plan.clips.map(c => [c.id, c]));
  const frames = new Array(total);

  for (let f = 0; f < total; f++) {
    const time = begin + f / fps;
    const items = at(plan, time).filter(i => i.kind !== 'audio');
    if (items.length === 0) {
      frames[f] = { type: 'black', key: 'black' };
      continue;
    }
    if (items.length === 1) {
      const item = items[0], m = media[item.mediaId], clip = clipById.get(item.clipId);
      const tk = transformKey(item.transform);
      if (item.kind === 'video' && m?.file && m.pts?.length && !item.effects?.length && !item.transition && tk && Math.abs(item.opacity - 1) < 1e-6) {
        const tf = buildTransformFilter(m, item.transform, logicalW, logicalH, width, height);
        if (tf?.black) { frames[f] = { type: 'black', key: 'black' }; continue; }
        if (tf) {
          const srcIdx = frameIndex(m.pts, item.sourceTime);
          const unitSpeed = clip && Math.abs(clip.speed - 1) < 1e-6 && clip.timing?.rate === undefined && !item.held;
          frames[f] = {
            type: 'video',
            key: `v:${item.clipId}:${tk}`,
            clipId: item.clipId,
            mediaId: item.mediaId,
            srcIdx,
            sourceTime: item.sourceTime,
            unitSpeed,
            tf
          };
          continue;
        }
      }
      frames[f] = { type: 'chromium', key: 'chromium' };
      continue;
    }
    if (items.length === 2) {
      const [i0, i1] = items;
      const tr = i0.transition;
      if (tr && i1.transition?.id === tr.id && isBuiltinDissolve(tr, project.media) && tr.params?.curve !== 'smooth') {
        const a = i0.clipId === tr.fromClipId ? i0 : i1;
        const b = a === i0 ? i1 : i0;
        const ma = media[a.mediaId], mb = media[b.mediaId];
        const tka = transformKey(a.transform), tkb = transformKey(b.transform);
        if (a.kind === 'video' && b.kind === 'video' && ma?.file && mb?.file && ma.pts?.length && mb.pts?.length &&
            !a.effects?.length && !b.effects?.length && tka && tkb &&
            Math.abs(a.opacity - 1) < 1e-6 && Math.abs(b.opacity - 1) < 1e-6) {
          const tfa = buildTransformFilter(ma, a.transform, logicalW, logicalH, width, height);
          const tfb = buildTransformFilter(mb, b.transform, logicalW, logicalH, width, height);
          if (tfa && tfb && !tfa.black && !tfb.black) {
            frames[f] = {
              type: 'dissolve',
              key: `d:${tr.id}:${a.clipId}:${b.clipId}:${tka}:${tkb}`,
              tr,
              aMediaId: a.mediaId, bMediaId: b.mediaId,
              aIdx: frameIndex(ma.pts, a.sourceTime),
              bIdx: frameIndex(mb.pts, b.sourceTime),
              aSourceTime: a.sourceTime,
              bSourceTime: b.sourceTime,
              tfa, tfb
            };
            continue;
          }
        }
      }
    }
    frames[f] = { type: 'chromium', key: 'chromium' };
  }

  // Group contiguous frames with identical segment key.
  const raw = [];
  for (let f = 0; f < total; ) {
    const start = f, key = frames[f].key, first = frames[f];
    while (f < total && frames[f].key === key) f++;
    const count = f - start;
    if (first.type === 'video') {
      const indices = [];
      let allUnitSpeed = true;
      for (let k = start; k < f; k++) {
        indices.push(frames[k].srcIdx);
        if (!frames[k].unitSpeed) allUnitSpeed = false;
      }
      const stride = checkConstantStride(indices);
      if (stride >= 1) {
        raw.push({ type: 'video', start, count, mediaId: first.mediaId, firstIdx: indices[0], sourceTime0: first.sourceTime, stride, vfr: false, tf: first.tf });
      } else if (allUnitSpeed && isMonotonicNonDecreasing(indices)) {
        raw.push({ type: 'video', start, count, mediaId: first.mediaId, firstIdx: indices[0], sourceTime0: first.sourceTime, stride: 0, vfr: true, tf: first.tf });
      } else {
        raw.push({ type: 'chromium', start, count });
      }
    } else if (first.type === 'dissolve') {
      const aIndices = [], bIndices = [];
      for (let k = start; k < f; k++) { aIndices.push(frames[k].aIdx); bIndices.push(frames[k].bIdx); }
      const aStride = checkConstantStride(aIndices), bStride = checkConstantStride(bIndices);
      // Only use xfade when the segment begins at the transition start.
      const segStartT = begin + start / fps;
      const alignedStart = Math.abs(segStartT - first.tr.start) < 0.5 / fps;
      if (aStride >= 1 && bStride >= 1 && alignedStart) {
        raw.push({ type: 'dissolve', start, count, tr: first.tr, aMediaId: first.aMediaId, bMediaId: first.bMediaId, aFirstIdx: aIndices[0], bFirstIdx: bIndices[0], aStride, bStride, tfa: first.tfa, tfb: first.tfb });
      } else {
        raw.push({ type: 'chromium', start, count });
      }
    } else if (first.type === 'black') {
      raw.push({ type: 'black', start, count });
    } else {
      raw.push({ type: 'chromium', start, count });
    }
  }

  // Merge adjacent Chromium segments.
  const merged = [];
  for (const seg of raw) {
    const prev = merged.at(-1);
    if (seg.type === 'chromium' && prev?.type === 'chromium') {
      prev.count += seg.count;
    } else {
      merged.push(seg);
    }
  }

  // Split long pure-video GPU segments so we saturate multiple NVENC engines.
  const gpuCount = merged.filter(s => s.type !== 'chromium').length;
  const finalSegments = [];
  for (const seg of merged) {
    if (seg.type === 'video' && !seg.vfr && seg.count >= 180 && gpuCount < 3) {
      const pieces = Math.min(3, Math.ceil(seg.count / 120));
      let offset = 0;
      for (let p = 0; p < pieces; p++) {
        const pieceCount = Math.floor((seg.count - offset) / (pieces - p));
        finalSegments.push({ ...seg, start: seg.start + offset, count: pieceCount, firstIdx: seg.firstIdx + offset * seg.stride });
        offset += pieceCount;
      }
    } else {
      finalSegments.push(seg);
    }
  }

  return { total, segments: finalSegments };
}

function nvencArgs({ isReview, out }) {
  return [
    '-an', '-sn', '-dn',
    '-c:v', 'h264_nvenc',
    '-preset', isReview ? 'p1' : 'p4',
    '-profile:v', 'high',
    '-rc', 'constqp', '-qp', isReview ? '20' : '16',
    '-bf', '0', '-g', '60',
    '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-color_range', 'tv',
    '-f', 'h264', out
  ];
}

// Group contiguous runs of GPU segments into at most MAX_GPU_WORKERS batches
// so short clips/dissolves share a single FFmpeg+CUDA/NVENC startup via concat.
function batchGpuSegments(segments) {
  const batches = [];
  let i = 0;
  while (i < segments.length) {
    if (segments[i].type === 'chromium') { i++; continue; }
    const runStart = i;
    while (i < segments.length && segments[i].type !== 'chromium') i++;
    const run = segments.slice(runStart, i);
    // Keep pure 1-segment CUDA-only clips direct; batch multi-segment runs
    // into up to 3 parallel FFmpeg processes to avoid N*400ms CUDA init.
    if (run.length <= 1) {
      batches.push(run);
    } else {
      const totalFrames = run.reduce((s, x) => s + x.count, 0);
      const targetBatches = Math.min(run.length, totalFrames >= 240 ? 3 : totalFrames >= 120 ? 2 : 1);
      const perBatch = Math.ceil(totalFrames / targetBatches);
      let current = [], acc = 0;
      for (const seg of run) {
        if (current.length && acc >= perBatch && batches.length < MAX_GPU_WORKERS) {
          batches.push(current);
          current = [];
          acc = 0;
        }
        current.push(seg);
        acc += seg.count;
      }
      if (current.length) batches.push(current);
    }
  }
  return batches;
}

function buildGpuBatchArgs(batch, outFile, ctx) {
  const { media, project, width, height, isReview } = ctx;
  const fpsNum = project.fps.num, fpsDen = project.fps.den;
  const enc = nvencArgs({ isReview, out: outFile });

  // Fast single-segment pure-CUDA path (zero CPU copies!).
  if (batch.length === 1 && batch[0].type === 'video' && !batch[0].vfr && batch[0].stride === 1 && batch[0].tf.cudaOnly) {
    const seg = batch[0], m = media[seg.mediaId];
    const seek = Math.max(0, m.pts[seg.firstIdx] - 0.00001);
    return [
      '-hide_banner', '-v', 'error', '-y',
      '-hwaccel', 'cuda', '-hwaccel_output_format', 'cuda',
      '-ss', String(seek), '-i', m.file,
      '-map', '0:v:0', '-vsync', '0', '-frames:v', String(seg.count),
      ...(seg.tf.filter ? ['-vf', seg.tf.filter] : []),
      ...enc
    ];
  }

  // Multi-segment or filtered GPU batch: decode with CUDA, filter/concat in one
  // FFmpeg process, encode with h264_nvenc.
  const inputs = [];
  const chains = [];
  const labels = [];
  let inIdx = 0;

  for (let s = 0; s < batch.length; s++) {
    const seg = batch[s];
    const label = `[seg${s}]`;
    if (seg.type === 'black') {
      inputs.push('-f', 'lavfi', '-i', `color=c=black:s=${width}x${height}:r=${fpsNum}/${fpsDen}`);
      chains.push(`[${inIdx}:v:0]trim=end_frame=${seg.count},setpts=PTS-STARTPTS,setsar=1,format=yuv420p${label}`);
      inIdx++;
    } else if (seg.type === 'video') {
      const m = media[seg.mediaId];
      const seek = Math.max(0, m.pts[seg.firstIdx] - 0.00001);
      inputs.push('-hwaccel', 'cuda', '-ss', String(seek), '-i', m.file);
      const vf = [];
      if (seg.vfr) {
        const offset = Math.max(0, seg.sourceTime0 - seek);
        vf.push(`fps=fps=${fpsNum}/${fpsDen}:start_time=${offset.toFixed(6)}:round=up`);
      } else if (seg.stride > 1) {
        vf.push(`select=not(mod(n\\,${seg.stride}))`);
      }
      if (seg.tf.cpuFilter) vf.push(seg.tf.cpuFilter);
      vf.push(`trim=end_frame=${seg.count}`, 'setpts=PTS-STARTPTS', 'setsar=1', 'format=yuv420p');
      chains.push(`[${inIdx}:v:0]${vf.join(',')}${label}`);
      inIdx++;
    } else if (seg.type === 'dissolve') {
      const ma = media[seg.aMediaId], mb = media[seg.bMediaId];
      const seekA = Math.max(0, ma.pts[seg.aFirstIdx] - 0.00001);
      const seekB = Math.max(0, mb.pts[seg.bFirstIdx] - 0.00001);
      const idxA = inIdx++, idxB = inIdx++;
      inputs.push('-hwaccel', 'cuda', '-ss', String(seekA), '-i', ma.file);
      inputs.push('-hwaccel', 'cuda', '-ss', String(seekB), '-i', mb.file);
      const chainA = [];
      if (seg.aStride > 1) chainA.push(`select=not(mod(n\\,${seg.aStride}))`);
      if (seg.tfa.cpuFilter) chainA.push(seg.tfa.cpuFilter);
      chainA.push(`trim=end_frame=${seg.count}`, `setpts=N/(${fpsNum}/${fpsDen}*TB)`, 'setsar=1', 'format=yuv420p');
      const chainB = [];
      if (seg.bStride > 1) chainB.push(`select=not(mod(n\\,${seg.bStride}))`);
      if (seg.tfb.cpuFilter) chainB.push(seg.tfb.cpuFilter);
      chainB.push(`trim=end_frame=${seg.count}`, `setpts=N/(${fpsNum}/${fpsDen}*TB)`, 'setsar=1', 'format=yuv420p');
      chains.push(`[${idxA}:v:0]${chainA.join(',')}[va${s}]`);
      chains.push(`[${idxB}:v:0]${chainB.join(',')}[vb${s}]`);
      chains.push(`[va${s}][vb${s}]xfade=transition=fade:duration=${seg.tr.duration}:offset=0,trim=end_frame=${seg.count},setpts=PTS-STARTPTS,setsar=1,format=yuv420p${label}`);
    }
    labels.push(label);
  }

  const totalBatchFrames = batch.reduce((sum, x) => sum + x.count, 0);
  if (labels.length === 1) {
    chains.push(`${labels[0]}format=nv12[out]`);
  } else {
    chains.push(`${labels.join('')}concat=n=${labels.length}:v=1:a=0,format=nv12[out]`);
  }

  return [
    '-hide_banner', '-v', 'error', '-y',
    ...inputs,
    '-filter_complex', chains.join(';'),
    '-map', '[out]', '-vsync', '0', '-frames:v', String(totalBatchFrames),
    ...enc
  ];
}

function partitionChromiumWorkers(chromiumSegments) {
  if (!chromiumSegments.length) return [];
  const totalFrames = chromiumSegments.reduce((s, x) => s + x.count, 0);
  const workerCount = totalFrames >= 240 ? MAX_CHROMIUM_WORKERS : totalFrames >= 120 ? 2 : 1;
  if (workerCount === 1) return [chromiumSegments];

  const expanded = [];
  for (const seg of chromiumSegments) {
    if (chromiumSegments.length < workerCount && seg.count >= 120) {
      const pieces = workerCount;
      let offset = 0;
      for (let p = 0; p < pieces; p++) {
        const pieceCount = Math.floor((seg.count - offset) / (pieces - p));
        expanded.push({ ...seg, start: seg.start + offset, count: pieceCount, out: seg.out.replace(/\.h264$/, `-p${p}.h264`) });
        offset += pieceCount;
      }
    } else {
      expanded.push(seg);
    }
  }

  const buckets = Array.from({ length: Math.min(workerCount, expanded.length) }, () => ({ frames: 0, segs: [] }));
  for (const seg of expanded) {
    buckets.sort((a, b) => a.frames - b.frames);
    buckets[0].segs.push(seg);
    buckets[0].frames += seg.count;
  }
  return buckets.filter(b => b.segs.length).map(b => b.segs);
}

async function runPool(items, concurrency, fn) {
  let index = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (index < items.length) {
      const current = items[index++];
      await fn(current);
    }
  });
  await Promise.all(workers);
}

async function renderFastExport({ config, renderConfig, work, scratch, ffmpeg, run, emit, cancelCheck }) {
  const started = performance.now();
  const isReview = config.kind === 'review';
  const tempRoot = scratch || work;
  const { total, segments } = classifyAndSegment(renderConfig);
  const segDir = path.join(tempRoot, 'segments');
  fs.mkdirSync(segDir, { recursive: true });

  for (let i = 0; i < segments.length; i++) {
    segments[i].index = i;
    segments[i].out = path.join(segDir, `seg-${String(i).padStart(4, '0')}.h264`);
  }

  const gpuSegs = segments.filter(s => s.type !== 'chromium');
  const chromiumSegs = segments.filter(s => s.type === 'chromium');
  const gpuFrames = gpuSegs.reduce((s, x) => s + x.count, 0);
  const chromiumFrames = chromiumSegs.reduce((s, x) => s + x.count, 0);

  if (gpuFrames === 0 && chromiumFrames <= 120) return null;

  const gpuBatches = batchGpuSegments(segments).map((segs, idx) => ({
    idx,
    segs,
    start: segs[0].start,
    frames: segs.reduce((s, x) => s + x.count, 0),
    out: path.join(segDir, `gpu-batch-${String(idx).padStart(3, '0')}.h264`)
  }));

  const chromiumBatches = partitionChromiumWorkers(chromiumSegs);

  // Build exact timeline-ordered list of output .h264 files.
  const orderedPieces = [];
  for (const b of gpuBatches) orderedPieces.push({ start: b.start, out: b.out });
  for (const batch of chromiumBatches) {
    for (const piece of batch) orderedPieces.push({ start: piece.start, out: piece.out });
  }
  orderedPieces.sort((a, b) => a.start - b.start);

  let completedFrames = 0;
  const report = (delta, label) => {
    completedFrames += delta;
    emit({
      type: 'progress',
      phase: 'render',
      progress: 0.1 + 0.85 * Math.min(1, completedFrames / Math.max(1, total)),
      frame: Math.min(total, completedFrames),
      totalFrames: total,
      fps: completedFrames * 1000 / Math.max(1, performance.now() - started),
      message: label || `Rendering ${Math.min(total, completedFrames)}/${total}`
    });
  };

  emit({ type: 'progress', phase: 'render', progress: 0.1, frame: 0, totalFrames: total, message: `GPU fast-path (${gpuFrames}/${total} direct GPU frames)` });

  const gpuPromise = runPool(gpuBatches, MAX_GPU_WORKERS, async batch => {
    cancelCheck();
    const args = buildGpuBatchArgs(batch.segs, batch.out, { ...renderConfig, isReview });
    await run(`gpu-batch-${batch.idx}`, ffmpeg, args);
    report(batch.frames);
  });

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

  await Promise.all([gpuPromise, chromiumPromise]);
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
      gpuFrames,
      chromiumFrames,
      gpuBatches: gpuBatches.length,
      chromiumWorkers: chromiumBatches.length
    }
  };
}

module.exports = { renderFastExport, classifyAndSegment };
