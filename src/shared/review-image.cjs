// Physical output sizing is independent of a vision API's detail parameter.
function reviewSize(value = 'review') {
  if (!['low', 'review', 'high', 'full'].includes(value)) throw new Error('Image size must be low, review, high or full');
  return value;
}
const edgeLimit = size => ({ low: 512, review: 768, high: 1024, full: null })[reviewSize(size)];
function reviewDimensions({width, height}, size) {
  const ratio = Math.min(1, (edgeLimit(size) ?? Infinity) / Math.max(width, height));
  // YUV 4:2:0 requires even dimensions.
  const even = n => Math.max(2, 2 * Math.round(n * ratio / 2));
  return { width: even(width), height: even(height) };
}
function reviewFilter(size, columns = 1, rows = 1, sheet = false) {
  const edge = edgeLimit(size);
  if (!edge) return 'null';
  const width = Math.floor((edge - (sheet ? 4 * (columns + 1) : 0)) / columns);
  const height = Math.floor((edge - (sheet ? 4 * (rows + 1) : 0)) / rows);
  return `scale=w='min(iw,${width})':h='min(ih,${height})':force_original_aspect_ratio=decrease:flags=lanczos`;
}
module.exports = { reviewSize, reviewFilter, reviewDimensions };
