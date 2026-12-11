/* Remix Studio — 工作进度持久化验收测试
 * 覆盖：存储探测（成功/失败降级）、状态签名、WAV 编码正确性、落盘（元数据+音频分存、
 *      只重写变化的轨道）、恢复往返（轨道/参数/所在页面）、恢复期间不写盘、
 *      工程文件容器往返、损坏文件安全失败
 * 运行：node .claude/tests/test-persist.js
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
const pumpTicks = async (n) => { for (let i = 0; i < n; i++) await tick(); };

const DUR = 2;                     // 测试音频时长（秒）
const SR = 44100;

/* ---------------- 内存版 IndexedDB ---------------- */
function makeFakeIdb(opts) {
  opts = opts || {};
  const data = { meta: new Map(), audio: new Map() };
  const log = [];
  const db = {
    __data: data,
    __log: log,
    objectStoreNames: { contains: () => true },
    close() {},
    transaction(store) {
      const tx = { oncomplete: null, onerror: null, onabort: null, error: null };
      const map = data[store];
      const done = () => { if (tx.oncomplete) tx.oncomplete(); };
      setTimeout(done, 0);   // 请求在微任务里完成，事务完成在宏任务 → 调用方来得及挂 oncomplete
      tx.objectStore = () => ({
        put(val, key) {
          log.push({ store, op: 'put', key });
          const r = { result: undefined, error: null, onsuccess: null, onerror: null };
          queueMicrotask(() => { if (opts.failWrite) { r.error = new Error('quota'); if (r.onerror) r.onerror(); return; } map.set(key, val); if (r.onsuccess) r.onsuccess(); });
          return r;
        },
        get(key) {
          log.push({ store, op: 'get', key });
          const r = { result: undefined, onsuccess: null, onerror: null };
          queueMicrotask(() => { r.result = map.get(key); if (r.onsuccess) r.onsuccess(); });
          return r;
        },
        delete(key) {
          log.push({ store, op: 'delete', key });
          const r = { result: undefined, onsuccess: null, onerror: null };
          queueMicrotask(() => { map.delete(key); if (r.onsuccess) r.onsuccess(); });
          return r;
        },
        getAllKeys() {
          const r = { result: undefined, onsuccess: null, onerror: null };
          queueMicrotask(() => { r.result = Array.from(map.keys()); if (r.onsuccess) r.onsuccess(); });
          return r;
        },
        clear() {
          log.push({ store, op: 'clear' });
          const r = { result: undefined, onsuccess: null, onerror: null };
          queueMicrotask(() => { map.clear(); if (r.onsuccess) r.onsuccess(); });
          return r;
        }
      });
      return tx;
    }
  };
  return {
    __db: db,
    open() {
      const r = { result: null, error: null, onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null };
      setTimeout(() => {
        if (opts.failOpen) { r.error = new Error('blocked'); if (r.onerror) r.onerror(); return; }
        r.result = db;
        if (r.onsuccess) r.onsuccess();
      }, 0);
      return r;
    }
  };
}

