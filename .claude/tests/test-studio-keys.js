/* Remix Studio — 主界面播放/光标 bug 回归测试（v2：精确时钟/位置簿记）
 * Bug1: 放大后鼠标操控光标跳回开头/错播  Bug2: 方向键应基于“当前播放位置”±5s
 * 运行：node .claude/tests/test-studio-keys.js
 */
'use strict';
const fs = require('fs');
const vm = require('vm');
const path = require('path');
// 相对脚本位置解析项目根目录，本地与 CI 通用
const DIR = path.resolve(__dirname, '../..') + path.sep;

let failures = 0;
function ok(cond, msg) {
  console.log((cond ? '✓ ' : '✗ ') + msg);
  if (!cond) failures++;
}
const fmt = (sec) => {
  if (!isFinite(sec) || sec < 0) sec = 0;
  return String(Math.floor(sec / 60)).padStart(2, '0') + ':' + String(Math.floor(sec % 60)).padStart(2, '0');
};
const near = (a, b, eps) => Math.abs(a - b) <= (eps || 1e-6);

function makeParam(v) {
  return { value: v || 0, setTargetAtTime(t) { this.value = t; }, setValueAtTime(t) { this.value = t; }, linearRampToValueAtTime(t) { this.value = t; }, exponentialRampToValueAtTime(t) { this.value = t; }, setValueCurveAtTime() {}, cancelScheduledValues() {}, cancelAndHoldAtTime() {} };
}
const DUR = 30;
class CtxStub {
  constructor(channels, length, sampleRate) {
    this.destination = { connect() {}, disconnect() {} };
    this.currentTime = 0;
    this.sampleRate = sampleRate || 44100;
    this.state = 'running';
    this.length = length || 44100;
    this.__channels = channels || 2;
  }
  resume() { return Promise.resolve(); }
  createGain() { return { gain: makeParam(1), connect() {}, disconnect() {} }; }
  createBiquadFilter() { return { type: '', frequency: makeParam(350), Q: makeParam(1), gain: makeParam(0), connect() {}, disconnect() {} }; }
  createDelay() { return { delayTime: makeParam(0), connect() {}, disconnect() {} }; }
  createOscillator() { return { frequency: makeParam(440), connect() {}, disconnect() {}, start() {}, stop() {} }; }
  createBufferSource() { return { buffer: null, loop: false, playbackRate: makeParam(1), connect() {}, disconnect() {}, start() {}, stop() {}, onended: null }; }
  createWaveShaper() { return { curve: null, connect() {}, disconnect() {} }; }
  createConvolver() { return { buffer: null, connect() {}, disconnect() {} }; }
  createDynamicsCompressor() { return { threshold: makeParam(-1), knee: makeParam(0), ratio: makeParam(12), attack: makeParam(0.003), release: makeParam(0.2), connect() {}, disconnect() {} }; }
  createChannelSplitter() { return { connect() {}, disconnect() {} }; }
  createChannelMerger() { return { connect() {}, disconnect() {} }; }
  createBuffer(ch, len, sr) {
    const chans = [];
    for (let i = 0; i < ch; i++) chans.push(new Float32Array(Math.max(1, len | 0)));
    return { numberOfChannels: ch, length: Math.max(1, len | 0), sampleRate: sr, duration: len / sr, getChannelData: (c) => chans[c] };
  }
  decodeAudioData() { return Promise.resolve(this.createBuffer(2, DUR * 44100, 44100)); }
  startRendering() { return Promise.resolve(this.createBuffer(this.__channels, this.length, this.sampleRate)); }
}

