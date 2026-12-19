// Regenerable, bounded seek-only JPEG packets. Playback/export use originals.
const { sourceAt } = require('./timeline.cjs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

module.exports = async function prepareSeekCache({ media, plan, directory, budget, ffmpeg, ffprobe, run, progress, reuseOnly = false, onProxy }) {
  const started = performance.now(); let hits = 0, built = 0;
  await fs.mkdir(directory, { recursive:true });
  const names = (await fs.readdir(directory)).filter(n => /^[a-f0-9]{64}\.(mjpg|json)$/.test(n));
  const manifests = [], jsonNames = names.filter(name => name.endsWith('.json'));
  // Read each manifest once. Keep directory order when several ranges cover a trim.
  for (let i = 0; i < jsonNames.length; i += 8) {
    const batch = await Promise.all(jsonNames.slice(i, i + 8).map(async name => {
      try {
        const index = JSON.parse(await fs.readFile(path.join(directory,name),'utf8'));
        if (Number.isSafeInteger(index.first) && Array.isArray(index.frames)) return { ...index, key:name.slice(0,64) };
      } catch { /* Ignore incomplete manifests. */ }
    }));
    manifests.push(...batch.filter(Boolean));
  }
  const ranges = Map.groupBy(manifests, index => index.identity);
  const clipsByMedia = Map.groupBy(plan.clips, clip => clip.mediaId);
  const wanted = [], cached = new Map();
  for (const [id, m] of Object.entries(media)) {
    if (m.kind !== 'video' || !m.file || !m.pts?.length) continue;
    const clips = clipsByMedia.get(id);
    if (!clips) continue;
    const begin = Math.max(0, Math.min(...clips.map(c => sourceAt(c,c.visibleStart-c.start))));
    const end = Math.max(...clips.map(c => sourceAt(c,c.visibleEnd-c.start)));
    let first = 0; while (first + 1 < m.pts.length && m.pts[first + 1] <= begin + 1e-7) first++;
    let last = first; while (last + 1 < m.pts.length && m.pts[last + 1] < end + 1e-7) last++;
    const stat = await fs.stat(m.file);
    const identity = createHash('sha256').update(JSON.stringify([3,path.resolve(m.file),stat.size,stat.mtimeMs,960,540,5])).digest('hex');
    // A shorter trim or changed layout can reuse the containing source range.
    const covering = ranges.get(identity)?.find(index => index.first <= first && index.first + index.frames.length > last);
    if (covering) { first = covering.first; last = first + covering.frames.length - 1; }
    const key = covering?.key || createHash('sha256').update(JSON.stringify([identity,first,last])).digest('hex');
    wanted.push({ id, m, first, last, key, identity }); cached.set(key, { index:covering });
  }
  // Only cache-owned names are eligible for eviction, never source files.
  let bytes = 0;
  for (const name of names) {
    const file = path.join(directory, name), key = name.slice(0,64);
    const entry = cached.get(key);
    if (!entry) { await fs.unlink(file); continue; }
    const size = (await fs.stat(file)).size;
    bytes += size;
    if (name.endsWith('.mjpg')) entry.fileSize = size;
  }
  for (const item of wanted) {
    const { id, m, first, last, key, identity } = item;
    const file = path.join(directory, key + '.mjpg'), manifest = path.join(directory, key + '.json');
    const { index:existing, fileSize } = cached.get(key);
    if (fileSize && existing?.bytes === fileSize && bytes <= budget) {
      m.seekProxy = { file, first, frames:existing.frames, width:existing.width, height:existing.height }; hits++; continue;
    }
    if (reuseOnly) continue;
    for (const old of [file,manifest]) { try { bytes -= (await fs.stat(old)).size; await fs.unlink(old); } catch {} }
    const remaining = budget - bytes;
    if (remaining < 1024 * 1024) continue;
    const temporary = path.join(directory, key + '.' + randomUUID() + '.tmp.mjpg');
    progress?.(id);
    try {
      // Accurate input seeking decodes from the preceding keyframe, not from
      // source frame zero. Round down to FFmpeg's microsecond time precision.
      const start = Math.floor(m.pts[first] * 1e6) / 1e6;
      await run('seek-' + id, ffmpeg, ['-hide_banner','-y','-ss',String(start),'-i',m.file,'-map','0:v:0','-an',
        '-filter_threads','2','-vf',`scale=w='min(960,iw)':h='min(540,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2:in_color_matrix=bt709:out_color_matrix=bt601:out_range=pc`,
        '-frames:v',String(last-first+1),'-c:v','mjpeg','-threads','2','-q:v','5','-fps_mode','passthrough','-fs',String(Math.max(0,remaining-1024*1024)),'-f','mjpeg',temporary]);
      const probe = JSON.parse((await run('seek-index-' + id, ffprobe, ['-v','error','-f','mjpeg','-show_packets','-show_streams','-show_entries','packet=pos,size:stream=width,height','-of','json',temporary], true)).toString());
      const frames = probe.packets.map(p => [Number(p.pos),Number(p.size)]), stat = await fs.stat(temporary);
      const index = { identity, first, frames, bytes:stat.size, width:probe.streams[0].width, height:probe.streams[0].height };
      const json = JSON.stringify(index);
      if (frames.length !== last-first+1 || stat.size+Buffer.byteLength(json)>remaining || frames.some(([p,s])=>!Number.isSafeInteger(p)||!Number.isSafeInteger(s)||p<0||s<=0||p+s>stat.size)) continue;
      await fs.rename(temporary,file); await fs.writeFile(manifest,json);
      bytes += stat.size + Buffer.byteLength(json);
      cached.set(key, { index, fileSize:stat.size });
      m.seekProxy = { file, first, frames, width:index.width, height:index.height };
      built++;
      onProxy?.(id, m.seekProxy);
    } catch (error) {
      if (error.code === 'CANCELLED') throw error;
      // Seek acceleration is optional. The original decoder remains available.
      process.stderr.write(`Seek cache unavailable for ${id}: ${error.message}\n`);
    } finally { await fs.rm(temporary,{force:true}).catch(()=>{}); }
  }
  return { bytes, budget, sources:wanted.length, hits, built, ms:performance.now()-started };
};