/* ---------------- WebAudio 桩 ---------------- */
function makeParam(v) {
  return {
    value: v || 0,
    setTargetAtTime(t) { this.value = t; }, setValueAtTime(t) { this.value = t; },
    linearRampToValueAtTime(t) { this.value = t; }, exponentialRampToValueAtTime(t) { this.value = t; },
    setValueCurveAtTime() {}, cancelScheduledValues() {}, cancelAndHoldAtTime() {}
  };
}
const decodeCalls = [];
class CtxStub {
  constructor(channels, length, sampleRate) {
    this.destination = { connect() {}, disconnect() {} };
    this.currentTime = 0;
    this.sampleRate = sampleRate || SR;
    this.state = 'running';
    this.length = length || SR;
    this.__channels = channels || 2;
  }
  resume() { return Promise.resolve(); }
  createGain() { return { gain: makeParam(1), connect() {}, disconnect() {} }; }
  createBiquadFilter() { return { type: '', frequency: makeParam(350), Q: makeParam(1), gain: makeParam(0), detune: makeParam(0), connect() {}, disconnect() {} }; }
  createDelay() { return { delayTime: makeParam(0), connect() {}, disconnect() {} }; }
  createOscillator() { return { type: '', frequency: makeParam(440), detune: makeParam(0), connect() {}, disconnect() {}, start() {}, stop() {}, setPeriodicWave() {} }; }
  createWaveShaper() { return { curve: null, oversample: 'none', connect() {}, disconnect() {} }; }
  createConvolver() { return { buffer: null, connect() {}, disconnect() {} }; }
  createDynamicsCompressor() { return { threshold: makeParam(-1), knee: makeParam(0), ratio: makeParam(12), attack: makeParam(0.003), release: makeParam(0.2), connect() {}, disconnect() {} }; }
  createChannelSplitter() { return { connect() {}, disconnect() {} }; }
  createChannelMerger() { return { connect() {}, disconnect() {} }; }
  createPanner() { return { panningModel: '', distanceModel: '', rolloffFactor: 0, refDistance: 1, positionX: makeParam(0), positionY: makeParam(0), positionZ: makeParam(0), connect() {}, disconnect() {}, setPosition() {}, setOrientation() {} }; }
  createPeriodicWave() { return {}; }
  createBufferSource() { return { buffer: null, loop: false, playbackRate: makeParam(1), connect() {}, disconnect() {}, start() {}, stop() {}, onended: null }; }
  createBuffer(ch, len, sr) {
    const chans = [];
    for (let i = 0; i < ch; i++) chans.push(new Float32Array(Math.max(1, len | 0)));
    return { numberOfChannels: ch, length: Math.max(1, len | 0), sampleRate: sr, duration: Math.max(1, len | 0) / sr, getChannelData: (c) => chans[c] };
  }
  decodeAudioData(ab) {
    decodeCalls.push(ab);
    return Promise.resolve(this.createBuffer(2, Math.round(DUR * SR), SR));
  }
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
    this.files = null;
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
      if (el.attrs.value) el.value = el.attrs.value;
      if (el.attrs.type) el.type = el.attrs.type;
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
  getContext() { return canvas2d(); }
}
const html = fs.readFileSync(DIR + 'index.html', 'utf8');
const byId = new Map();
{ const re = /id="([^"]+)"/g; let m; while ((m = re.exec(html)) !== null) { if (!byId.has(m[1])) { const el = new Elem('div'); el.id = m[1]; byId.set(m[1], el); } } }
{ const re = /<input([^>]*\bid="([^"]+)"[^>]*)>/g; let m;
  while ((m = re.exec(html)) !== null) {
    const el = byId.get(m[2]); if (!el) continue;
    const am = /([a-zA-Z_][\w-]*)="([^"]*)"/g; let a;
    while ((a = am.exec(m[1])) !== null) {
      el.attrs[a[1]] = a[2];
      if (a[1] === 'class') a[2].split(/\s+/).forEach((c) => c && el.classList.add(c));
      if (a[1] === 'type') el.type = a[2];
      if (a[1] === 'value') el.value = a[2];
    }
    el.tagName = 'INPUT';   // 这些 id 对应的就是 input 元素
  }
}
/* 桩保真度补丁：真实 index.html 里蒙版页的控件是嵌在 #page-mask 内的，
   而本桩的 byId 元素彼此独立、没有层级关系。这里按 index.html 的结构把它们挂进去，
   使「蒙版页内控件扫描」能被真实驱动。 */
(function () {
  const mask = byId.get('page-mask');
  if (!mask) return;
  ['mask-speed', 'mix-strength', 'surround-speed', 'surround-range', 'distance-slider', 'metro-switch', 'seek'].forEach(function (id) {
    const el = byId.get(id);
    if (el) mask.appendChild(el);
  });
})();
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
  hidden: false,
  body: new Elem('body'), documentElement: new Elem('html')
};

