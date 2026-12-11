/* Remix Studio — 蒙版界面 + 拼接音量 + 记录模式 验收测试
 * 覆盖：页面加载 / 11 微调滑块与引擎对应 / 参数方向 / 13+2 个逐滑块重置 /
 *      3D 环绕 / 滑块数值点击输入（含错误输入）/ 拼接每段音量 / 主界面记录模式预览框
 * 运行：node .claude/tests/test-sliders.js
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
const near = (a, b, eps) => Math.abs(a - b) <= (eps || 1e-6);
const ev = (extra) => Object.assign({ preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {}, target: null, clientX: 0, clientY: 0, pointerId: 1, repeat: false, key: '', ctrlKey: false, deltaY: 0, dataTransfer: null }, extra);
const tick = () => new Promise((r) => setTimeout(r, 5));

// 连线记录：用于验证滤波链路的实际接法（EQ 顺序、低切两级）
const edges = [];
const wire = (o) => { o.connect = function (d) { edges.push([o, d]); }; o.disconnect = function () {}; return o; };
const hasEdge = (a, b) => edges.some((e) => e[0] === a && e[1] === b);

/* ---------------- WebAudio 桩 ---------------- */
function makeParam(v) {
  return {
    value: v || 0,
    setTargetAtTime(t) { this.value = t; },
    setValueAtTime(t) { this.value = t; },
    linearRampToValueAtTime(t) { this.value = t; },
    exponentialRampToValueAtTime(t) { this.value = t; },
    setValueCurveAtTime() {}, cancelScheduledValues() {}, cancelAndHoldAtTime() {}
  };
}
class CtxStub {
  constructor(channels, length, sampleRate) {
    this.destination = { connect() {}, disconnect() {} };
    this.currentTime = 0;
    this.sampleRate = sampleRate || 44100;
    this.state = 'running';
    this.length = length || 44100;
    this.__channels = channels || 2;
    this.__gains = [];
    this.__srcs = [];
  }
  resume() { return Promise.resolve(); }
  suspend() { return Promise.resolve(); }
  createGain() { const g = wire({ gain: makeParam(1) }); this.__gains.push(g); return g; }
  createBufferSource() {
    const src = {
      buffer: null, loop: false, playbackRate: makeParam(1), connect() {}, disconnect() {}, onended: null,
      startArgs: null, stopArgs: null,
      start: function () { this.startArgs = Array.prototype.slice.call(arguments); },
      stop: function () { this.stopArgs = Array.prototype.slice.call(arguments); }
    };
    this.__srcs.push(src);
    return src;
  }
  createBiquadFilter() { return wire({ type: '', frequency: makeParam(350), Q: makeParam(1), gain: makeParam(0), detune: makeParam(0) }); }
  createDelay() { return { delayTime: makeParam(0), connect() {}, disconnect() {} }; }
  createOscillator() { return { type: '', frequency: makeParam(440), detune: makeParam(0), connect() {}, disconnect() {}, start() {}, stop() {}, setPeriodicWave() {} }; }
  createWaveShaper() { return wire({ curve: null, oversample: 'none' }); }
  createConvolver() { return { buffer: null, connect() {}, disconnect() {} }; }
  createDynamicsCompressor() { return wire({ threshold: makeParam(-1), knee: makeParam(0), ratio: makeParam(12), attack: makeParam(0.003), release: makeParam(0.2) }); }
  createChannelSplitter() { return { connect() {}, disconnect() {} }; }
  createChannelMerger() { return { connect() {}, disconnect() {} }; }
  createPanner() {
    return {
      panningModel: '', distanceModel: '', rolloffFactor: 0, refDistance: 1,
      positionX: makeParam(0), positionY: makeParam(0), positionZ: makeParam(-1),
      connect() {}, disconnect() {}, setPosition() {}, setOrientation() {}
    };
  }
  createPeriodicWave(real, imag) { return { real: real, imag: imag }; }
  createBuffer(ch, len, sr) {
    const chans = [];
    for (let i = 0; i < ch; i++) chans.push(new Float32Array(Math.max(1, len | 0)));
    return { numberOfChannels: ch, length: Math.max(1, len | 0), sampleRate: sr, duration: len / sr, getChannelData: (c) => chans[c] };
  }
  decodeAudioData() { return Promise.resolve(this.createBuffer(2, Math.round(0.5 * 44100), 44100)); }
  startRendering() { return Promise.resolve(this.createBuffer(this.__channels, this.length, this.sampleRate)); }
}

/* ---------------- DOM 桩 ---------------- */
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
      if (el.attrs.title) el.title = el.attrs.title;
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
  getBoundingClientRect() { return { left: 0, top: 0, width: 900, height: 300, right: 900, bottom: 300 }; }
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
  dispatchEvent2() {}
  getContext() { return canvas2d(); }
}
const html = fs.readFileSync(DIR + 'index.html', 'utf8');
const byId = new Map();
{ const re = /id="([^"]+)"/g; let m; while ((m = re.exec(html)) !== null) { if (!byId.has(m[1])) { const el = new Elem('div'); el.id = m[1]; byId.set(m[1], el); } } }
{ // input 类元素解析真实属性（min/max/step/value/type），数值编辑框依赖
  const re = /<input([^>]*\bid="([^"]+)"[^>]*)>/g; let m;
  while ((m = re.exec(html)) !== null) {
    const el = byId.get(m[2]);
    if (!el) continue;
    const am = /([a-zA-Z_][\w-]*)="([^"]*)"/g; let a;
    while ((a = am.exec(m[1])) !== null) {
      el.attrs[a[1]] = a[2];
      if (a[1] === 'class') a[2].split(/\s+/).forEach((c) => c && el.classList.add(c));
      if (a[1] === 'min') el.min = a[2];
      if (a[1] === 'max') el.max = a[2];
      if (a[1] === 'step') el.step = a[2];
      if (a[1] === 'value') el.value = a[2];
      if (a[1] === 'type') el.type = a[2];
    }
  }
}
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

