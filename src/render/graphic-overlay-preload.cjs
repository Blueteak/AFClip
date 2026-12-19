// Trusted preload for graphic-overlay.html (graphic iframes remain sandboxed with no Node).
// Writes deduplicated RGBA canvas overlays directly to disk, avoiding multi-GB IPC copies.
const { contextBridge } = require('electron');
const fs = require('node:fs');

let fd = null;
let offset = 0;
let prevBuf = null;
let prevOvId = 0;

contextBridge.exposeInMainWorld('afclipOverlayIO', {
  open(filePath) {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
    fd = fs.openSync(filePath, 'w');
    offset = 0;
    prevBuf = null;
    prevOvId = 0;
  },
  writeRgba(uint8, nextId) {
    const buf = Buffer.from(uint8.buffer, uint8.byteOffset, uint8.byteLength);
    if (prevBuf && Buffer.compare(buf, prevBuf) === 0) {
      return { reused: true, id: prevOvId };
    }
    const at = offset;
    fs.writeSync(fd, buf);
    offset += buf.length;
    prevBuf = Buffer.from(buf);
    prevOvId = nextId;
    return { reused: false, id: nextId, offset: at };
  },
  close() {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} fd = null; }
    prevBuf = null;
    prevOvId = 0;
  }
});