/* ---------------- 沙盒与加载 ---------------- */
const rafQ = [];
const fakeIdb = makeFakeIdb();
const sandbox = {
  console, setTimeout, clearTimeout, setInterval, clearInterval, atob, btoa,
  performance: { now: () => 0 },
  requestAnimationFrame: (fn) => { rafQ.push(fn); return rafQ.length; },
  cancelAnimationFrame: () => {},
  alert() {}, confirm: () => false, prompt: () => null,
  Blob: require('buffer').Blob,
  TextEncoder, TextDecoder,
  Event: function Event(type) { this.type = type; this.preventDefault = function () {}; this.stopPropagation = function () {}; },
  Element: Elem,
  document, navigator: { userAgent: 'node' },
  indexedDB: fakeIdb,
  window: {
    addEventListener: (t, f) => { (winL[t] = winL[t] || []).push(f); },
    removeEventListener: (t, f) => { const a = winL[t]; if (a) { const i = a.indexOf(f); if (i >= 0) a.splice(i, 1); } },
    dispatch: (t, evv) => { (winL[t] || []).slice().forEach((f) => f(evv)); },
    scrollTo() {},
    location: { href: 'file://' }
  }
};
sandbox.window.AudioContext = CtxStub;
sandbox.window.OfflineAudioContext = CtxStub;
vm.createContext(sandbox);
function pump(n) { for (let i = 0; i < n; i++) { rafQ.splice(0).forEach((f) => f()); } }

const scripts = ['rain-data.js', 'audio-engine.js', 'exporter.js', 'value-editor.js', 'studio.js', 'main.js', 'splice.js', 'overlay.js', 'persist.js'];
let loadOk = true;
for (const f of scripts) {
  try {
    vm.runInContext(fs.readFileSync(DIR + f, 'utf8'), sandbox, { filename: f });
    for (const k of Object.keys(sandbox.window)) { if (!(k in sandbox)) sandbox[k] = sandbox.window[k]; }
  } catch (e) {
    loadOk = false;
    console.log('✗ 脚本加载失败：' + f + ' → ' + (e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : e));
  }
}
ok(loadOk, '页面 ' + scripts.length + ' 个脚本（含 persist.js）全部无异常加载');
if (!loadOk) process.exit(1);

const P = sandbox.window.Persist;
const T = P && P._test;
ok(!!P && !!T, 'window.Persist 与测试句柄已挂载');

const dropFile = (name) => ({ name, arrayBuffer: async () => new ArrayBuffer(16) });
const importN = async (n) => {
  const files = [];
  for (let i = 0; i < n; i++) files.push(dropFile('曲' + (i + 1) + '.mp3'));
  document.docDispatch('drop', ev({ dataTransfer: { files } }));
  await pumpTicks(8);
};
const title = () => P._test;