/* ---------------- 沙盒与加载 ---------------- */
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
  } catch (e) {
    loadOk = false;
    console.log('✗ 脚本加载失败：' + f + ' → ' + (e && e.message ? e.message : e));
  }
  if (f === 'audio-engine.js') {
    vm.runInContext(`(function(){ window.__engines = window.__engines || []; window.__ctxs = window.__ctxs || []; var R = window.AudioContext; window.AudioContext = new Proxy(R, { construct: function(T, a) { var inst = new T(...a); window.__ctxs.push(inst); return inst; } }); var R2 = window.OfflineAudioContext; window.OfflineAudioContext = new Proxy(R2, { construct: function(T, a) { var inst = new T(...a); window.__ctxs.push(inst); return inst; } }); var RE = window.AudioEngine; window.AudioEngine = new Proxy(RE, { construct: function(T, a) { var inst = new T(...a); window.__engines.push(inst); return inst; } }); })();`, sandbox, { filename: 'wrap.js' });
  }
  for (const k of Object.keys(sandbox.window)) { if (!(k in sandbox)) sandbox[k] = sandbox.window[k]; }
  if (f === 'audio-engine.js') sandbox.AudioEngine = sandbox.window.AudioEngine; // 包装器重赋值后同步
}
ok(loadOk, '页面 8 个脚本全部无异常加载（含 main.js 构造 AudioEngine）');
if (!loadOk) process.exit(1);

const engines = sandbox.window.__engines || [];
const engine = engines[engines.length - 1];
ok(!!engine, 'AudioEngine 已实例化');

/* 引擎方法间谍 */
const tweakCalls = [];
const origSetTweak = engine.setTweak;
engine.setTweak = function (k, v) { tweakCalls.push({ key: k, v: v }); return origSetTweak.call(this, k, v); };
const speedCalls = [];
const origSetSpeed = engine.setSpeed;
engine.setSpeed = function (r) { speedCalls.push(r); return origSetSpeed.call(this, r); };
const mixCalls = [];
const origSetMix = engine.setMix;
engine.setMix = function (s) { mixCalls.push(s); return origSetMix.call(this, s); };
const seekCalls = [];
const origSeek = engine.seek;
engine.seek = function (t) { seekCalls.push(t); return origSeek.call(this, t); };
const tracksContainer = byId.get('tracks-container');
const tracksWrap = byId.get('studio-tracks-wrap');
const cursorLeftPx = () => {
  const layer = byId.get('playhead-layer');
  const seg = layer.children.find((c) => c.classList && c.classList.contains('playhead-seg'));
  return seg ? (parseFloat(seg.style.left) || 0) : -999;
};

/* 载入 0.5s 测试音频 */
const testBuf = new CtxStub(2, 22050, 44100).createBuffer(2, 22050, 44100);
engine.loadBuffer(testBuf, 'test.mp3');
ok(engine.duration > 0, 'loadBuffer：时长 = ' + engine.duration.toFixed(3) + 's');

/* ---------------- 11 微调滑块 ---------------- */
const TWEAK_KEYS = ['muffle', 'reverb', 'warmth', 'echo', 'drift', 'width', 'bass', 'mid', 'treble', 'rumble', 'volume'];
const tweakInputs = createdEls.filter((e) => e.tagName === 'INPUT' && e.type === 'range' && e.classList.contains('slider'));
ok(tweakInputs.length === TWEAK_KEYS.length, '微调滑块数量 = ' + tweakInputs.length + '（期望 ' + TWEAK_KEYS.length + '）');

const sliderKeys = [];
for (const input of tweakInputs) {
  tweakCalls.length = 0;
  input.value = '0.85';
  input.dispatch('input');
  const call = tweakCalls.find((c) => c.v === 0.85);
  const key = call ? call.key : null;
  sliderKeys.push(key);
  const row = input.parentNode && input.parentNode.parentNode;
  const valEl = row ? row.children.find((c) => c.classList.contains('tweak-value')) : null;
  // 低切显示实际频率（Hz）、EQ 三段显示实际增益（dB），其余行显示百分比
  const FMT_KEYS = ['rumble', 'bass', 'mid', 'treble'];
  const dispOk = !!valEl && (FMT_KEYS.includes(key) ? /(Hz|dB)$/.test(valEl.textContent) : valEl.textContent === '85%');
  ok(!!key && TWEAK_KEYS.includes(key) && dispOk,
    '滑块 → 引擎：key=' + key + '，数值文本 ' + (valEl ? valEl.textContent : '—'));
}
ok(new Set(sliderKeys).size === TWEAK_KEYS.length, '11 个滑块与引擎微调键一一对应');

/* 参数方向（0/50/100 三点） */
engine.loadBuffer(testBuf, 'test.mp3');
const P = {};
for (const v of [0, 0.5, 1]) {
  const snap = {};
  for (const k of TWEAK_KEYS) {
    TWEAK_KEYS.forEach((k2) => origSetTweak.call(engine, k2, 0.5));
    origSetTweak.call(engine, k, v);
    snap[k] = engine._computeParams();
  }
  P[v] = snap;
}
const dir = (name, key, prop, cmp) => {
  const a = P[0][key][prop], b = P[0.5][key][prop], c = P[1][key][prop];
  ok(cmp(a, b, c), name + '：0%=' + fmt(a) + ' 50%=' + fmt(b) + ' 100%=' + fmt(c));
};
function fmt(x) { return typeof x === 'number' ? (Math.abs(x) >= 100 ? x.toFixed(0) : x.toFixed(3)) : String(x); }
dir('朦胧度', 'muffle', 'lowpassCutoff', (a, b, c) => c < b && a >= b);
dir('混响', 'reverb', 'reverbWet', (a, b, c) => c > b && a <= b);
dir('温暖度', 'warmth', 'saturation', (a, b, c) => c > b && a <= b);
dir('回声', 'echo', 'echoWet', (a, b, c) => c > b && a === b);
dir('飘忽感', 'drift', 'chorus', (a, b, c) => c > b && a === b);
dir('声场宽度', 'width', 'stereoWidth', (a, b, c) => near(b, 1) && c > 1 && a < 1);
dir('低频', 'bass', 'lowGain', (a, b, c) => c > b && a < b);
dir('中频', 'mid', 'midGain', (a, b, c) => c > b && a < b);
dir('高频', 'treble', 'highGain', (a, b, c) => c > b && a < b);
// 低切：0%（最底）= 不切，往上单调升高（旧版 0~50% 是死区，所以这里要求 b > a）
dir('低切', 'rumble', 'highpass', (a, b, c) => c > b && b > a);
dir('音量', 'volume', 'volumeGain', (a, b, c) => near(b, 1) && near(a, 0) && c > 1);