const createdEls = [];
class ClassList {
  constructor() { this.set = new Set(); }
  add(...cs) { cs.forEach((c) => c && this.set.add(c)); }
  remove(...cs) { cs.forEach((c) => this.set.delete(c)); }
  toggle(c, force) { const w = force === undefined ? !this.set.has(c) : !!force; if (w) this.set.add(c); else this.set.delete(c); return w; }
  contains(c) { return this.set.has(c); }
}
function canvas2d() {
  const t = { measureText: () => ({ width: 10 }) };
  return new Proxy(t, { get(o, k) { return k in o ? o[k] : () => {}; }, set(o, k, v) { o[k] = v; return true; } });
}
class Elem {
  constructor(tag) {
    this.tagName = (tag || 'div').toUpperCase();
    this.children = []; this.parentNode = null; this.listeners = {};
    this.dataset = {}; this.classList = new ClassList();
    this.style = { setProperty() {}, removeProperty() {}, transform: '' };
    this.textContent = ''; this._inner = ''; this.value = '';
    this.hidden = false; this.disabled = false; this.checked = false;
    this.title = ''; this.type = ''; this.id = ''; this.attrs = {};
    this.min = ''; this.max = ''; this.step = ''; this.width = 0; this.height = 0;
    this.clientWidth = 900; this.clientHeight = 300; this.offsetHeight = 0; this.offsetTop = 0;
  }
  get className() { return [...this.classList.set].join(' '); }
  set className(v) { this.classList.set.clear(); String(v || '').split(/\s+/).forEach((c) => c && this.classList.set.add(c)); }
  get parentElement() { return this.parentNode; }
  get innerHTML() { return this._inner; }
  set innerHTML(html) {
    this._inner = html; this.children = [];
    const stack = [this];
    const re = /<(\/?)([a-z][a-z0-9]*)((?:\s+[^<>]*?)?)(\/?)>/gi; let m;
    while ((m = re.exec(html)) !== null) {
      if (m[1] === '/') { if (stack.length > 1) stack.pop(); continue; }
      const el = new Elem(m[2]);
      const am = /([a-zA-Z_][\w-]*)="([^"]*)"/g; let a;
      while ((a = am.exec(m[3])) !== null) el.attrs[a[1]] = a[2];
      if (el.attrs['class']) el.attrs['class'].split(/\s+/).forEach((c) => c && el.classList.add(c));
      if (el.attrs.id) el.id = el.attrs.id;
      const parent = stack[stack.length - 1];
      el.parentNode = parent;
      parent.children.push(el); createdEls.push(el);
      const voidTag = /^(input|br|hr|img)$/i.test(m[2]);
      if (!m[4] && !voidTag) stack.push(el);
    }
  }
  appendChild(c) { c.parentNode = this; this.children.push(c); return c; }
  insertBefore(c, ref) { const i = ref ? this.children.indexOf(ref) : -1; if (i >= 0) this.children.splice(i, 0, c); else this.children.push(c); c.parentNode = this; return c; }
  removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); return c; }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  contains(c) { let p = c; while (p) { if (p === this) return true; p = p.parentNode; } return false; }
  closest(sel) {
    const parts = sel.split(',').map((s) => s.trim());
    let p = this;
    while (p) {
      const hit = parts.some((s) => {
        if (s.startsWith('.')) return p.classList && p.classList.contains(s.slice(1));
        if (s.startsWith('#')) return p.id === s.slice(1);
        return p.tagName === s.toUpperCase();
      });
      if (hit) return p;
      p = p.parentNode;
    }
    return null;
  }
  addEventListener(t, f) { (this.listeners[t] = this.listeners[t] || []).push(f); }
  removeEventListener(t, f) { const a = this.listeners[t]; if (a) { const i = a.indexOf(f); if (i >= 0) a.splice(i, 1); } }
  dispatch(type, evv) {
    evv = evv || { preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {}, target: this, clientX: 0, clientY: 0, pointerId: 1, dataTransfer: null, code: '', key: '', repeat: false, defaultPrevented: false };
    (this.listeners[type] || []).slice().forEach((f) => f(evv));
  }
  dispatchEvent(evv) { this.dispatch(evv && evv.type, evv); }
  setPointerCapture() {} releasePointerCapture() {}
  getBoundingClientRect() {
    // 模拟真实几何：style.transform = translateX(-Npx) 会平移 rect（画布滚动）；
    // 宽度取 style.width（画布比视口宽）
    const m = /translateX\((-?[\d.]+)px\)/.exec(this.style.transform || '');
    const dx = m ? parseFloat(m[1]) : 0;
    const w = parseFloat(this.style.width) || 900;
    return { left: dx, top: 0, width: w, height: 300, right: dx + w, bottom: 300 };
  }
  querySelector(sel) { return this.__query(sel, false) || null; }
  querySelectorAll(sel) { return this.__query(sel, true); }
  __query(sel, all) {
    const out = [];
    let byId = false, byClass = false, attrName = null, attrVal = null, token = sel;
    const attrM = /^\[([^=\]]+)="([^"]*)"\]$/.exec(sel);
    const compoundM = /^\.([A-Za-z][\w-]*)\[([^=\]]+)="([^"]*)"\]$/.exec(sel);
    if (attrM) { attrName = attrM[1]; attrVal = attrM[2]; }
    else if (compoundM) { byClass = true; token = compoundM[1]; attrName = compoundM[2]; attrVal = compoundM[3]; }
    else if (sel.startsWith('#')) { byId = true; token = sel.slice(1); }
    else if (sel.startsWith('.')) { byClass = true; token = sel.slice(1); }
    const getAttr = (c, n) => {
      const ds = n.startsWith('data-') ? c.dataset[n.slice(5)] : undefined;
      const v = ds !== undefined ? ds : c.attrs[n];
      return v === undefined ? undefined : String(v);
    };
    const walk = (el) => {
      for (const c of el.children) {
        const hit = byId ? c.id === token
          : byClass ? c.classList.contains(token) && (attrName == null || getAttr(c, attrName) === attrVal)
          : attrName != null ? getAttr(c, attrName) === attrVal
          : c.tagName === token.toUpperCase();
        if (hit) { out.push(c); if (!all) return true; }
        if (walk(c) && !all) return true;
      }
      return false;
    };
    walk(this);
    return all ? out : out[0] || null;
  }
  focus() {} blur() {}
  getContext() { return canvas2d(); }
}
const html = fs.readFileSync(DIR + 'index.html', 'utf8');
const byId = new Map();
{ const re = /id="([^"]+)"/g; let m; while ((m = re.exec(html)) !== null) { if (!byId.has(m[1])) { const el = new Elem('div'); el.id = m[1]; byId.set(m[1], el); } } }
const docL = {};
const winL = {};
const document = {
  getElementById: (id) => byId.get(id) || null,
  createElement: (tag) => { const el = new Elem(tag); createdEls.push(el); return el; },
  createTextNode: (t) => ({ textContent: t }),
  querySelector(sel) { const p = sel.split(/\s+/); if (p.length === 2 && p[0].startsWith('#')) { const r = byId.get(p[0].slice(1)); return r ? r.querySelector(p[1]) : null; } return null; },
  querySelectorAll: () => [],
  addEventListener: (t, f) => { (docL[t] = docL[t] || []).push(f); },
  removeEventListener() {},
  docDispatch(type, evv) { (docL[type] || []).slice().forEach((f) => f(evv)); },
  body: new Elem('body'), documentElement: new Elem('html')
};

