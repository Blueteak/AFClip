// Offline stereo processing for retimed or effected clips. The same worker
// feeds preview, reviews and export. PCM files keep memory independent of length.
const fs = require('node:fs');
const { sourceAt, seconds, audioGain } = require('./timeline.cjs');
const schema = require('../shared/asset.cjs');
const hz = 48000;
const raw = ['-f','f32le','-ar',String(hz),'-ac','2'];

function reader(fd) {
  const data = new Float32Array(65536);
  let base = -Infinity, count = 0;
  return (index, channel) => {
    if (index < 0) return 0;
    if (index < base || index >= base + data.length/2) {
      base = Math.max(0,index-16);
      count = fs.readSync(fd,data,0,data.byteLength,base*8)/8;
    }
    return index-base < count ? data[2*(index-base)+channel] : 0;
  };
}

// Fractionally tapped delay. Two overlapping, moving taps shift pitch without
// changing the clip length. Feedback combs with different lengths form the room.
function delayLine(size) {
  const buffer = new Float32Array(size+2);
  let head = 0;
  function tap(delay) {
    const x = (head+buffer.length-delay)%buffer.length, i = Math.floor(x);
    return buffer[i]+(buffer[(i+1)%buffer.length]-buffer[i])*(x-i);
  }
  function push(value) { buffer[head]=value; head=(head+1)%buffer.length; }
  return {tap,push};
}
function channelEffects(channel) {
  const grain = delayLine(2400), echo = delayLine(72000);
  const room = [1423,1789,1987,2131].map(n => {
    const length = n+channel*37, line = delayLine(length);
    return value => { const y=line.tap(length); line.push(value+y*.68); return y; };
  });
  let low=0, low2=0, high=0;
  return (sample, p, phase) => {
    grain.push(sample);
    if (p.pitch) {
      const blend = .5-.5*Math.cos(2*Math.PI*phase);
      sample = blend*grain.tap(1+phase*2400)+(1-blend)*grain.tap(1+((phase+.5)%1)*2400);
    }
    high += p.hp*(sample-high);
    if (p.hp) sample -= high;
    low += p.lp*(sample-low);
    low2 += p.lp*(low-low2);
    const delayed = echo.tap(p.delayMs*48);
    echo.push(low2+delayed*.35);
    let wet = 0;
    for (const comb of room) wet += comb(low2);
    return (low2+delayed*p.delay+wet*.25*p.reverb)*Math.min(1,1+(channel ? p.pan : -p.pan));
  };
}

function processClip(c, input, output, sourceStart, start, finish, level, cancelCheck) {
  const read=reader(input), left=channelEffects(0), right=channelEffects(1);
  const p={}, curves=[];
  for (const [id,field] of Object.entries(schema.groups.audio)) {
    if (field.type!=='number') continue;
    const value=c.audio?.[id];
    if (schema.curve(field,value)) curves.push([id,field,value]);
    p[id]=schema.evaluate(field,value,c.sourceIn);
  }
  const frames=Math.round((finish-start)*hz), block=new Float32Array(8192);
  const mediaEnd=seconds(c.media.duration);
  let phase=0, envelope=0;
  for (let base=0;base<frames;base+=block.length/2) {
    cancelCheck();
    const count=Math.min(frames-base,block.length/2);
    for (let i=0;i<count;i++) {
      const time=start+(base+i)/hz, local=time-c.start, source=sourceAt(c,local);
      const speed=sourceAt(c,local,true), active=source>=0 && source<mediaEnd && speed>0;
      if ((base+i)%48===0) { // 1 ms control updates, sample-accurate source and fader.
        for(const [id,field,value] of curves) p[id]=schema.evaluate(field,value,Math.round(source*1e9)/1e9);
        p.lp=p.lowpass>=20000?1:1-Math.exp(-2*Math.PI*p.lowpass/hz);
        p.hp=1-Math.exp(-2*Math.PI*p.highpass/hz);
        p.shift=(1-2**(p.pitch/12))/2400;
        p.thresholdGain=10**(p.threshold/20);
      }
      const x=(source-sourceStart)*hz;
      let l=0,r=0;
      if (active) {
        // Average across the footprint when accelerating through source samples.
        const taps=Math.min(16,Math.ceil(speed));
        for (let j=0;j<taps;j++) {
          const pos=x+speed*((j+.5)/taps-.5), k=Math.floor(pos), f=pos-k;
          l+=read(k,0)*(1-f)+read(k+1,0)*f;
          r+=read(k,1)*(1-f)+read(k+1,1)*f;
        }
        l*=level/taps; r*=level/taps;
      }
      phase=(phase+p.shift+1)%1;
      l=left(l,p,phase); r=right(r,p,phase);
      const peak=Math.max(Math.abs(l),Math.abs(r));
      envelope+=(peak-envelope)*(peak > envelope ? .004 : .0002);
      let gain=p.gain*audioGain(c,local);
      if (p.ratio>1 && envelope>p.thresholdGain) gain*=(p.thresholdGain/envelope)**(1-1/p.ratio);
      for (const tr of c.transitions) {
        const progress=tr.audio==='cut'?Number(time>=tr.cut):Math.max(0,Math.min(1,(time-tr.start)/tr.duration));
        gain*=tr.side==='in'?progress:1-progress;
      }
      block[i*2]=l*gain; block[i*2+1]=r*gain;
    }
    fs.writeSync(output,block,0,count*8);
  }
}

async function renderClip(c, file, decoded, processed, finish, {run, ffmpeg, measure, cancelCheck}) {
  // Start at the clip boundary even for ranged jobs to prime filter history.
  const start=c.visibleStart, sourceStart=Math.max(0,sourceAt(c,start-c.start));
  const normalize=c.audio?.normalize && c.audio.normalize!=='off';
  const sourceEnd=Math.min(seconds(c.media.duration),sourceAt(c,(normalize?c.visibleEnd:finish)-c.start));
  let level=1;
  if (sourceEnd>sourceStart) {
    await run('clip-decode',ffmpeg,['-v','error','-y','-ss',String(sourceStart),'-i',file,
      '-t',String(sourceEnd-sourceStart),'-map','0:a:0',...raw,decoded]);
    if (normalize) {
      const {integratedLUFS,truePeakDbTP}=await measure([...raw,'-i',decoded]);
      if (integratedLUFS!=null) level=10**(Math.min(Number(c.audio.normalize)-integratedLUFS,-1-truePeakDbTP)/20);
    }
  } else fs.writeFileSync(decoded,'');
  const input=fs.openSync(decoded,'r'), output=fs.openSync(processed,'w');
  try { processClip(c,input,output,sourceStart,start,finish,level,cancelCheck); }
  finally { fs.closeSync(input); fs.closeSync(output); fs.unlinkSync(decoded); }
}
module.exports={renderClip,raw};