/* ---------------- 逐滑块重置（13 个） ---------------- */
const rowResetBtn = (input) => {
  const fader = input.parentNode;
  const row = fader && fader.parentNode;
  return (row && row.children.find((c) => c.classList && c.classList.contains('slider-reset'))) || null;
};
const perSliderBtns = tweakInputs.map(rowResetBtn);
const speedResetBtn = byId.get('mask-speed-reset');
const mixResetBtn = byId.get('mix-reset');
ok(perSliderBtns.every(Boolean) && !!speedResetBtn && !!mixResetBtn, '11 微调 + 倍速 + 强度：重置按钮齐备');
const maskSpeedEl = byId.get('mask-speed');
const mixEl = byId.get('mix-strength');
// 各行初始值：低切深度在最底（0），其余在中间（0.5）
const initialOfIdx = (i) => (sliderKeys[i] === 'rumble' ? 0 : 0.5);
tweakInputs.forEach((inp, i) => { inp.value = String(initialOfIdx(i)); inp.dispatch('input'); });
maskSpeedEl.value = '1'; maskSpeedEl.dispatch('input');
mixEl.value = '0.5'; mixEl.dispatch('input');
ok(perSliderBtns.every((b) => b.hidden) && speedResetBtn.hidden && mixResetBtn.hidden, '初始状态：13 个重置按钮全部不出现');
let timingOk = true, isolationOk = true, restoreOk = true;
for (let round = 0; round < 3; round++) {
  const idx = round % 11;
  const input = tweakInputs[idx];
  const btn = perSliderBtns[idx];
  const init = initialOfIdx(idx);
  input.value = String(init === 0 ? 0.8 : 0.8); input.dispatch('input');
  if (btn.hidden) timingOk = false;
  if (perSliderBtns.some((b, i) => i !== idx && !b.hidden)) timingOk = false;
  tweakCalls.length = 0;
  btn.dispatch('click');
  const kc = tweakCalls.filter((c) => c.v === init);
  if (kc.length !== 1 || kc[0].key !== sliderKeys[idx]) isolationOk = false;
  if (parseFloat(input.value) !== init || !btn.hidden) restoreOk = false;
}
ok(timingOk && isolationOk && restoreOk, '逐滑块重置：时机/单一性/复位 3 轮全对');

/* ---------------- 3D 环绕 ---------------- */
const surroundCalls = [];
const origSetSurround = engine.setSurround;
engine.setSurround = function (s, r) { surroundCalls.push({ s: s, r: r }); return origSetSurround.call(this, s, r); };
const surroundSpeedEl = byId.get('surround-speed');
const surroundRangeEl = byId.get('surround-range');
const surroundSpeedResetBtn = byId.get('surround-speed-reset');
const surroundRangeResetBtn = byId.get('surround-range-reset');
const surroundStateEl = byId.get('surround-state');
sandbox.window.MaskStudio.open('t.mp3', testBuf, null);
ok(byId.get('surround-section').hidden === false, '3D 环绕功能区已显示');
ok(surroundStateEl.textContent === '关闭' && surroundSpeedResetBtn.hidden && surroundRangeResetBtn.hidden, '环绕初始：关闭、重置按钮不出现');
surroundSpeedEl.value = '0.5'; surroundSpeedEl.dispatch('input');
ok(surroundStateEl.textContent === '关闭' && !surroundSpeedResetBtn.hidden && surroundRangeResetBtn.hidden, '仅速度 >0：仍关闭，仅速度按钮出现');
surroundRangeEl.value = '0.6'; surroundRangeEl.dispatch('input');
const graphS = engine._graph.surround;
ok(surroundStateEl.textContent === '环绕中' && near(graphS.wet.gain.value, 1) && near(graphS.dry.gain.value, 0), '速度+范围 → 环绕中，湿路开/干路关');
ok(near(graphS.oscSin.frequency.value, 1 / 10, 1e-6) && near(graphS.orbitX.gain.value, 1.8), '速度 0.5 → 10.0s/圈；范围 0.6 → 半径 1.8');

/* 环绕匀速性：轨迹必须是以听者为圆心的正圆。
   Web Audio 规范：连到 AudioParam 的信号与固有值【相加】——位置三轴固有值残留非 0
   会使圆轨道平移、听者偏离圆心，导致各方位角速度不均（脑后方明显更快）。 */
const pz = graphS.panner.positionZ, px = graphS.panner.positionX;
ok(pz.value === 0 && px.value === 0, '位置三轴固有值为 0（轨道以听者为圆心，不被平移）');
ok(near(graphS.oscSin.frequency.value, graphS.oscCos.frequency.value, 1e-12), '两轴同频（正圆轨迹，非椭圆/Lissajous）');
// 由实际参数推算一圈内的角速度离散度：应为 1.000（完全均匀）
function angSpread(radius, zOff) {
  let prev = null, mn = Infinity, mx = 0;
  const N = 20000;
  for (let i = 0; i <= N; i++) {
    const th = i / N * 2 * Math.PI;
    const a = Math.atan2(radius * Math.sin(th), radius * Math.cos(th) + zOff);
    if (prev !== null) {
      let d = a - prev;
      while (d > Math.PI) d -= 2 * Math.PI;
      while (d < -Math.PI) d += 2 * Math.PI;
      const r = Math.abs(d);
      if (r > mx) mx = r;
      if (r < mn) mn = r;
    }
    prev = a;
  }
  return mx / mn;
}
ok(near(angSpread(graphS.orbitX.gain.value, pz.value), 1, 1e-6),
  '一圈内角速度完全均匀（快慢比 = 1.000）→ 各方位速度一致、圈时与显示值相符');
ok(angSpread(graphS.orbitX.gain.value, -1) > 3 && angSpread(3, -1) > 1.9,
  '（对照）固有值残留 −1 → 轨道平移、方位速度差 2～3.5 倍 —— 即本次修复的 bug');

/* 环绕时「兹拉兹拉」爆裂声的两处根因防护：
   ① HRTF 交叉馈送叠加峰值超过 0dBFS → 硬削波；② 立体声输入交给 HRTF 的下混差异。 */
ok(graphS.panner.panningModel === 'equalpower',
  '环绕改用等功率声像（HRTF 滤波器切换是持续爆裂声的根源，等功率无滤波器切换）');
ok(graphS.panner.channelCount === 1 && graphS.panner.channelCountMode === 'explicit',
  '送入 panner 前显式降为单声道（左右声像只由位置决定，行为可预测）');
const lc = graphS.limit && graphS.limit.curve;
ok(!!lc && lc.length > 100, 'HRTF 湿路串入软限幅器');
const lcAt = (x) => lc[Math.round((x + 1) / 2 * (lc.length - 1))];
ok(near(graphS.limitPre.gain.value, 0.4) && near(graphS.limitPost.gain.value, 2.5),
  '软限幅前后有 0.4 / 2.5 的预缩放：WaveShaper 只处理 ±1 以内，不会把超限峰值钳成硬削波');
ok(near(lcAt(0.2), 0.2, 0.01) && near(lcAt(-0.2), -0.2, 0.01) && near(lcAt(0.3), 0.3, 0.01),
  '源信号 0.8 以下完全线性（日常电平零染色）');
