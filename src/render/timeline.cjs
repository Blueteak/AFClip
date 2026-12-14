(() => {
const seconds = value => typeof value === 'number' ? value : value ? value.num / value.den : 0;
const assetSchema = () => typeof module !== 'undefined' ? require('../shared/asset.cjs') : window.AFClipAssetSchema;
const clamp = x => Math.max(0, Math.min(1, x));
const easeInOut = value => { const x = clamp(value); return x * x * (3 - 2 * x); };
// Rate keys live on a clock advanced by base speed, independent of their own
// integral. Splits move the clock origin and keep the complete easing segments.
// Cache cumulative area by immutable curve. Linear and hold segments are exact.
// For Beziers, integrate a bounded piecewise-linear approximation per segment.
const rateTables = new WeakMap();
function rateTable(value) {
  if (rateTables.has(value)) return rateTables.get(value);
  const schema = assetSchema(), field = schema.groups.timing.rate;
  const keys = schema.curve(field, value), rows = [];
  let area = 0;
  for (let i = 0; i < keys.length - 1; i++) {
    const a = keys[i], b = keys[i+1], count = Array.isArray(a.ease) ? 512 : 1;
    const step = (b.x - a.x) / count;
    let v = a.v;
    for (let j = 0; j < count; j++) {
      const next = count > 1 ? schema.evaluate(field,{curve:[value.curve[i],value.curve[i+1]]},a.x+(j+1)*step)
        : a.ease === 'hold' ? v : b.v;
      rows.push({x:a.x+j*step, v, slope:(next-v)/step, area});
      area += (v+next)*step/2;
      v = next;
    }
  }
  rows.push({...keys.at(-1), slope:0, area});
  rateTables.set(value, rows);
  return rows;
}
function integral(rows, x, derivative = false) {
  if (x < rows[0].x) return derivative ? rows[0].v : (x-rows[0].x)*rows[0].v;
  let lo = 0, hi = rows.length;
  while (hi-lo>1) {
    const mid = (lo+hi) >>> 1;
    if (rows[mid].x <= x) lo=mid; else hi=mid;
  }
  const row = rows[lo], dx = x-row.x;
  return derivative ? Math.max(0,row.v+dx*row.slope) : row.area+dx*(row.v+dx*row.slope/2);
}
function sourceAt(c, local, derivative = false) {
  const speed = seconds(c.speed ?? 1), start = seconds(c.sourceIn), rate = c.timing?.rate;
  if (!rate?.curve || rate.value !== undefined) {
    const v = speed*(rate?.value ?? rate ?? 1);
    return derivative ? v : start+local*v;
  }
  const rows = rateTable(rate), origin = seconds(c.rateOffset);
  const x = origin+local*speed;
  return derivative ? speed*integral(rows,x,true) : start+(integral(rows,x)-integral(rows,origin));
}
// Invert the same area table. A plateau belongs to its first instant for
// keyframes, or its last instant when finding how far the clip can extend.
function localAt(c, source, upper = false) {
  const delta=source-seconds(c.sourceIn), speed=seconds(c.speed ?? 1), rate=c.timing?.rate;
  if (!upper && Math.abs(delta)<1e-9) return 0;
  if (!rate?.curve || rate.value !== undefined) {
    const v=speed*(rate?.value ?? rate ?? 1);
    return v ? delta/v : delta<0 ? -Infinity : Infinity;
  }
  const rows=rateTable(rate), origin=seconds(c.rateOffset), target=integral(rows,origin)+delta;
  let lo=0, hi=rows.length;
  while (lo<hi) {
    const mid=(lo+hi)>>>1;
    if (upper ? rows[mid].area<=target+1e-9 : rows[mid].area<target-1e-9) lo=mid+1;
    else hi=mid;
  }
  const knot=rows[upper?lo-1:lo];
  if (knot && Math.abs(knot.area-target)<=1e-9) {
    if (upper && lo===rows.length && !knot.v) return Infinity;
    return (knot.x-origin)/speed;
  }
  const row=rows[Math.max(0,lo-1)], area=target-row.area;
  if (!lo || lo===rows.length) return (row.x-origin+area/row.v)/speed;
  // Solve area = v*dt + slope*dt²/2 without subtracting close roots.
  const endRate=Math.sqrt(Math.max(0,row.v*row.v+2*row.slope*area));
  return (row.x-origin+2*area/(row.v+endRate))/speed;
}
// A lone point gets temporary unity-gain anchors at the clip boundaries. They
// are derived, never saved, so deleting/adding points needs no special cleanup.
function automationPoints(clip) {
  const points = clip.volumePoints || [];
  if (points.length !== 1) return points;
  const start = seconds(clip.sourceIn), end = sourceAt(clip, seconds(clip.duration));
  if (start === end) return points;
  const at = seconds(points[0].time);
  const anchors = [];
  if (at !== start) anchors.push({ time: start, value: 1, implicit: true });
  if (at !== end) anchors.push({ time: end, value: 1, implicit: true });
  return [...points, ...anchors].sort((a, b) => seconds(a.time) - seconds(b.time));
}
// Explicit points live in source time. Hold the first/last effective value
// outside the envelope, including transition handles beyond the clip edges.
function automationGain(clip, local) {
  const points = automationPoints(clip);
  if (!points.length) return 1;
  const source = sourceAt(clip,local);
  let lo = 0, hi = points.length - 1;
  if (source <= seconds(points[lo].time)) return points[lo].value;
  if (source >= seconds(points[hi].time)) return points[hi].value;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (source < seconds(points[mid].time)) hi = mid; else lo = mid; }
  const a = points[lo], b = points[hi];
  return a.value + (b.value - a.value) * easeInOut((source - seconds(a.time)) / (seconds(b.time) - seconds(a.time)));
}
function audioGain(clip, local) {
  if (clip.mute || clip.stream === 'video') return 0;
  const fi = seconds(clip.fadeIn), fo = seconds(clip.fadeOut);
  return (clip.volume ?? 1) * automationGain(clip, local)
    * (fi ? easeInOut(local / fi) : 1) * (fo ? easeInOut((seconds(clip.duration) - local) / fo) : 1);
}
// Balanced branches keep FFmpeg expression depth bounded for longer envelopes.
function automationExpression(points, source) {
  if (!points?.length) return '1';
  if (points.length === 1) return String(points[0].value);
  function segment(lo, hi) {
    if (hi - lo === 1) {
      const a = points[lo], b = points[hi], delta = b.value - a.value;
      const x = `max(0,min(1,(${source}-${seconds(a.time)})/${seconds(b.time) - seconds(a.time)}))`;
      return delta === 0 ? String(a.value) : `(${a.value}+(${delta})*(${x})*(${x})*(3-2*(${x})))`;
    }
    const mid = (lo + hi) >> 1;
    return `if(lt(${source},${seconds(points[mid].time)}),${segment(lo, mid)},${segment(mid, hi)})`;
  }
  return segment(0, points.length - 1);
}
function compile(project) {
  const media = new Map(project.media.map(m => [m.id, m]));
  const folders = new Map((project.folders || []).map(f => [f.id, f]));
  const tracks = new Map(project.tracks.map((t, index) => [t.id, { ...t, disabled: t.disabled || !!folders.get(t.folderId)?.disabled, index }]));
  const clips = project.clips.filter(c => !tracks.get(c.trackId)?.disabled).map(c => {
    const start = seconds(c.start), duration = seconds(c.duration);
    return { ...c, media: media.get(c.mediaId), track: tracks.get(c.trackId), start, duration, end: start + duration,
      sourceIn: seconds(c.sourceIn), speed: c.speed ? seconds(c.speed) : 1, visibleStart: start, visibleEnd: start + duration,
      fadeIn: seconds(c.fadeIn), fadeOut: seconds(c.fadeOut), transitions: [] };
  });
  const byId = new Map(clips.map(c => [c.id, c]));
  for (const t of project.transitions || []) {
    const a = byId.get(t.fromClipId), b = byId.get(t.toClipId); if (!a || !b) continue;
    const duration = seconds(t.duration), start = b.start - (t.alignment === 'start' ? 0 : t.alignment === 'end' ? duration : duration / 2);
    const tr = { ...t, asset:media.get(t.assetId)?.metadata.asset, cut:b.start, start, end: start + duration, duration };
    a.visibleEnd = Math.max(a.visibleEnd, tr.end); b.visibleStart = Math.min(b.visibleStart, tr.start);
    a.transitions.push({ ...tr, side: 'out' }); b.transitions.push({ ...tr, side: 'in' });
  }
  return { clips: clips.sort((a, b) => a.track.index - b.track.index || a.start - b.start), duration: Math.max(0, ...project.clips.map(c => seconds(c.start) + seconds(c.duration))) };
}
function at(plan, time) {
  return plan.clips.filter(c => time >= c.visibleStart - 1e-8 && time < c.visibleEnd - 1e-8).map(c => {
    const local = time - c.start;
    let visual = 1, audio = audioGain(c, local), transition;
    const rawTime=sourceAt(c,local), sourceDuration=seconds(c.media.duration), visibleSpan=[c.sourceIn, sourceAt(c,c.duration)];
    if(rawTime<0||rawTime>=sourceDuration||sourceAt(c,local,true)<=0)audio=0;
    const fadeIn = c.fadeIn ? clamp(local / c.fadeIn) : 1;
    const fadeOut = c.fadeOut ? clamp((c.duration - local) / c.fadeOut) : 1;
    visual *= fadeIn * fadeOut;
    // Match the visibility tolerance so both sides of a cut agree at window edges.
    for (const tr of c.transitions) if (time >= tr.start - 1e-8 && time < tr.end - 1e-8) {
      const p = clamp((time - tr.start) / tr.duration);
      transition={...tr,progress:p,time:time-tr.start};
      if(tr.audio==='cut')audio*=tr.side==='in'?(time>=tr.cut?1:0):(time<tr.cut?1:0);
      else audio*=tr.side==='in'?p:1-p;
    }
    // Match the nanosecond precision of keyed ramp coordinates at hold cuts.
    const paramTime = c.timing?.rate === undefined ? rawTime : Math.round(rawTime*1e9)/1e9;
    const transform = {};
    for (const [id, value] of Object.entries(c.transform || {}))
      transform[id] = assetSchema().evaluate(assetSchema().groups.transform[id], value, paramTime);
    return { clipId: c.id, mediaId: c.mediaId, kind: c.stream === 'audio' ? 'audio' : c.media.kind, sourceTime: ['video','audio'].includes(c.media.kind)?Math.max(0,Math.min(rawTime,Math.max(0,sourceDuration-1e-7))):Math.max(0,rawTime),
      held:rawTime<0||rawTime>=sourceDuration, transition, effects:c.effects||[], params:c.params||{}, seed:c.seed||0, time:local, duration:c.duration, progress:clamp(local/c.duration),
      // Parameter curves use unclamped source time, so trims and stretches keep them on the content.
      paramTime, visibleSpan, paramSpan: c.paramSpan ? [seconds(c.paramSpan.start), seconds(c.paramSpan.end)] : visibleSpan,
      text: c.media.kind === 'graphic' ? assetSchema().textValues(c.media.metadata?.asset, c.params) : {}, opacity: visual * (transform.opacity ?? 1), volume: audio, transform, track: c.track.index };
  });
}
if (typeof module !== 'undefined') module.exports = { seconds, sourceAt, localAt, compile, at, easeInOut, automationPoints, automationGain, audioGain, automationExpression };
else window.AFClipTimeline = { seconds, sourceAt, localAt, compile, at, easeInOut, automationPoints, automationGain, audioGain };
})();