const rafQ = [];
const sandbox = {
  console, setTimeout, clearTimeout, setInterval, clearInterval, atob, btoa,
  performance: { now: () => 0 },
  requestAnimationFrame: (fn) => { rafQ.push(fn); return rafQ.length; },
  cancelAnimationFrame: () => {},
  alert() {}, confirm: () => false, prompt: () => null,
  Blob: require('buffer').Blob,
  Event: function Event(type) { this.type = type; this.preventDefault = function () {}; this.stopPropagation = function () {}; },
  Element: Elem,
  document, navigator: { userAgent: 'node' },
  window: {
    addEventListener: (t, f) => { (winL[t] = winL[t] || []).push(f); },
    removeEventListener: (t, f) => { const a = winL[t]; if (a) { const i = a.indexOf(f); if (i >= 0) a.splice(i, 1); } },
    dispatch: (t, evv) => { (winL[t] || []).slice().forEach((f) => f(evv)); },
    location: { href: 'file://' }
  }
};
sandbox.window.AudioContext = CtxStub;
sandbox.window.OfflineAudioContext = CtxStub;
vm.createContext(sandbox);
function pump(n) { for (let i = 0; i < n; i++) { rafQ.splice(0).forEach((f) => f()); } }

let loadOk = true;
for (const f of ['rain-data.js', 'audio-engine.js', 'exporter.js', 'value-editor.js', 'studio.js', 'main.js', 'splice.js', 'overlay.js']) {
  try {
    vm.runInContext(fs.readFileSync(DIR + f, 'utf8'), sandbox, { filename: f });
    for (const k of Object.keys(sandbox.window)) { if (!(k in sandbox)) sandbox[k] = sandbox.window[k]; }
  } catch (e) {
    loadOk = false;
    console.log('✗ 脚本加载失败：' + f + ' → ' + (e && e.message ? e.message : e));
  }
  if (f === 'audio-engine.js') {
    vm.runInContext(`(function(){ window.__ctxs = window.__ctxs || []; var R = window.AudioContext; window.AudioContext = new Proxy(R, { construct: function(T, a) { var inst = new T(...a); window.__ctxs.push(inst); return inst; } }); var R2 = window.OfflineAudioContext; window.OfflineAudioContext = new Proxy(R2, { construct: function(T, a) { var inst = new T(...a); window.__ctxs.push(inst); return inst; } }); })();`, sandbox, { filename: 'wrap-ctx.js' });
  }
}
ok(loadOk, '页面 8 个脚本全部无异常加载');
if (!loadOk) process.exit(1);