ok(Math.abs(lcAt(1) - 0.38) < 0.005, '曲线端点换算后对应输出峰值 0.95');
// 源峰值 2.0 → 预缩放 0.8 → 曲线 ~0.368 → 还原 ~0.92，未撞到端点钳位
const peak2 = lcAt(2.0 * 0.4) * 2.5;
ok(peak2 < 0.95 && peak2 > 0.85, '源峰值 2.0 仍被平滑压到 0.95 以内（此前 >1 会直接被钳成方波）');
ok(hasEdge(graphS.limitPre, graphS.limit) && hasEdge(graphS.limit, graphS.limitPost) && hasEdge(graphS.limitPost, graphS.wet),
  'panner → 预增益 → 软限幅 → 还原增益 → 湿路 串接正确');

surroundRangeEl.value = '0'; surroundRangeEl.dispatch('input');
ok(near(graphS.wet.gain.value, 0) && near(graphS.dry.gain.value, 1) && surroundRangeResetBtn.hidden && !surroundSpeedResetBtn.hidden, '范围归 0 → 直通；仅范围按钮消失');
surroundSpeedEl.value = '0'; surroundSpeedEl.dispatch('input');
ok(surroundSpeedResetBtn.hidden && surroundStateEl.textContent === '关闭', '速度归 0 → 全部回初始');
ok(near(graphS.orbitX.gain.value, 0) && near(graphS.orbitZ.gain.value, 0),
  '关闭环绕时轨道半径收回 0（panner 停住，下次开启从静止接管）');
surroundSpeedEl.value = '0.8'; surroundSpeedEl.dispatch('input');
surroundRangeEl.value = '1'; surroundRangeEl.dispatch('input');
ok(near(graphS.oscSin.frequency.value, 1 / 6.4, 1e-6) && near(graphS.orbitX.gain.value, 3), '速度 0.8/范围 1 → 6.4s 一圈、半径 3');
engine.applyPreset(sandbox.REMIX_PRESETS[0]);
ok(near(graphS.wet.gain.value, 1) && near(engine._computeParams().reverbWet, 0.3), '切换预设后环绕保持且与预设共存');

/* ---------------- 声音远近（听感距离） ---------------- */
const distanceSliderEl = byId.get('distance-slider');
const distanceValEl = byId.get('distance-val');
const distanceStateEl = byId.get('distance-state');
const distanceResetBtn = byId.get('distance-reset');
const D = engine._graph.distance;
ok(!!D, '远近级调试句柄已暴露');
ok(byId.get('distance-section').hidden === false, '声音远近功能区已显示（正常调节之下、环绕之上）');
ok(hasEdge(D.air, D.level) && hasEdge(D.level, graphS.dry) && hasEdge(D.level, graphS.panner),
  '远近级接在宽度级之后：空气吸收 → 直达声 → 环绕干路/HRTF 湿路');
ok(hasEdge(D.level, D.send) && hasEdge(D.send, D.preDelay),
  '距离早期反射支路：直达声 → 送出 → 预延迟 → 反射卷积');
ok(near(D.air.gain.value, 0) && near(D.side.gain.value, 1) && near(D.level.gain.value, 1) && near(D.send.gain.value, 0) && near(D.preDelay.delayTime.value, 0),
  '距离 0 = 全直通（高频 +0dB / 声场 1 / 电平 1 / 反射送出 0 / 预延迟 0）→ 不改变任何既有音色');
ok(distanceValEl.textContent === '0.5 m' && distanceStateEl.textContent === '原声' && distanceResetBtn.hidden,
  '远近初始：0.5 m、原声、重置按钮不出现');
distanceSliderEl.value = '1'; distanceSliderEl.dispatch('input');
// 等响度补偿：wetRatio = 1.15，comp = 1/√(1+1.3225) × 1.08
const comp1 = (1 / Math.sqrt(1 + 1.15 * 1.15)) * 1.08;
ok(near(D.air.gain.value, -14) && near(D.level.gain.value, comp1) && near(D.send.gain.value, comp1 * 1.15),
  '距离 100% → 空气吸收 −14dB、反射强于直达（房间感压过直达声）');
ok(near(D.side.gain.value, 0.6), '距离 100% → 声场收窄到 60%（远处双耳差异变小，非音量类距离线索）');
ok(near(D.preDelay.delayTime.value, 0.03), '距离 100% → 反射比直达晚 30ms（空间更大的距离线索）');
ok(Math.abs(Math.hypot(D.level.gain.value, D.send.gain.value) - 1) < 0.15,
  '等响度：直达+反射的合成 RMS ≈ 1（距离变化，音量基本不变）');
ok(distanceStateEl.textContent === '远场' && distanceValEl.textContent === '25.0 m' && !distanceResetBtn.hidden,
  '距离 100% → 显示「远场 / 25.0 m」、重置按钮出现');
ok(D.convolver.buffer && D.convolver.buffer.length === Math.floor(44100 * 0.65) && D.convolver.normalize === false,
  '反射脉冲 0.65s 且关闭浏览器自动归一化（湿路增益可精确补偿）');
ok(near(engine._computeParams().distance, 1), '距离已进入全量参数（导出走同一参数）');
engine.applyPreset(sandbox.REMIX_PRESETS[0]);
ok(near(engine._computeParams().distance, 1) && near(D.send.gain.value, comp1 * 1.15), '切换预设后距离保持（独立于预设/效果强度）');
distanceSliderEl.value = '0.5'; distanceSliderEl.dispatch('input');
ok(distanceStateEl.textContent === '中景' && distanceValEl.textContent === (0.5 + 24.5 * 0.25).toFixed(1) + ' m',
  '距离 50% → 中景、米数按平方映射显示');
ok(near(D.level.gain.value, (1 / Math.sqrt(1 + 0.575 * 0.575)) * 1.04),
  '距离 50% → 直达声只降约 0.9dB（前半程几乎不变音量）');
distanceResetBtn.dispatch('click');
ok(parseFloat(distanceSliderEl.value) === 0 && distanceResetBtn.hidden && distanceStateEl.textContent === '原声' && near(D.send.gain.value, 0),
  '重置按钮 → 回到原声（直通）');

/* ---------------- 低切 24dB/oct 两级 + EQ 顺序 + 低频增强收敛 ---------------- */
const F = engine._graph.filters;
ok(!!F, '滤波器调试句柄已暴露');
ok(hasEdge(F.highShelf, F.hpCutA) && hasEdge(F.hpCutA, F.hpCutB) && hasEdge(F.hpCutB, F.shaper),
  '低切两级串在 EQ 之后、饱和器之前');
ok(!hasEdge(F.highShelf, F.shaper),
  '饱和器不再直连 EQ（低切确实插在中间，提低频不会绕过低切把轰鸣送进饱和）');