/* ---------------- A. 存储探测 ---------------- */
(async function main() {
  await pumpTicks(6);
  ok(P.isAvailable() === true, '假 IndexedDB 可用 → 探测判定「自动保存可用」');

  const st = document.getElementById('persist-status');
  ok(st.textContent.indexOf('自动保存：已开启') === 0, '状态行显示自动保存已开启：' + st.textContent);

  /* ---------------- B. WAV 编码正确性 ---------------- */
  const src = new CtxStub(2, Math.round(0.25 * SR), SR).createBuffer(2, Math.round(0.25 * SR), SR);
  // 左声道：-1→1 斜坡；右声道：恒定 0.5
  const l = src.getChannelData(0), r = src.getChannelData(1);
  for (let i = 0; i < l.length; i++) { l[i] = i / (l.length - 1) * 2 - 1; r[i] = 0.5; }
  const wavBlob = await T.encodeTrack(src);
  const wav = new DataView(await wavBlob.arrayBuffer());
  const tag = (o) => String.fromCharCode(wav.getUint8(o), wav.getUint8(o + 1), wav.getUint8(o + 2), wav.getUint8(o + 3));
  ok(tag(0) === 'RIFF' && tag(8) === 'WAVE' && tag(12) === 'fmt ' && tag(36) === 'data', 'WAV 头：RIFF/WAVE/fmt/data 就位');
  ok(wav.getUint16(22, true) === 2 && wav.getUint32(24, true) === SR && wav.getUint16(34, true) === 16,
    'WAV 参数：立体声 / ' + SR + 'Hz / 16bit');
  ok(wav.getUint32(40, true) === l.length * 4, 'data 长度 = 帧数×4（' + (l.length * 4) + ' 字节）');
  // 采样值：与导出同规格的 float→int16 转换
  const s0 = wav.getInt16(44, true), sMid = wav.getInt16(44 + 4 * Math.floor(l.length / 2), true);
  ok(near(s0, -0x8000, 1), '首采样 = −32768（斜坡起点 −1）');
  ok(near(sMid, 0, 40), '中点采样 ≈ 0');
  ok(near(wav.getInt16(46, true), Math.round(0.5 * 0x7FFF), 1), '右声道恒定 0.5 → 16383');

  /* ---------------- C. 导入 + 参数 → 状态签名 ---------------- */
  await importN(2);
  const tracks0 = sandbox.window.Studio.getTracks();
  ok(tracks0.length === 2 && tracks0[0].name === '曲1.mp3', '导入 2 条音频（' + tracks0.map((t) => t.name).join('、') + '）');

  const sig1 = T.signatureOf(T.collectMeta().meta);
  const sig2 = T.signatureOf(T.collectMeta().meta);
  ok(sig1 === sig2, '状态签名稳定：连续采集两次完全相同');

  // 从主界面进入蒙版页并调参数（走真实入口：openPageByKey → openMask → showPage）
  ok(sandbox.window.Studio.openPageByKey('mask', [tracks0[0].id]) === true, '从主界面进入蒙版页（真实入口）');
  await pumpTicks(2);
  ok(document.getElementById('page-mask').hidden === false, '蒙版页已显示');
  const presetGrid = document.getElementById('preset-grid');
  ok(presetGrid.children.length > 0, '预设卡片已渲染（' + presetGrid.children.length + ' 张）');
  // 第 0 张是「原声」清空卡，第 1 张才是第一个模板（雾气）
  ok(/原声/.test(presetGrid.children[0].innerHTML), '首张为「原声」清空卡（结构未变）');
  presetGrid.children[1].dispatch('click');
  const sSpeed = document.getElementById('surround-speed');
  const sRange = document.getElementById('surround-range');
  const sDist = document.getElementById('distance-slider');
  sSpeed.value = '0.6'; sSpeed.dispatch('input');
  sRange.value = '0.8'; sRange.dispatch('input');
  sDist.value = '0.7'; sDist.dispatch('input');
  await pumpTicks(2);

  const snapMeta = T.collectMeta().meta;
  const sig3 = T.signatureOf(snapMeta);
  ok(sig3 !== sig1, '改参数 → 状态签名变化（触发自动保存）');
  ok(snapMeta.mask && snapMeta.mask.presetId === 'fog', '快照采集到蒙版预设：' + snapMeta.mask.presetId);
  ok(snapMeta.mask.controls['surround-speed'] === '0.6' && snapMeta.mask.controls['surround-range'] === '0.8',
    '快照采集到环绕推子：速度 0.6 / 范围 0.8');
  ok(snapMeta.mask.controls['distance-slider'] === '0.7',
    '快照采集到声音远近推子：0.7');
  ok(snapMeta.pageKey === 'mask', '快照记录「当时在蒙版页」');
  ok(snapMeta.studio.tracks.length === 2 && snapMeta.studio.tracks[0].name === '曲1.mp3', '主界面轨道元数据已采集');
  ok(Array.isArray(snapMeta.mask.tweaks) === false && typeof snapMeta.mask.tweaks === 'object',
    '微调 11 项以对象采集（' + Object.keys(snapMeta.mask.tweaks).length + ' 项）');

  /* ---------------- D. 落盘 ---------------- */
  await T.clearStores();
  T.pastGrace();                                   // 跳过开场宽限期（自动保存开场 1.2s 内不写盘）
  fakeIdb.__db.__log.length = 0;
  await T.save(true);                              // force：首次全量写
  const w1 = fakeIdb.__db.__log.filter((x) => x.op === 'put' && x.store === 'audio').length;
  ok(w1 === 2, '首次保存写入 2 条轨道音频（实际 ' + w1 + '）');
  ok(fakeIdb.__db.__data.meta.has('session'), '元数据已写入 meta 库');
  ok(fakeIdb.__db.__data.audio.size === 2, 'audio 库有 2 条记录');

  fakeIdb.__db.__log.length = 0;
  await T.save(false);                             // 无变化：不应重写音频
  const w2 = fakeIdb.__db.__log.filter((x) => x.op === 'put' && x.store === 'audio').length;
  ok(w2 === 0, '无变化时音频一条都不重写（只有元数据落盘）');
  // 关键：保存动作本身不得改变签名，否则轮询会判定「有变化」→ 无限保存
  ok(T.signatureOf(T.collectMeta().meta) === T.status().lastSig,
    '保存后签名不变 → 不会自己触发下一次保存（无保存死循环）');

  // 存一份「蒙版页 + 2 轨」的快照：这就是“离开时的工作现场”，下面用它验证恢复
  const maskSnap = await T.readSnapshot();
  ok(maskSnap.meta.pageKey === 'mask' && maskSnap.meta.audioIds.length === 2,
    '已落盘的快照记录着「蒙版页 + 2 个音频」（离开时的现场）');

  fakeIdb.__db.__log.length = 0;
  sandbox.window.Studio.openPageByKey(null);       // 回到主界面（子界面里不能导入）
  await importN(1);                                // 新增一条轨道
  await T.save(false);
  const w3 = fakeIdb.__db.__log.filter((x) => x.op === 'put' && x.store === 'audio').length;
  ok(w3 === 1, '新增 1 条轨道 → 只编码这 1 条（不重写另外两条）');

  /* ---------------- E. 恢复往返 ---------------- */
  // 先把现场破坏掉：换回原声、环绕归零、退出页面 —— 恢复后应全部回来
  presetGrid.children[0].dispatch('click');        // 原声（清空预设）
  sSpeed.value = '0'; sSpeed.dispatch('input');
  sRange.value = '0'; sRange.dispatch('input');
  sDist.value = '0'; sDist.dispatch('input');
  await pumpTicks(2);
  ok(sandbox.window.MaskStudio.getState().presetId === null, '现场已破坏：预设被清空');
  ok(sandbox.window.MaskStudio.getState().controls['surround-speed'] === '0', '现场已破坏：环绕归零');
  ok(sandbox.window.MaskStudio.getState().controls['distance-slider'] === '0', '现场已破坏：声音远近归零');

  decodeCalls.length = 0;
  const snap = maskSnap;
  ok(!!snap && snap.blobs.length === snap.meta.audioIds.length, '读回快照：音频条数与元数据一致');

  // 恢复期间不写盘
  T.setRestoring(true);
  fakeIdb.__db.__log.length = 0;
  await T.save(false);
  ok(fakeIdb.__db.__log.filter((x) => x.op === 'put').length === 0, '恢复期间任何写盘都被抑制');
  T.setRestoring(false);

  const res = await T.applySnapshot(snap.meta, snap.blobs);
  await pumpTicks(4);
  const after = sandbox.window.Studio.getTracks();
  ok(after.length === snap.meta.studio.tracks.length,
    '恢复后轨道数一致（' + after.length + ' = ' + snap.meta.studio.tracks.length + '）');
  ok(after.map((t) => t.name).join('|') === snap.meta.studio.tracks.map((t) => t.name).join('|'),
    '恢复后轨道名称与顺序一致：' + after.map((t) => t.name).join('、'));
  ok(after.every((t) => near(t.buffer.duration, DUR, 1e-6)), '恢复后每条音频时长正确（' + DUR + 's）');
  let maxId = 0; after.forEach((t) => { if (t.id > maxId) maxId = t.id; });
  ok(sandbox.window.Studio.getSession().nextId === maxId + 1,
    'nextId 修正为 max(id)+1 = ' + (maxId + 1) + '（避免新导入 id 冲突）');
  ok(decodeCalls.length === after.length, '恢复时逐条解码（decodeAudioData 调用 ' + decodeCalls.length + ' 次）');
  const backWav = new DataView(decodeCalls[0]);
  ok(String.fromCharCode(backWav.getUint8(0), backWav.getUint8(1), backWav.getUint8(2), backWav.getUint8(3)) === 'RIFF',
    '交给解码器的是合法 WAV 字节（RIFF 头）');

  // 蒙版参数是否跟着回来
  const mst = sandbox.window.MaskStudio.getState();
  ok(mst.presetId === snapMeta.mask.presetId, '恢复后蒙版预设一致：' + mst.presetId);
  ok(mst.controls['surround-speed'] === '0.6' && mst.controls['surround-range'] === '0.8',
    '恢复后环绕推子一致：速度 ' + mst.controls['surround-speed'] + ' / 范围 ' + mst.controls['surround-range']);
  ok(mst.controls['distance-slider'] === '0.7',
    '恢复后声音远近一致：' + mst.controls['distance-slider'] + '（含距离级参数）');
  ok(document.getElementById('distance-state').textContent === '远场',
    '恢复后远近状态标签同步：' + document.getElementById('distance-state').textContent);
  ok(res.pageKey === 'mask' && res.pageOk === true && document.getElementById('page-mask').hidden === false,
    '恢复后回到当时所在的蒙版页');

  // 兜底：落盘的 nextId 偏低（快照过期/损坏）时按 max(id)+1 修正，否则下次导入会撞 id
  const tampered = JSON.parse(JSON.stringify(maskSnap.meta));
  tampered.studio.nextId = 1;
  await T.applySnapshot(tampered, maskSnap.blobs);
  await pumpTicks(4);
  ok(sandbox.window.Studio.getSession().nextId === maxId + 1,
    '落盘 nextId 偏低 → 兜底为 max(id)+1 = ' + (maxId + 1) + '（不会撞 id）');

  /* 旧快照迁移：低切旧语义里 0~0.5 都表示「不切」，
     若原样灌进新映射（0.5 = 80Hz）就会凭空切掉低频——必须迁移 */
  const rumbleRowP = byId.get('tweak-group').querySelectorAll('.tweak-row').filter(function (r) {
    const lb = r.querySelector('.tweak-label');
    return lb && lb.textContent === '低切深度';
  })[0];
  const rumbleInpP = rumbleRowP && rumbleRowP.querySelector('input');
  const rumbleValP = rumbleRowP && rumbleRowP.querySelector('.tweak-value');
  ok(!!rumbleInpP && !!rumbleValP, '找到低切推子（用于迁移断言）');

  const legacy = JSON.parse(JSON.stringify(maskSnap.meta));
  legacy.ver = 1;
  legacy.mask.tweaks.rumble = 0.5; // 旧语义 = 不切
  await T.applySnapshot(legacy, maskSnap.blobs);
  await pumpTicks(3);
  ok(parseFloat(rumbleInpP.value) === 0 && /不切/.test(rumbleValP.textContent),
    '旧快照 rumble 0.5（旧语义「不切」）→ 迁移为最底「不切」，不会变成 80Hz 切掉低频');

  const legacy2 = JSON.parse(JSON.stringify(maskSnap.meta));
  legacy2.ver = 1;
  legacy2.mask.tweaks.rumble = 1; // 旧语义 = 切到底
  await T.applySnapshot(legacy2, maskSnap.blobs);
  await pumpTicks(3);
  ok(parseFloat(rumbleInpP.value) === 1 && /320 Hz/.test(rumbleValP.textContent),
    '旧快照 rumble 1.0（旧语义「切到底」）→ 迁移为 ' + rumbleValP.textContent + '（语义保持）');

  sandbox.window.Studio.openPageByKey(null);
  await pumpTicks(2);

  /* ---------------- E2. 子界面状态适配器往返（叠加 / 拼接） ---------------- */
  const idsAB = [sandbox.window.Studio.getTracks()[0].id, sandbox.window.Studio.getTracks()[1].id];

  // 叠加页：范围 / 背景 / 偏移 / 倍速 / 音量 / 步骤
  sandbox.window.Studio.openPageByKey('overlay', idsAB);
  await pumpTicks(2);
  const ovWant = {
    trackIds: idsAB,
    // 数据自洽：背景（音乐2，第 2 段）窗口 0.15~0.38，片段（音乐1）0.10~0.20 → 偏移 0.12 落在行程内
    segs: [{ range: { from: 0.10, to: 0.20 } }, { range: { from: 0.15, to: 0.38 } }],
    step: 1, offset: 0.12, rates: [1.2, 0.8], vols: [0.5, 1.5],
    bgIndex: 1, previewStartT: 0.2, dirty: true
  };
  sandbox.window.OverlayStudio.applyState(ovWant);
  await pumpTicks(2);
  const ovGot = sandbox.window.OverlayStudio.getState();
  ok(ovGot.segs.map((x) => x.range.from + '-' + x.range.to).join('|') === '0.1-0.2|0.15-0.38',
    '叠加：两段范围往返一致');
  ok(ovGot.bgIndex === 1 && near(ovGot.offset, 0.12, 1e-9) && ovGot.step === 1,
    '叠加：背景=音乐2 / 偏移 0.12 / 停在第 2 步');
  ok(ovGot.rates[0] === 1.2 && ovGot.rates[1] === 0.8 && ovGot.vols[0] === 0.5 && ovGot.vols[1] === 1.5,
    '叠加：倍速与音量往返一致');
  ok(ovGot.dirty === true, '叠加：脏标记还原为离开时的值（返回时仍会询问）');
  const ovCanvasW = createdEls.filter((e) => e.id === 'ov-bar-u').pop();
  ok(!!ovCanvasW, '叠加：恢复后第 2 步界面已重建（上条存在）');

  // 拼接页：段落音量/倍速 + 衔接（重叠、淡化）+ 激活衔接
  sandbox.window.Studio.openPageByKey('splice', idsAB);
  await pumpTicks(2);
  const spWant = {
    tracks: [{ volume: 0.4, userRate: 1.25, alignRate: 1, rate: 1.25 }, { volume: 1.7, userRate: 0.75, alignRate: 1, rate: 0.75 }],
    junctions: [{ overlap: 0.6, fade: true, fadeInSec: 3, fadeOutSec: 2 }],
    activeJunction: 0, overlap: 0.6, bpmAlignMode: false, dirty: true
  };
  sandbox.window.SpliceStudio.applyState(spWant);
  await pumpTicks(2);
  const spGot = sandbox.window.SpliceStudio.getState();
  ok(spGot.tracks.length === 2 && spGot.tracks[0].volume === 0.4 && spGot.tracks[1].volume === 1.7,
    '拼接：每段音量往返一致（0.4 / 1.7）');
  ok(spGot.tracks[0].userRate === 1.25 && spGot.tracks[1].userRate === 0.75,
    '拼接：每段倍速往返一致（1.25 / 0.75）');
  ok(spGot.junctions.length === 1 && near(spGot.junctions[0].overlap, 0.6, 1e-9)
    && spGot.junctions[0].fadeInSec === 3 && spGot.junctions[0].fadeOutSec === 2,
    '拼接：衔接重叠 0.6s / 淡入 3s / 淡出 2s 往返一致');
  ok(spGot.dirty === true, '拼接：脏标记还原为离开时的值');
  ok(document.getElementById('splice-overlap-val').textContent.indexOf('0.6') === 0,
    '拼接：界面上「重叠时长」已同步为 ' + document.getElementById('splice-overlap-val').textContent);

  // 恢复后回到主界面，避免影响后续工程文件用例
  sandbox.window.Studio.openPageByKey(null);
  await pumpTicks(2);

  /* ---------------- F. 工程文件容器往返 ---------------- */
  const snap2 = T.collectMeta();
  const built = await T.encodeProject(snap2.meta, snap2.sources);
  const file = built.blob;
  const head = new DataView(await file.slice(0, 12).arrayBuffer());
  const magic = new TextDecoder().decode(new Uint8Array(await file.slice(0, 8).arrayBuffer()));
  ok(magic === 'RMXPROJ1', '工程文件 magic 正确：' + magic);
  const hLen = head.getUint32(8, true);
  ok(hLen > 0 && file.size > 12 + hLen, '头部长度 ' + hLen + ' 字节，文件总长 ' + file.size + ' 字节');

  const dec = await T.decodeProject(file);
  ok(dec.meta.audios.length === snap2.sources.length, '解析出 ' + dec.meta.audios.length + ' 条轨道音频索引');
  ok(dec.blobs.every((b) => b && b.size > 44), '每条音频切片都含完整 WAV（>44 字节头）');
  // 音频字节逐字节一致
  const origBlob = await T.encodeTrack(snap2.sources[0].buffer);
  const a = new Uint8Array(await origBlob.arrayBuffer());
  const b = new Uint8Array(await dec.blobs[0].arrayBuffer());
  let same = a.length === b.length;
  if (same) for (let i = 0; i < a.length; i++) { if (a[i] !== b[i]) { same = false; break; } }
  ok(same, '工程文件里的音频与源音频逐字节一致（' + a.length + ' 字节）');

  const res2 = await T.applySnapshot(dec.meta, dec.blobs);
  await pumpTicks(4);
  const after2 = sandbox.window.Studio.getTracks();
  ok(after2.length === snap2.sources.length, '打开工程后轨道数一致（' + after2.length + '）');
  ok(after2.map((t) => t.name).join('|') === snap2.sources.map((t) => t.name).join('|'),
    '打开工程后轨道名称与顺序一致：' + after2.map((t) => t.name).join('、'));

  /* ---------------- G. 损坏文件 / 失败路径 ---------------- */
  let threw = false;
  try { await T.decodeProject(new (require('buffer').Blob)([new TextEncoder().encode('NOTAPROJECT-xxxxxxxxxx')])); }
  catch (e) { threw = true; }
  ok(threw, '损坏/非工程文件 → 解析抛错（调用方安全退回，不留半坏状态）');

  let threw2 = false;
  try { await T.applySnapshot({ ver: 999, studio: {} }, []); } catch (e) { threw2 = true; }
  ok(threw2, '版本不符的快照 → 拒绝恢复');

  finish();
})().catch((e) => { console.log('✗ 测试异常：' + (e && e.stack ? e.stack.split('\n').slice(0, 6).join('\n') : e)); process.exit(1); });

function finish() {
  console.log(failures === 0 ? '\n=== 全部通过 ===' : '\n=== ' + failures + ' 项失败 ===');
  process.exit(failures === 0 ? 0 : 1);
}