const tracksContainer = byId.get('tracks-container');
const tracksWrap = byId.get('studio-tracks-wrap');
const btnPlay = byId.get('btn-studio-play');
const isPlaying = () => btnPlay.textContent.indexOf('暂停') !== -1;
const rowEl = () => tracksContainer.children.find((c) => c.classList && c.classList.contains('track-row'));
const canvasEl = () => { const r = rowEl(); return r ? r.querySelector('.track-canvas') : null; };
const timeText = () => { const r = rowEl(); const el = r && r.querySelector('.track-time'); return el ? el.textContent : ''; };
const ppsNow = () => parseFloat(canvasEl().style.width) / DUR;
function ev(extra) { return Object.assign({ preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {}, target: null, clientX: 0, clientY: 0, pointerId: 1, repeat: false, key: '', ctrlKey: false, deltaY: 0, dataTransfer: null }, extra); }
const tick = () => new Promise((r) => setTimeout(r, 5));

async function main() {
  document.docDispatch('drop', ev({ dataTransfer: { files: [{ name: 'song.mp3', arrayBuffer: async () => new ArrayBuffer(16) }] } }));
  await tick(); await tick();
  ok(!!rowEl(), '导入 1 条音频：轨道行已渲染');

  let pps = ppsNow();
  ok(near(pps, (900 - 162) / DUR, 0.01), '初始自适应 pps ≈ ' + pps.toFixed(2));
  canvasEl().dispatch('pointerdown', ev({ clientX: 400 }));
  sandbox.window.dispatch('pointerup', ev({ clientX: 400 }));
  ok(timeText().startsWith(fmt(400 / pps) + ' /'), '暂停态点击 x=400 → ' + timeText().split(' ')[0] + '（期望 ' + fmt(400 / pps) + '）');

  for (let i = 0; i < 6; i++) tracksWrap.dispatch('wheel', ev({ clientX: 500, deltaY: -120, ctrlKey: true }));
  pps = ppsNow();
  const canvasW = parseFloat(canvasEl().style.width);
  const maxScroll = canvasW - 900;
  ok(maxScroll > 0, '放大后可滚动 maxScroll=' + maxScroll.toFixed(0));
  const scroller = rowEl().querySelector('.track-scroll');
  const thumb = scroller.querySelector('.track-scroll-thumb');
  const tl0 = parseFloat(thumb.style.left) || 0;
  const thumbW = Math.max(24, Math.round(900 * Math.min(1, 900 / canvasW)));
  const range = 900 - thumbW;
  scroller.dispatch('pointerdown', ev({ clientX: tl0 + 5, target: thumb }));
  sandbox.window.dispatch('pointermove', ev({ clientX: range + tl0 + 5 }));
  sandbox.window.dispatch('pointerup', ev({ clientX: range + tl0 + 5 }));
  const S = maxScroll;
  ok(near(parseFloat(thumb.style.left) || 0, range, 1), '滚动条拖到最右（scrollPx ≈ maxScroll）');

  const clickT = (450 + S) / pps;
  canvasEl().dispatch('pointerdown', ev({ clientX: 450 }));
  sandbox.window.dispatch('pointerup', ev({ clientX: 450 }));
  ok(timeText().startsWith(fmt(clickT) + ' /'), '放大+滚动后点击 x=450 → ' + timeText().split(' ')[0] + '（期望 ' + fmt(clickT) + '）');

  const ctx = sandbox.window.__ctxs ? sandbox.window.__ctxs[sandbox.window.__ctxs.length - 1] : null;
  ok(!!ctx, 'studio AudioContext 已创建');
  let clock = 100;
  ctx.currentTime = clock;
  canvasEl().dispatch('pointerdown', ev({ clientX: 100 }));
  sandbox.window.dispatch('pointerup', ev({ clientX: 100 }));
  let restartAt = clock + 0.05;
  let restartPos = (100 + S) / pps;
  btnPlay.dispatch('click');
  ok(isPlaying(), '点击播放 → 播放中，起点 ' + fmt(restartPos));

  clock = restartAt + 4; ctx.currentTime = clock; pump(2);
  let cur = Math.min(restartPos + 4, DUR);
  ok(timeText().startsWith(fmt(cur) + ' /'), '播放 4s 后光标 ' + timeText().split(' ')[0] + '（期望 ' + fmt(cur) + '）');

  const tBeforeZoom = timeText();
  tracksWrap.dispatch('wheel', ev({ clientX: 500, deltaY: -120, ctrlKey: true }));
  pump(1);
  ok(timeText() === tBeforeZoom, '播放中 ctrl+缩放 → 光标保持（旧 bug 跳回播放起点）');
  pps = ppsNow();

  document.docDispatch('keydown', ev({ key: 'ArrowRight' }));
  restartAt = clock + 0.05;
  restartPos = Math.min(cur + 5, DUR);
  if (restartPos >= DUR - 0.01 && restartPos > 0) restartPos = 0;
  clock = restartAt; ctx.currentTime = clock; pump(2);
  ok(timeText().startsWith(fmt(restartPos) + ' /'), '播放中 → → ' + timeText().split(' ')[0] + '（期望 当前位置+5）');
  ok(isPlaying(), '→ 后继续播放');

  clock = restartAt + 1; ctx.currentTime = clock; pump(2);
  cur = Math.min(restartPos + 1, DUR);
  document.docDispatch('keydown', ev({ key: 'ArrowLeft' }));
  restartAt = clock + 0.05;
  restartPos = Math.max(cur - 5, 0);
  clock = restartAt; ctx.currentTime = clock; pump(2);
  ok(timeText().startsWith(fmt(restartPos) + ' /'), '播放中 ← → ' + timeText().split(' ')[0] + '（期望 当前位置-5）');

  const before2 = restartPos;
  document.docDispatch('keydown', ev({ key: 'ArrowRight' }));
  restartAt = clock + 0.05; restartPos = Math.min(before2 + 5, DUR); if (restartPos >= DUR - 0.01 && restartPos > 0) restartPos = 0;
  document.docDispatch('keydown', ev({ key: 'ArrowRight' }));
  restartAt = restartAt + 0.05; restartPos = Math.min(restartPos + 5, DUR); if (restartPos >= DUR - 0.01 && restartPos > 0) restartPos = 0;
  clock = restartAt; ctx.currentTime = clock; pump(2);
  ok(timeText().startsWith(fmt(restartPos) + ' /'), '连按两次 → 累计自最新位置');

  for (let i = 0; i < 6; i++) document.docDispatch('keydown', ev({ key: 'ArrowLeft' }));
  restartAt = clock + 0.05; restartPos = 0;
  clock = restartAt; ctx.currentTime = clock; pump(2);
  ok(timeText().startsWith('00:00 /'), '多次 ← 到开头（负值钳制）');
  ok(isPlaying(), '到 0 后仍正常播放');

  pps = ppsNow();
  clock = restartAt + 1; ctx.currentTime = clock; pump(2);
  const preDragPos = Math.min(restartPos + 1, DUR);
  const layer = byId.get('playhead-layer');
  const seg = layer.children.find((c) => c.classList && c.classList.contains('playhead-seg'));
  const grabX = seg ? (parseFloat(seg.style.left) || 0) + 3 : -999;
  ok(grabX > 0 && grabX < 900, '光标在视口内可抓取');
  canvasEl().dispatch('pointerdown', ev({ clientX: grabX }));
  ok(!isPlaying(), '抓住光标 → 播放暂停（声画不再分离）');
  const dragTargetPx = grabX + 220;
  function scrollPxOf() {
    const sc = rowEl().querySelector('.track-scroll');
    const th = sc.querySelector('.track-scroll-thumb');
    const mS = parseFloat(canvasEl().style.width) - 900;
    const tW = Math.max(24, Math.round(900 * Math.min(1, 900 / parseFloat(canvasEl().style.width))));
    return (parseFloat(th.style.left) || 0) / (900 - tW) * mS;
  }
  const dragT = (dragTargetPx - 160 + scrollPxOf()) / pps;
  sandbox.window.dispatch('pointermove', ev({ clientX: dragTargetPx }));
  sandbox.window.dispatch('pointerup', ev({ clientX: dragTargetPx }));
  ok(isPlaying(), '松手 → 从新位置继续播放');
  restartAt = clock + 0.05; restartPos = dragT;
  clock = restartAt; ctx.currentTime = clock; pump(2);
  ok(timeText().startsWith(fmt(dragT) + ' /'), '拖拽后光标 = ' + timeText().split(' ')[0] + '（期望 ' + fmt(dragT) + '）');

  btnPlay.dispatch('click');
  const pausedT = timeText();
  const grab2 = (function () { const sg = layer.children.find((c) => c.classList && c.classList.contains('playhead-seg')); return sg ? (parseFloat(sg.style.left) || 0) + 2 : -999; })();
  canvasEl().dispatch('pointerdown', ev({ clientX: grab2 }));
  sandbox.window.dispatch('pointerup', ev({ clientX: grab2 }));
  ok(timeText() === pausedT, '暂停态抓住光标未移动 → 松手原地不跳');

  /* 反复放大/缩小：每个缩放级别点击落点精确，且播放从点击处开始（验收矩阵） */
  const zoomLevels = [[-120, 3], [120, 2], [-120, 4], [120, 1]];
  for (const [dY, times] of zoomLevels) {
    for (let i = 0; i < times; i++) tracksWrap.dispatch('wheel', ev({ clientX: 500, deltaY: dY, ctrlKey: true }));
    pps = ppsNow();
    const sNow = scrollPxOf();
    const segL = (function () { const sg = layer.children.find((c) => c.classList && c.classList.contains('playhead-seg')); return sg ? (parseFloat(sg.style.left) || 0) : -999; })();
    let xClick = 300;
    if (Math.abs(xClick - segL) < 30) xClick = segL > 450 ? 150 : 650; // 避开光标 ±10 抓取区
    const tExp = Math.min((xClick + sNow) / pps, DUR);
    canvasEl().dispatch('pointerdown', ev({ clientX: xClick }));
    sandbox.window.dispatch('pointerup', ev({ clientX: xClick }));
    ok(timeText().startsWith(fmt(tExp) + ' /'), '缩放 pps=' + pps.toFixed(1) + ' 点击 x=' + xClick + ' → 光标 ' + timeText().split(' ')[0] + '（期望 ' + fmt(tExp) + '）');
  }
  /* 播放中点击：从点击处开始播 */
  canvasEl().dispatch('pointerdown', ev({ clientX: 300 }));
  sandbox.window.dispatch('pointerup', ev({ clientX: 300 }));
  restartAt = clock + 0.05;
  restartPos = Math.min((300 + scrollPxOf()) / ppsNow(), DUR);
  btnPlay.dispatch('click');
  ok(isPlaying(), '缩放后点击播放 → 播放中');
  clock = restartAt; ctx.currentTime = clock; pump(2);
  ok(timeText().startsWith(fmt(restartPos) + ' /'), '播放从点击处 ' + timeText().split(' ')[0] + ' 开始（期望 ' + fmt(restartPos) + '）');

  restartAt = clock + 0.05; restartPos = dragT; // 仍在播放（上一断言后未暂停）
  clock = restartAt + DUR + 5; ctx.currentTime = clock; pump(3); // 大幅越过结尾，确保触发自然停止
  ok(!isPlaying(), '播到结尾自动停止');
  ok(timeText().startsWith('00:00 /'), '播放结束光标回开头（既有设计）');

  /* ---------------- 光标锁定：右键功能选择期间不可拖拽；点空白取消变粗 ---------------- */
  const cursorHitEl = createdEls.find((e) => e.classList && e.classList.contains('playhead-hit'));
  const ctxMenuEl = createdEls.find((e) => e.classList && e.classList.contains('ctx-menu') && !e.classList.contains('rename-box'));
  const segLeft = () => { const sg = layer.children.find((c) => c.classList && c.classList.contains('playhead-seg')); return sg ? (parseFloat(sg.style.left) || 0) : -999; };
  ok(!!cursorHitEl && !!ctxMenuEl, '光标命中区与功能菜单元素已创建');

  canvasEl().dispatch('pointerdown', ev({ clientX: 400 }));
  sandbox.window.dispatch('pointerup', ev({ clientX: 400 })); // 光标定位到 x=400
  const cpx = segLeft();

  tracksWrap.dispatch('pointermove', ev({ clientX: cpx + 2 })); // 悬停 → 变粗 + 命中区激活
  ok(cursorHitEl.hidden === false && cursorHitEl.dataset.pps != null, '悬停光标附近 → 光标变粗、命中区激活');

  const lockT = timeText();
  cursorHitEl.dispatch('pointerdown', ev({ button: 2, clientX: cpx })); // 按住右键
  sandbox.window.dispatch('pointermove', ev({ clientX: cpx + 80 }));
  sandbox.window.dispatch('pointerup', ev({ clientX: cpx + 80 }));
  ok(timeText() === lockT, '按住右键拖动 → 光标不动（右键只用于功能菜单）');

  tracksWrap.dispatch('contextmenu', ev({ clientX: cpx + 4 })); // 右键 → 功能选择
  ok(ctxMenuEl.hidden === false, '右键光标 → 功能选择菜单打开');

  cursorHitEl.dispatch('pointerdown', ev({ button: 0, clientX: cpx })); // 菜单开着：左键抓光标
  sandbox.window.dispatch('pointermove', ev({ clientX: cpx + 60 }));
  sandbox.window.dispatch('pointerup', ev({ clientX: cpx + 60 }));
  ok(timeText() === lockT, '功能选择打开期间左键拖光标 → 锁定不动');

  canvasEl().dispatch('pointerdown', ev({ clientX: cpx + 6, button: 0 })); // 画布路径同样锁定
  sandbox.window.dispatch('pointermove', ev({ clientX: cpx + 90 }));
  sandbox.window.dispatch('pointerup', ev({ clientX: cpx + 90 }));
  ok(timeText() === lockT, '功能选择期间在画布上靠近光标按下 → 锁定不动');

  document.docDispatch('click', ev({ target: document.body })); // 左键点空白
  ok(ctxMenuEl.hidden === true, '点空白 → 功能选择菜单关闭');
  const segEl = layer.children.find((c) => c.classList && c.classList.contains('playhead-seg'));
  ok(cursorHitEl.hidden === true && segEl && !segEl.classList.contains('near'), '点空白 → 光标取消变粗（命中区隐藏、near 移除）');

  // 回归：菜单关闭后左键拖光标仍正常（先点画布把光标带回可视区，空白点击已把光标重置到 0）
  canvasEl().dispatch('pointerdown', ev({ clientX: 400 }));
  sandbox.window.dispatch('pointerup', ev({ clientX: 400 }));
  tracksWrap.dispatch('pointermove', ev({ clientX: segLeft() + 2 }));
  cursorHitEl.dispatch('pointerdown', ev({ button: 0, clientX: segLeft() }));
  const targetPx = Math.min(segLeft() + 120, 880);
  const dragT2 = (targetPx - 160 + scrollPxOf()) / ppsNow();
  sandbox.window.dispatch('pointermove', ev({ clientX: targetPx }));
  sandbox.window.dispatch('pointerup', ev({ clientX: targetPx }));
  ok(timeText().startsWith(fmt(dragT2) + ' /'), '菜单关闭后左键拖光标仍正常 → ' + timeText().split(' ')[0] + '（期望 ' + fmt(dragT2) + '）');

  finish();
}
function finish() {
  console.log(failures === 0 ? '\n=== 全部通过 ===' : '\n=== ' + failures + ' 项失败 ===');
  process.exit(failures === 0 ? 0 : 1);
}
main().catch((e) => { console.log('✗ 测试异常：' + (e && e.stack ? e.stack.split('\n').slice(0, 6).join('\n') : e)); process.exit(1); });