ok(hasEdge(F.input, F.highpass) && hasEdge(F.lowEq, F.midPeak),
  '固定 20Hz 保护级仍在链路最前，低频增强仍在 EQ 段内');
ok(near(F.hpCutA.Q.value, 0.541, 1e-3) && near(F.hpCutB.Q.value, 1.307, 1e-3),
  '两级 Q = 0.541 / 1.307（四阶 Butterworth，通带平坦、阻带更陡）');
ok(F.highpass.frequency.value === 20, '保护级固定 20Hz：不随低切推子变化');
ok(F.lowEq.type === 'peaking' && F.lowEq.frequency.value === 80,
  '低频增强改为 80Hz 打点（peaking），不再用 lowshelf 无差别抬起整个次低频');

/* ---------------- 主输出安全限幅（防止低频/混响/宽度叠加后鼓点削波） ---------------- */
const LIM = engine._graph.limiter;
ok(!!LIM, '主限幅调试句柄已暴露');
ok(hasEdge(LIM.bus, LIM.pre) && hasEdge(LIM.pre, LIM.comp) &&
   hasEdge(LIM.comp, LIM.shaper) && hasEdge(LIM.shaper, LIM.post) &&
   hasEdge(LIM.post, engine._graph.output),
  '主总线：mixBus → 0.4 预增益 → 压缩器 → 软削波 → 2.5 还原 → output');
ok(near(LIM.comp.threshold.value, -1) && near(LIM.comp.ratio.value, 12) &&
   near(LIM.comp.attack.value, 0.003),
  '限幅参数：−1dBFS 阈值、12:1、3ms 启动（只压接近满刻度的峰值）');
ok(hasEdge(engine._graph.surround.dry, LIM.bus) && hasEdge(engine._graph.surround.wet, LIM.bus) &&
   hasEdge(engine._graph.distance.wet, LIM.bus) && hasEdge(engine._graph.metroGain, LIM.bus),
  '干声/环绕/早期反射/节拍器全部先汇总到限幅总线');

engine.clearPreset();
// 回归锁：清预设/新建引擎后「默认不能有任何低切」——曾经因中性值 0.5 配上新映射，
// 导致每首歌默认被 24dB/oct 切掉 80Hz 以下（低频像被删掉一样）
ok(near(engine._computeParams().highpass, 20, 0.1), '默认（原声、微调归位）低切 = 20Hz：不切，低频完整保留');
engine.setTweak('rumble', 0);
ok(near(engine.highpassHz(), 20, 0.1), '低切最底 → 20Hz（不切）');
engine.setTweak('rumble', 0.5);
const hpMid = engine.highpassHz();
engine.setTweak('rumble', 1);
const hpMax = engine.highpassHz();
ok(near(hpMax, 320, 0.5), '低切最顶 → 320Hz（旧逻辑只有 80Hz，所以「100% 还不够深」）');
ok(hpMid > 20 && hpMid < hpMax, '低切中点 → ' + hpMid.toFixed(0) + 'Hz：整条行程单调升高、无死区');
ok(near(F.hpCutA.frequency.value, hpMax, 0.5) && near(F.hpCutB.frequency.value, hpMax, 0.5),
  '两级低切同步到 ' + hpMax.toFixed(0) + 'Hz（合计 24dB/oct）');
engine.setTweak('rumble', 0);

engine.setTweak('bass', 1);
ok(near(engine._computeParams().lowGain, 9, 0.01), '低频增强 100% → +9dB');
ok(F.lowEq.type === 'peaking' && F.lowEq.frequency.value === 80 && near(F.lowEq.Q.value, 0.7, 1e-9),
  '低频增强滤波：80Hz 打点 Q0.7（覆盖 60~150Hz，30~40Hz 轰鸣区不再被抬高）');
engine.setTweak('bass', 0);
ok(near(engine._computeParams().lowGain, -9, 0.01), '低频增强 0% → −9dB（对称）');
engine.setTweak('bass', 0.5);

// 推子旁的数值显示实际截止频率（单位与滑块 0~1 不同）
const tweakRows = byId.get('tweak-group').querySelectorAll('.tweak-row');
const rumbleRow = tweakRows.filter(function (r) {
  const lb = r.querySelector('.tweak-label');
  return lb && lb.textContent === '低切深度';
})[0];
ok(!!rumbleRow, '找到「低切深度」行（共 ' + tweakRows.length + ' 行）');
const rumbleVal = rumbleRow && rumbleRow.querySelector('.tweak-value');
const rumbleSlider = rumbleRow && rumbleRow.querySelector('input');
byId.get('preset-grid').children[0].dispatch('click'); // 点「原声」→ 重置全部微调到各自初始位
ok(!!rumbleVal && rumbleVal.textContent === '不切', '低切初始停在最底并显示「不切」：' + (rumbleVal ? rumbleVal.textContent : '未找到'));
ok(parseFloat(rumbleSlider.value) === 0, '低切滑块初始位置 = 最底（value 0）');
rumbleSlider.value = '1'; rumbleSlider.dispatch('input');
ok(/320 Hz/.test(rumbleVal.textContent), '拖到最顶 → 显示 ' + rumbleVal.textContent);
rumbleSlider.value = '0.6'; rumbleSlider.dispatch('input');
ok(/ Hz$/.test(rumbleVal.textContent) && !/不切/.test(rumbleVal.textContent),
  '拉到中间 → 显示 ' + rumbleVal.textContent + '（不再有死区）');
rumbleSlider.value = '0'; rumbleSlider.dispatch('input');
ok(/不切/.test(rumbleVal.textContent), '回到最底 → 显示 ' + rumbleVal.textContent);
// 重置按钮：以「最底」为基准（不是 50%）
const rumbleReset = rumbleRow.querySelector('.slider-reset');
ok(rumbleReset.hidden === true, '停在初始位 → 重置按钮隐藏');
rumbleSlider.value = '0.8'; rumbleSlider.dispatch('input');
ok(rumbleReset.hidden === false, '偏离初始位 → 重置按钮出现');
rumbleReset.dispatch('click');
ok(parseFloat(rumbleSlider.value) === 0 && /不切/.test(rumbleVal.textContent), '点重置 → 回到最底「不切」（基准是 0 不是 50%）');
// 效果强度会缩放实际频率 → 显示要跟着更新
const mixSlider = byId.get('mix-strength');
rumbleSlider.value = '1'; rumbleSlider.dispatch('input');
mixSlider.value = '1'; mixSlider.dispatch('input');
ok(/800 Hz/.test(rumbleVal.textContent),
  '低切满值 + 效果强度偏激 → 显示同步为 ' + rumbleVal.textContent + '（有 800Hz 上限兜底，不会切到没底）');
mixSlider.value = '0.5'; mixSlider.dispatch('input');
ok(/320 Hz/.test(rumbleVal.textContent), '效果强度回 50% → 显示回到 ' + rumbleVal.textContent);
byId.get('preset-grid').children[0].dispatch('click'); // 点「原声」
ok(parseFloat(rumbleSlider.value) === 0 && /不切/.test(rumbleVal.textContent),
  '切回原声 → 低切复位到最底并显示 ' + rumbleVal.textContent);

/* ---------------- 滑块数值点击输入（全站共用组件） ---------------- */
const openEditor = (valEl) => { valEl.dispatch('click'); return document.body.children.find((c) => c.classList && c.classList.contains('value-editor')); };
const editorField = (box) => box.querySelector('.value-editor-input');
const pressEnter = (field) => field.dispatch('keydown', ev({ key: 'Enter', preventDefault() {}, stopPropagation() {} }));
const pressEsc = (field) => field.dispatch('keydown', ev({ key: 'Escape' }));
const blankClick = () => { document.docDispatch('pointerdown', ev({ target: document.body })); document.docDispatch('click', ev({ target: document.body })); };

(function valueEditorTests() {
  const row0 = tweakInputs[0].parentNode && tweakInputs[0].parentNode.parentNode;
  const valEl0 = row0.children.find((c) => c.classList.contains('tweak-value'));
  const input0 = tweakInputs[0];
  const btn0 = perSliderBtns[0];

  let box = openEditor(valEl0);
  ok(!!box && editorField(box).value === '0.5', '点击数值 → 弹框出现，预填当前值 0.5');
  let field = editorField(box);
  field.value = '0.73'; field.dispatch('input');
  ok(!field.classList.contains('invalid'), '合法小数 0.73 → 无红边');
  pressEnter(field);
  ok(!document.body.children.some((c) => c.classList && c.classList.contains('value-editor')), 'Enter 确定 → 弹框关闭');
  ok(parseFloat(input0.value) === 0.73 && valEl0.textContent === '73%' && tweakCalls[tweakCalls.length - 1].key === sliderKeys[0] && near(tweakCalls[tweakCalls.length - 1].v, 0.73),
    '自定义 0.73 → 滑块/显示/引擎三方同步');

  box = openEditor(valEl0); field = editorField(box);
  field.value = 'abc'; field.dispatch('input');
  ok(field.classList.contains('invalid'), '非法输入 abc → 红边提示');
  pressEnter(field);
  ok(parseFloat(input0.value) === 0.73 && valEl0.textContent === '73%', '非法输入确定 → 保持原值 0.73（错误输入处理）');

  box = openEditor(valEl0); field = editorField(box);
  field.value = '5'; pressEnter(field);
  ok(parseFloat(input0.value) === 1 && valEl0.textContent === '100%', '超范围 5 → 钳制到上限 1');

  box = openEditor(valEl0); field = editorField(box);
  field.value = '-2'; pressEnter(field);
  ok(parseFloat(input0.value) === 0 && valEl0.textContent === '0%', '低于范围 -2 → 钳制到下限 0');

  box = openEditor(valEl0); field = editorField(box);
  blankClick();
  ok(!document.body.children.some((c) => c.classList && c.classList.contains('value-editor')), '点空白 → 弹框关闭（确定）');
  ok(parseFloat(input0.value) === 0 && valEl0.textContent === '0%', '空白确定但未输入 → 保持原值 0');

  box = openEditor(valEl0); field = editorField(box);
  field.value = '0.9'; pressEsc(field);
  ok(parseFloat(input0.value) === 0 && valEl0.textContent === '0%', 'Esc 取消 → 保持原值，弹框关闭');

  box = openEditor(valEl0); field = editorField(box);
  field.value = '0.5'; pressEnter(field);
  ok(parseFloat(input0.value) === 0.5 && btn0.hidden, '调回初始 0.5 → 数值/引擎复位且重置按钮消失');

  /* 倍速：步进量化 */
  const speedBox = openEditor(byId.get('mask-speed-val'));
  const speedField = editorField(speedBox);
  speedField.value = '1.234'; pressEnter(speedBox.querySelector('.value-editor-input'));
  ok(parseFloat(maskSpeedEl.value) === 1.23 && byId.get('mask-speed-val').textContent === '1.23x',
    '倍速输入 1.234 → 按 0.01 量化 1.23，显示 1.23x');

  /* 进度条：input+change 双派发 → 引擎真正跳转（当前音频 0.5s，输入 0.4） */
  const seekBox = openEditor(byId.get('time-current'));
  const seekField = editorField(seekBox);
  seekField.value = '0.4'; pressEnter(seekBox.querySelector('.value-editor-input'));
  ok(near(parseFloat(byId.get('seek').value), 0.4, 1e-9) && seekCalls.some((t) => near(t, 0.4, 1e-9)) && byId.get('time-current').textContent === '00:00',
    '进度输入 0.4 → 引擎 seek(0.4)（input+change 双派发）');
})();

/* ---------------- 拼接：每段音量 + 主界面记录模式 + 最终导出 ---------------- */
(async () => {
  sandbox.window.SpliceStudio.loadTracks([
    { name: 'a.mp3', buffer: testBuf },
    { name: 'b.mp3', buffer: testBuf }
  ]);
  await tick(); await tick();
  const volInputs = createdEls.filter((e) => e.tagName === 'INPUT' && e.classList.contains('splice-vol'));
  ok(volInputs.length === 2, '拼接两段各自出现音量滑块');
  volInputs[0].value = '0.3'; volInputs[0].dispatch('input');
  ok(volInputs[0].parentNode.querySelector('.splice-vol-val').textContent === '30%', '第 1 段音量 30% 显示同步');
  byId.get('btn-splice-preview').dispatch('click'); // 试听 = 渲染混音 → 检查离线图每段增益
  await tick(); await tick(); await tick();
  const offline = sandbox.window.__ctxs[sandbox.window.__ctxs.length - 1];
  ok(offline.__gains.length === 2 && near(offline.__gains[0].gain.value, 0.3) && near(offline.__gains[1].gain.value, 1),
    '渲染混音：第 1 段增益 0.3 / 第 2 段增益 1（音量进入渲染链）');
  byId.get('btn-splice-preview').dispatch('click'); // 停止试听
  await tick();

  /* ---------------- 主界面：记录模式实时预览框 ---------------- */
  document.docDispatch('drop', ev({ dataTransfer: { files: [{ name: 'song.mp3', arrayBuffer: async () => new ArrayBuffer(16) }] } }));
  await tick(); await tick();
  const sRow = tracksContainer.children.find((c) => c.classList && c.classList.contains('track-row'));
  ok(!!sRow, '主界面导入 1 条音频');
  const sCanvas = sRow.querySelector('.track-canvas');
  const sLayer = byId.get('playhead-layer');
  const sWave = () => sRow.querySelector('.track-wave');
  const recBox = () => sWave().children.find((c) => c.classList && c.classList.contains('record-range'));
  tracksWrap.dispatch('contextmenu', ev({ clientX: cursorLeftPx() + 4 }));
  const ctxMenu = document.body.children.find((c) => c.classList && c.classList.contains('ctx-menu') && !c.classList.contains('rename-box'));
  ok(!!ctxMenu && ctxMenu.hidden === false && ctxMenu.querySelectorAll('.ctx-item').length === 5, '右键光标 → 菜单含 5 项');
  ctxMenu.querySelectorAll('.ctx-item')[4].dispatch('click'); // 开始记录自定义范围
  sCanvas.dispatch('pointerdown', ev({ clientX: 400 }));
  sandbox.window.dispatch && sandbox.window.dispatch('pointerup', ev({ clientX: 400 }));
  pump(1);
  const box1 = recBox();
  ok(!!box1 && parseFloat(box1.style.width) > 0, '记录模式中预览框恒显示（起点→光标）');
  document.docDispatch('click', ev({ target: document.body })); // 点空白退出
  ok(!recBox() && ctxMenu.hidden === true, '点空白 → 退出记录模式且预览框清除（下次不残留）');
  tracksWrap.dispatch('contextmenu', ev({ clientX: cursorLeftPx() + 4 }));
  ctxMenu.querySelectorAll('.ctx-item')[4].dispatch('click'); // 再次开始
  sCanvas.dispatch('pointerdown', ev({ clientX: 400 }));
  sandbox.window.dispatch && sandbox.window.dispatch('pointerup', ev({ clientX: 400 }));
  pump(1);
  ctxMenu.hidden = false;
  ctxMenu.querySelectorAll('.ctx-item')[0].dispatch('click'); // 结束记录 → 变为正式选区
  const selBox = tracksContainer.children.find((c) => c.classList && c.classList.contains('selection-range') && !c.classList.contains('record-range'));
  ok(!!selBox && !recBox(), '结束记录 → 转为正式选区框，记录预览框消失');
  document.docDispatch('click', ev({ target: document.body }));

  /* ---------------- 叠加：背景音乐选择（整段保留 / 范围外铲除） ---------------- */
  sandbox.window.OverlayStudio.loadTracks([
    { name: '甲.mp3', buffer: testBuf },
    { name: '乙.mp3', buffer: testBuf }
  ], [901, 902]);
  await tick(); await tick();
  ok(byId.get('btn-ov-stepplay').hidden === false, '第 1 步：走带播放按钮可见');
  const ovWaves = createdEls.filter((e) => e.classList && e.classList.contains('ov-card-wave'));
  ok(ovWaves.length === 2, '叠加第 1 步：两张音频卡片');
  ovWaves[0].dispatch('pointerdown', ev({ clientX: 100, button: 0 }));
  sandbox.window.dispatch('pointermove', ev({ clientX: 300 }));
  sandbox.window.dispatch('pointerup', ev({ clientX: 500 }));   // 甲范围 [0.0556, 0.2778]
  ovWaves[1].dispatch('pointerdown', ev({ clientX: 150, button: 0 }));
  sandbox.window.dispatch('pointermove', ev({ clientX: 300 }));
  sandbox.window.dispatch('pointerup', ev({ clientX: 450 }));   // 乙范围 [0.0833, 0.25]
  byId.get('btn-ov-next').dispatch('click');
  await tick();
  ok(byId.get('btn-ov-stepplay').hidden === true, '第 2 步：上一步旁的试听按钮已隐藏（只留对齐设置卡内按钮）');
  let bgBtns = createdEls.filter((e) => e.classList && e.classList.contains('ov-bg-btn')).slice(-2);
  ok(bgBtns.length === 2 && bgBtns[0].classList.contains('active') && !bgBtns[1].classList.contains('active'),
    '第二步出现背景选择：默认音乐1（甲）为背景');
  /* 显示断言：上条 = 背景所选范围（对齐窗口），下条 = 片段（offset 0 = 范围左缘对齐） */
  const ovTimeline = createdEls.filter((e) => e.id === 'ov-timeline').pop();
  const ovBarU = ovTimeline && ovTimeline.querySelector('#ov-bar-u');
  const ovBarL = ovTimeline && ovTimeline.querySelector('#ov-bar-l');
  ok(!!ovBarU && !!ovBarL, '对齐设置双条已渲染');
  const W = 900;
  const axisA = 0.2222; // 视图轴 = 对齐窗口 = 甲范围长 0.2222
  ok(near(parseFloat(ovBarU.style.left), 0, 1) && near(parseFloat(ovBarU.style.width), W, 1),
    '背景条（甲）= 所选范围波形：铺满整个视图轴（0.2222s，非整段）');
  ok(near(parseFloat(ovBarL.style.left), 0, 1) && near(parseFloat(ovBarL.style.width), W * 0.1667 / axisA, 1),
    '非背景条（乙）左缘与背景范围左缘对齐：left 0 / width ≈ 675');
  const tagsA = createdEls.filter((e) => e.classList && e.classList.contains('splice-wave-tag')).slice(-2);
  ok(tagsA[0].textContent.indexOf('背景·所选范围') !== -1 && tagsA[1].textContent.indexOf('仅叠加范围') !== -1,
    '标签：上=背景·所选范围 / 下=仅叠加范围（默认甲背景）');
  ok(ovTimeline.querySelectorAll('#btn-ov-swap').length === 0, '调换顺序按钮已移除（由背景选择决定上下）');

  /* 偏移滑块行程 = 片段在背景范围（对齐窗口）内的两个极限 */
  const offInput = byId.get('ov-step-body').querySelector('input');
  ok(!!offInput && offInput.min === '0' && near(parseFloat(offInput.max), 0.0556, 0.001),
    '滑块范围：min 0（范围左缘对齐）～ max 0.0556（右缘对齐 = 0.2222 − 0.1667）');
  offInput.value = String(offInput.max); offInput.dispatch('input');
  ok(near(parseFloat(ovBarL.style.left), 225, 1) && near(parseFloat(ovBarL.style.left) + parseFloat(ovBarL.style.width), 900, 1),
    '滑到最右 → 片段右缘与背景范围右缘对齐（left+width = 900）');
  offInput.value = '0'; offInput.dispatch('input');
  ok(near(parseFloat(ovBarL.style.left), 0, 1), '滑回最左 → 片段左缘与背景范围左缘对齐');

  const ovPreviewBtn = createdEls.filter((e) => e.id === 'btn-ov-preview').pop();
  ovPreviewBtn.dispatch('click');
  await tick(); await tick(); await tick();
  let offline2 = sandbox.window.__ctxs[sandbox.window.__ctxs.length - 1];
  const srcs = offline2.__srcs;
  const bgSrc = srcs.find((s) => !s.stopArgs);
  const clipSrc = srcs.find((s) => !!s.stopArgs);
  ok(!!bgSrc && !!clipSrc, '渲染混音：背景声源整段、非背景声源有 stop（范围外铲除）');
  ok(near(bgSrc.startArgs[0], 0, 1e-6) && bgSrc.startArgs.length === 1, '背景（甲）整段从输出 0（显示是范围、导出是整段）');
  ok(near(clipSrc.startArgs[0], 0.0556, 0.001) && near(clipSrc.startArgs[1], 0.0833, 0.001) && near(clipSrc.stopArgs[0], 0.2222, 0.001),
    '非背景（乙）：输出 0.056s（= 甲范围起点）起、缓冲 0.083s 起、播 0.167s（范围外铲除）');

  /* 倍速 ≠ 1：片段内容偏移必须是缓冲时间（范围起点），时长 = 范围长 / 倍速 */
  const allOvInputs = byId.get('ov-step-body').querySelectorAll('input'); // 0 偏移 / 1,2 音量 / 3,4 倍速
  const rate2Input = allOvInputs[4];
  rate2Input.value = '1.2'; rate2Input.dispatch('input');
  await tick();
  ovPreviewBtn.dispatch('click'); // 停
  await tick();
  ovPreviewBtn.dispatch('click'); // 按新倍速重启
  await tick(); await tick(); await tick();
  const offline3 = sandbox.window.__ctxs[sandbox.window.__ctxs.length - 1];
  const clip3 = offline3.__srcs.find((s) => !!s.stopArgs);
  ok(near(clip3.startArgs[0], 0.0556, 0.001) && near(clip3.startArgs[1], 0.0833, 0.001) && near(clip3.stopArgs[0], 0.0556 + 0.1667 / 1.2, 0.001),
    '乙倍速 1.2：起点仍在甲范围起点 0.056s，内容从 0.083s 播起，时长缩为 0.139s');
  rate2Input.value = '1'; rate2Input.dispatch('input');

  bgBtns = createdEls.filter((e) => e.classList && e.classList.contains('ov-bg-btn')).slice(-2);
  bgBtns[1].dispatch('click');
  await tick();
  bgBtns = createdEls.filter((e) => e.classList && e.classList.contains('ov-bg-btn')).slice(-2);
  ok(!bgBtns[0].classList.contains('active') && bgBtns[1].classList.contains('active'), '切换背景 → 音乐2 active');
  const tags = createdEls.filter((e) => e.classList && e.classList.contains('splice-wave-tag')).slice(-2);
  ok(tags[0].textContent.indexOf('背景·所选范围') !== -1 && tags[1].textContent.indexOf('仅叠加范围') !== -1,
    '切换背景 → 标签互换：上=音乐2 背景·所选范围 / 下=音乐1 仅叠加范围');
  const axisB = 0.2222; // 视图轴 = max(乙范围 0.1667, 甲片段 0.2222) = 0.2222（片段撑大轴）
  const ovTimelineB = createdEls.filter((e) => e.id === 'ov-timeline').pop(); // 重建后的新时间轴
  const ovBarU2 = ovTimelineB && ovTimelineB.querySelector('#ov-bar-u');
  const ovBarL2 = ovTimelineB && ovTimelineB.querySelector('#ov-bar-l');
  ok(near(parseFloat(ovBarU2.style.left), 0, 1) && near(parseFloat(ovBarU2.style.width), W * 0.1667 / axisB, 1),
    '背景条（乙）= 所选范围：width ≈ 675（短于片段时轴被片段撑大）');
  ok(near(parseFloat(ovBarL2.style.left), 0, 1) && near(parseFloat(ovBarL2.style.width), W, 1),
    '非背景条（甲）片段铺满轴：width ≈ 900（片段长于背景范围 → 滑块锁 0）');

  const offInput2 = byId.get('ov-step-body').querySelector('input');
  ok(parseFloat(offInput2.max) === 0, '乙为背景：甲片段长于乙范围 → 滑块 max 0（无滑动空间）');

  const ovPreviewBtn2 = createdEls.filter((e) => e.id === 'btn-ov-preview').pop();
  ovPreviewBtn2.dispatch('click'); // 停止前一次试听（桩中 onended 不自动触发）
  await tick();
  ovPreviewBtn2.dispatch('click'); // 以新背景重新开始试听
  await tick(); await tick(); await tick();
  offline2 = sandbox.window.__ctxs[sandbox.window.__ctxs.length - 1];
  const bgSrc2 = offline2.__srcs.find((s) => !s.stopArgs);
  const clipSrc2 = offline2.__srcs.find((s) => !!s.stopArgs);
  ok(!!bgSrc2 && !!clipSrc2, '背景切换后：渲染仍是 一整段 + 一范围片段');
  ok(near(bgSrc2.startArgs[0], 0, 1e-6) && near(clipSrc2.startArgs[0], 0.0833, 0.001) && near(clipSrc2.startArgs[1], 0.0556, 0.001) && near(clipSrc2.stopArgs[0], 0.3056, 0.001),
    '乙为背景：乙整段从 0；甲范围在输出 0.083s（= 乙范围起点）起、播 0.222s（范围外铲除）');

  /* ---------------- 离线渲染（环绕开启 + 宽度级 + 回声 + 淡入淡出共存） ---------------- */
  surroundSpeedEl.value = '0.6'; surroundSpeedEl.dispatch('input');
  surroundRangeEl.value = '0.8'; surroundRangeEl.dispatch('input');
  engine.setSpeed(1);
  origSetTweak.call(engine, 'width', 1);
  origSetTweak.call(engine, 'echo', 1);
  ok(near(graphS.wet.gain.value, 1) && near(graphS.orbitX.gain.value, 2.4), '导出前环绕参数就绪（湿路开、半径 2.4）');
  const buf = await engine.renderToBuffer();
  ok(!!buf && buf.numberOfChannels >= 1, '带 3D 环绕离线导出 → ' + (buf ? buf.numberOfChannels + 'ch / ' + buf.duration.toFixed(2) + 's' : '失败'));

  finish();
})();

function finish() {
  console.log(failures === 0 ? '\n=== 全部通过 ===' : '\n=== ' + failures + ' 项失败 ===');
  process.exit(failures === 0 ? 0 : 1);
}
