/* ============================================================
 * Remix Studio — 工作进度持久化
 * 目标：因为各种原因离开页面后，重新打开能回到离开时的样子
 *   · 自动保存：定时比对状态签名，变化才落盘；音频仅在轨道变化时重编码
 *   · 自动恢复：启动时若发现上次进度，顶部横幅询问「恢复 / 丢弃」（绝不静默覆盖）
 *   · 工程文件：一键存成 .rmxproj（可备份、可换机器），双击 index.html 也能用
 * 存储：IndexedDB（元数据与音频分库存放）。本地 file:// 下 IndexedDB 可能被禁，
 *       探测不可用时自动降级为「只有工程文件」模式并在界面说明原因。
 * 音频格式：16 位 WAV（与导出同规格），恢复时用浏览器的 decodeAudioData 解回。
 * ============================================================ */
(function (global) {
  'use strict';

  const DB_NAME = 'remix-studio';
  const DB_VER = 1;
  const STORE_META = 'meta';
  const STORE_AUDIO = 'audio';
  const META_KEY = 'session';
  // 快照版本：1 = 低切旧映射（0~50% 是死区）；2 = 低切全行程（最底=不切）。
  // 版本 1 的快照必须迁移，否则旧的 rumble=0.5（旧语义「不切」）会变成新语义的 80Hz，凭空切掉低频
  const SNAP_VER = 2;
  const SNAP_VER_MIN = 1;
  const MAGIC = 'RMXPROJ1';
  const PROBE_TIMEOUT = 2500;
  const POLL_MS = 1000;
  const DEBOUNCE_MS = 1500;
  const START_GRACE_MS = 1200;  // 开场这段时间内不写盘（避免把「恢复中」的半成品写回去）
  const CHUNK = 1 << 17;        // 编码分块大小（采样/块）：让出主线程，不卡界面

  let db = null;
  let available = false;
  let restoring = false;
  let startedAt = Date.now();
  let lastSig = '';
  let lastSavedAt = 0;
  let debounceTimer = null;
  let pollTimer = null;
  let saving = false;

  const bufferSerials = new WeakMap(); // AudioBuffer → 自增序号（引用被替换即视为音频变化）
  let nextSerial = 1;
  const savedSerials = {};             // 轨道 id → 已落盘的序号

  let elBanner = null, elBannerText = null, elStatus = null;
  let elFileInput = null;

  /* ---------------- 小工具 ---------------- */
  function relativeTime(ms) {
    const d = Date.now() - ms;
    if (!isFinite(d) || d < 0) return '刚刚';
    const m = Math.floor(d / 60000);
    if (m < 1) return '刚刚';
    if (m < 60) return m + ' 分钟前';
    const h = Math.floor(m / 60);
    if (h < 24) return h + ' 小时前';
    return Math.floor(h / 24) + ' 天前';
  }
  function clockText(ms) {
    const d = new Date(ms);
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }
  function serialOf(buffer) {
    if (!buffer) return 0;
    let s = bufferSerials.get(buffer);
    if (!s) { s = nextSerial++; bufferSerials.set(buffer, s); }
    return s;
  }
  function toast(msg) {
    if (typeof global.showToast === 'function') { global.showToast(msg); return; }
    const el = document.getElementById('toast');
    if (!el) return;
    el.textContent = msg;
    el.hidden = false;
    setTimeout(function () { el.hidden = true; }, 1800);
  }

  /* ---------------- IndexedDB 薄封装 ---------------- */
  function req(r) {
    return new Promise(function (resolve, reject) {
      r.onsuccess = function () { resolve(r.result); };
      r.onerror = function () { reject(r.error || new Error('idb request failed')); };
    });
  }
  function txDone(tx) {
    return new Promise(function (resolve, reject) {
      tx.oncomplete = function () { resolve(); };
      tx.onerror = function () { reject(tx.error || new Error('idb tx failed')); };
      tx.onabort = function () { reject(tx.error || new Error('idb tx aborted')); };
    });
  }
  function openDB() {
    return new Promise(function (resolve, reject) {
      if (typeof indexedDB === 'undefined' || !indexedDB) { reject(new Error('此环境没有 IndexedDB')); return; }
      let settled = false;
      const timer = setTimeout(function () {
        if (settled) return;
        settled = true;
        reject(new Error('打开数据库超时'));
      }, PROBE_TIMEOUT);
      let r;
      try { r = indexedDB.open(DB_NAME, DB_VER); }
      catch (e) { clearTimeout(timer); reject(e); return; }
      r.onupgradeneeded = function () {
        const d = r.result;
        if (!d.objectStoreNames.contains(STORE_META)) d.createObjectStore(STORE_META);
        if (!d.objectStoreNames.contains(STORE_AUDIO)) d.createObjectStore(STORE_AUDIO);
      };
      r.onsuccess = function () {
        if (settled) { try { r.result.close(); } catch (e) {} return; }
        settled = true; clearTimeout(timer); resolve(r.result);
      };
      r.onerror = function () {
        if (settled) return;
        settled = true; clearTimeout(timer); reject(r.error || new Error('打开数据库失败'));
      };
      r.onblocked = function () {
        if (settled) return;
        settled = true; clearTimeout(timer); reject(new Error('数据库被其它标签页占用'));
      };
    });
  }
  async function idbPut(store, key, val) {
    const tx = db.transaction(store, 'readwrite');
    await req(tx.objectStore(store).put(val, key));
    await txDone(tx);
  }
  async function idbGet(store, key) {
    const tx = db.transaction(store, 'readonly');
    const v = await req(tx.objectStore(store).get(key));
    await txDone(tx);
    return v;
  }
  async function idbKeys(store) {
    const tx = db.transaction(store, 'readonly');
    const v = await req(tx.objectStore(store).getAllKeys());
    await txDone(tx);
    return v || [];
  }
  async function idbDelete(store, key) {
    const tx = db.transaction(store, 'readwrite');
    await req(tx.objectStore(store).delete(key));
    await txDone(tx);
  }
  async function clearStores() {
    if (!db) return;
    for (const s of [STORE_META, STORE_AUDIO]) {
      const tx = db.transaction(s, 'readwrite');
      await req(tx.objectStore(s).clear());
      await txDone(tx);
    }
    for (const k of Object.keys(savedSerials)) delete savedSerials[k];
    lastSavedAt = 0;
  }

  /* ---------------- 音频编解码（16 位 WAV，与导出同规格） ---------------- */
  // 分块填充并让出主线程：单条 4 分钟立体声约 40MB，一次性编码会卡住界面
  async function encodeTrack(buffer) {
    const sr = buffer.sampleRate;
    const ch = buffer.numberOfChannels > 1 ? 2 : 1;
    const left = buffer.getChannelData(0);
    const right = ch > 1 ? buffer.getChannelData(1) : left;
    const frames = left.length;
    const dataBytes = frames * ch * 2;
    const head = new ArrayBuffer(44);
    const view = new DataView(head);
    const str = function (off, s) { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };
    str(0, 'RIFF'); view.setUint32(4, 36 + dataBytes, true); str(8, 'WAVE');
    str(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
    view.setUint16(22, ch, true); view.setUint32(24, sr, true);
    view.setUint32(28, sr * ch * 2, true); view.setUint16(32, ch * 2, true); view.setUint16(34, 16, true);
    str(36, 'data'); view.setUint32(40, dataBytes, true);

    const data = new Int16Array(frames * ch);
    for (let i = 0; i < frames; i += CHUNK) {
      const end = Math.min(frames, i + CHUNK);
      for (let j = i; j < end; j++) {
        const l = Math.max(-1, Math.min(1, left[j]));
        const r = Math.max(-1, Math.min(1, right[j]));
        data[j * ch] = l < 0 ? l * 0x8000 : l * 0x7FFF;
        if (ch > 1) data[j * ch + 1] = r < 0 ? r * 0x8000 : r * 0x7FFF;
      }
      await new Promise(function (res) { setTimeout(res, 0); });
    }
    return new Blob([head, data.buffer], { type: 'audio/wav' });
  }

  /* ---------------- 状态采集 ---------------- */
  function collectMeta() {
    const st = (global.Studio && global.Studio.getSession) ? global.Studio.getSession() : null;
    if (!st) return { meta: null, sources: [] };
    const meta = {
      ver: SNAP_VER,
      savedAt: Date.now(),
      pageKey: st.pageKey,
      studio: {
        nextId: st.nextId, pxPerSec: st.pxPerSec, cursorT: st.cursorT, hideFilter: st.hideFilter,
        tracks: st.tracks.map(function (t) {
          return { id: t.id, name: t.name, selected: t.selected, pps: t.pps, scrollPx: t.scrollPx, hidden: t.hidden };
        })
      },
      mask: (global.MaskStudio && global.MaskStudio.getState) ? global.MaskStudio.getState() : null,
      splice: (global.SpliceStudio && global.SpliceStudio.getState) ? global.SpliceStudio.getState() : null,
      overlay: (global.OverlayStudio && global.OverlayStudio.getState) ? global.OverlayStudio.getState() : null
    };
    return { meta: meta, sources: st.tracks };
  }

  // 状态签名：不含音频本体；剔除时刻在变的光标位置（播放中会一直变）
  function signatureOf(meta) {
    if (!meta) return '';
    const c = JSON.parse(JSON.stringify(meta));
    c.savedAt = 0;
    delete c.audioIds;
    if (c.studio) c.studio.cursorT = 0;
    return JSON.stringify(c);
  }

  /* ---------------- 落盘 ---------------- */
  async function save(force) {
    if (!available || !db || restoring || saving) return;
    // 开场宽限期只约束「自动」保存：force = 明确要求立刻全量写（手动/测试）
    if (!force && Date.now() - startedAt < START_GRACE_MS) return;
    const snap = collectMeta();
    if (!snap.meta) return;
    const meta = snap.meta;
    saving = true;
    try {
      const alive = {};
      // 只重编码「缓冲区对象被换过」的轨道
      for (let i = 0; i < snap.sources.length; i++) {
        const t = snap.sources[i];
        alive[String(t.id)] = 1;
        const ser = serialOf(t.buffer);
        if (!force && savedSerials[t.id] === ser) continue;
        if (!t.buffer) continue;
        const blob = await encodeTrack(t.buffer);
        await idbPut(STORE_AUDIO, String(t.id), blob);
        savedSerials[t.id] = ser;
      }
      // 清掉已删除轨道的音频
      const keys = await idbKeys(STORE_AUDIO);
      for (const k of keys) { if (!alive[k]) await idbDelete(STORE_AUDIO, k); }
      meta.audioIds = snap.sources.map(function (t) { return t.id; });
      await idbPut(STORE_META, META_KEY, meta);
      lastSavedAt = meta.savedAt;
      lastSig = signatureOf(meta);
      renderStatus();
    } catch (e) {
      console.error('[Remix Studio] 自动保存失败：', e);
    } finally {
      saving = false;
    }
  }

  function saveNow() {
    if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
    return save(false);
  }
  function scheduleSave() {
    if (!available || restoring) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(function () {
      debounceTimer = null;
      save(false);
    }, DEBOUNCE_MS);
  }

  /* ---------------- 恢复 ---------------- */
  // 旧版本快照迁移：低切旧映射的 0~0.5 全部表示「不切」，
  // 折算到新映射（最底=不切）就是 max(0, (v-0.5)*2)：0.5→0（不切）、1→1（最顶），语义保持
  function migrate(meta) {
    if (!meta || meta.ver === SNAP_VER) return meta;
    if (meta.ver === 1) {
      const t = meta.mask && meta.mask.tweaks;
      if (t && typeof t.rumble === 'number') t.rumble = Math.max(0, (t.rumble - 0.5) * 2);
      meta.ver = SNAP_VER;
    }
    return meta;
  }

  async function applySnapshot(meta, blobs, onProgress) {
    if (!meta || meta.ver < SNAP_VER_MIN || meta.ver > SNAP_VER) throw new Error('快照版本不符');
    migrate(meta);
    if (!meta.studio) throw new Error('快照内容不完整');
    const n = await global.Studio.restoreSession(meta.studio, blobs, onProgress);
    if (!n) throw new Error('快照里没有音频');
    let pageOk = false;
    if (meta.pageKey === 'mask' && meta.mask && global.MaskStudio) {
      pageOk = global.Studio.openPageByKey('mask', [meta.mask.trackId]) && !!global.MaskStudio.applyState;
      if (pageOk) global.MaskStudio.applyState(meta.mask);
    } else if (meta.pageKey === 'splice' && meta.splice && global.SpliceStudio) {
      const ids = meta.splice.sourceIds || [];
      pageOk = global.Studio.openPageByKey('splice', ids) && !!global.SpliceStudio.applyState;
      if (pageOk) global.SpliceStudio.applyState(meta.splice);
    } else if (meta.pageKey === 'overlay' && meta.overlay && global.OverlayStudio) {
      const ids = meta.overlay.trackIds || [];
      pageOk = global.Studio.openPageByKey('overlay', ids) && !!global.OverlayStudio.applyState;
      if (pageOk) global.OverlayStudio.applyState(meta.overlay);
    }
    return { tracks: n, pageOk: pageOk, pageKey: meta.pageKey };
  }

  async function readSnapshot() {
    const meta = await idbGet(STORE_META, META_KEY);
    if (!meta) return null;
    const blobs = [];
    const ids = meta.audioIds || [];
    for (let i = 0; i < ids.length; i++) blobs.push(await idbGet(STORE_AUDIO, String(ids[i])));
    return { meta: meta, blobs: blobs };
  }

  async function restoreFromSnapshot() {
    restoring = true;
    setBannerText('正在恢复上次的进度…');
    try {
      const snap = await readSnapshot();
      if (!snap) throw new Error('没有找到已保存的进度');
      const res = await applySnapshot(snap.meta, snap.blobs, function (p, txt) {
        setBannerText('正在恢复上次的进度…' + (txt ? ' ' + txt : ''));
      });
      markAllSaved();
      hideBanner();
      toast(res.pageOk ? '已恢复上次的进度' : '已恢复音频与主界面进度');
    } catch (e) {
      console.error('[Remix Studio] 恢复失败：', e);
      try { await clearStores(); } catch (e2) {}
      hideBanner();
      toast('上次的进度无法恢复，已从头开始');
    } finally {
      restoring = false;
      startedAt = Date.now() - START_GRACE_MS; // 恢复完立即允许后续保存
      const s = collectMeta();
      lastSig = signatureOf(s.meta);
      renderStatus();
    }
  }

  // 恢复完成：把当前所有缓冲区标记为「已落盘」，避免下一次保存重新编码一遍
  function markAllSaved() {
    const s = collectMeta();
    s.sources.forEach(function (t) { if (t.buffer) savedSerials[t.id] = serialOf(t.buffer); });
  }

  async function discardSnapshot() {
    try { await clearStores(); } catch (e) { console.error(e); }
    hideBanner();
    const s = collectMeta();
    lastSig = signatureOf(s.meta);
    renderStatus();
  }

  /* ---------------- 工程文件（.rmxproj） ---------------- */
  // 布局：magic(8) + u32 头部长度 + JSON 头（UTF-8）+ 各轨道 WAV 依次拼接
  async function encodeProject(meta, tracks, onProgress) {
    const audios = [];
    for (let i = 0; i < tracks.length; i++) {
      if (onProgress) onProgress(i / Math.max(1, tracks.length), tracks[i].name);
      if (!tracks[i].buffer) { audios.push(null); continue; }
      audios.push(await encodeTrack(tracks[i].buffer));
    }
    const head = JSON.parse(JSON.stringify(meta));
    head.ver = SNAP_VER;
    head.audioIds = tracks.map(function (t) { return t.id; });
    head.audios = tracks.map(function (t, i) { return { id: t.id, bytes: audios[i] ? audios[i].size : 0 }; });
    const jsonBytes = new TextEncoder().encode(JSON.stringify(head));
    const lenBuf = new ArrayBuffer(4);
    new DataView(lenBuf).setUint32(0, jsonBytes.length, true);
    const parts = [new TextEncoder().encode(MAGIC), lenBuf, jsonBytes];
    audios.forEach(function (b) { if (b) parts.push(b); });
    return { blob: new Blob(parts, { type: 'application/octet-stream' }), meta: head };
  }

  async function decodeProject(file) {
    const headBuf = await file.slice(0, 12).arrayBuffer();
    const magic = new TextDecoder().decode(new Uint8Array(headBuf, 0, 8));
    if (magic !== MAGIC) throw new Error('不是 Remix Studio 工程文件');
    const hLen = new DataView(headBuf).getUint32(8, true);
    const meta = JSON.parse(new TextDecoder().decode(await file.slice(12, 12 + hLen).arrayBuffer()));
    if (!meta || meta.ver < SNAP_VER_MIN || meta.ver > SNAP_VER) throw new Error('工程文件版本不符');
    migrate(meta);
    const blobs = [];
    let off = 12 + hLen;
    (meta.audios || []).forEach(function (a) {
      blobs.push(a.bytes > 0 ? file.slice(off, off + a.bytes) : null);
      off += a.bytes;
    });
    return { meta: meta, blobs: blobs };
  }

  async function saveProjectFile() {
    const snap = collectMeta();
    if (!snap.meta || !snap.sources.length) { toast('还没有可保存的内容'); return; }
    setBusy(true);
    try {
      const name = 'Remix工程-' + new Date().toISOString().slice(0, 10) + '.rmxproj';
      const built = await encodeProject(snap.meta, snap.sources, function (p, nm) {
        renderStatus(p, '正在打包 ' + nm);
      });
      if (global.Exporter && global.Exporter.download) global.Exporter.download(built.blob, name);
      toast('工程已保存为 ' + name);
    } catch (e) {
      console.error(e);
      toast('保存工程失败：' + (e && e.message ? e.message : e));
    } finally {
      setBusy(false);
      renderStatus();
    }
  }

  async function openProjectFile(file) {
    if (!file) return;
    restoring = true;
    setBusy(true);
    try {
      const dec = await decodeProject(file);       // 损坏 / 版本不符会在这里抛出
      const res = await applySnapshot(dec.meta, dec.blobs, function (p, txt) {
        renderStatus(p, '正在打开工程 ' + (txt || ''));
      });
      markAllSaved();
      renderStatus();
      toast('已打开工程' + (res.pageOk ? '' : '（原页面所需音频缺失，已回到主界面）'));
    } catch (e) {
      console.error(e);
      toast('打开工程失败：' + (e && e.message ? e.message : e));
    } finally {
      restoring = false;
      setBusy(false);
      startedAt = Date.now() - START_GRACE_MS;
      const s = collectMeta();
      lastSig = signatureOf(s.meta);
      renderStatus();
    }
  }

  function setBusy(on) {
    ['btn-project-save', 'btn-project-open'].forEach(function (id) {
      const b = document.getElementById(id);
      if (b) b.disabled = !!on;
    });
  }

  /* ---------------- 界面 ---------------- */
  function setBannerText(t) { if (elBannerText) elBannerText.textContent = t; }
  function showBanner(t) { if (!elBanner) return; if (t) setBannerText(t); elBanner.hidden = false; }
  function hideBanner() { if (elBanner) elBanner.hidden = true; }
  function setActionsVisible(on) {
    ['btn-resume-yes', 'btn-resume-no'].forEach(function (id) {
      const b = document.getElementById(id);
      if (b) b.hidden = !on;
    });
  }

  function renderStatus(progress, text) {
    if (!elStatus) return;
    if (text) { elStatus.textContent = text; return; }
    if (!available) {
      elStatus.textContent = '自动保存不可用（本地 file:// 限制）· 请用「保存工程」备份';
      elStatus.classList.add('is-off');
      return;
    }
    elStatus.classList.remove('is-off');
    elStatus.textContent = lastSavedAt
      ? '自动保存：已开启 · 最近 ' + clockText(lastSavedAt)
      : '自动保存：已开启';
  }

  function onPageChange() {
    // 切页是个自然节点：立即落盘（并让签名跟上，避免紧接着又存一次）
    if (!available || restoring) return;
    saveNow();
  }

  function onVisibility() {
    if (document.hidden) saveNow();
  }

  /* ---------------- 启动 ---------------- */
  async function init() {
    elBanner = document.getElementById('resume-banner');
    elBannerText = document.getElementById('resume-banner-text');
    elStatus = document.getElementById('persist-status');
    elFileInput = document.getElementById('project-file-input');

    const btnYes = document.getElementById('btn-resume-yes');
    const btnNo = document.getElementById('btn-resume-no');
    const btnSave = document.getElementById('btn-project-save');
    const btnOpen = document.getElementById('btn-project-open');
    if (btnYes) btnYes.addEventListener('click', function () { restoreFromSnapshot(); });
    if (btnNo) btnNo.addEventListener('click', function () { discardSnapshot(); });
    if (btnSave) btnSave.addEventListener('click', function () { saveProjectFile(); });
    if (btnOpen && elFileInput) btnOpen.addEventListener('click', function () { elFileInput.click(); });
    if (elFileInput) elFileInput.addEventListener('change', function () {
      const f = elFileInput.files && elFileInput.files[0];
      elFileInput.value = '';
      openProjectFile(f);
    });

    try {
      db = await openDB();
      // 真写入一条哨兵再读回：只 open 成功不足以证明「可写」
      const tx = db.transaction(STORE_META, 'readwrite');
      const st = tx.objectStore(STORE_META);
      await req(st.put({ t: 1 }, '__probe__'));
      const back = await req(st.get('__probe__'));
      await req(st.delete('__probe__'));
      await txDone(tx);
      if (!back || back.t !== 1) throw new Error('写入校验失败');
      available = true;
    } catch (e) {
      console.warn('[Remix Studio] 自动保存不可用：', e && e.message ? e.message : e);
      available = false;
      db = null;
    }

    renderStatus();

    // 轮询：状态签名（不含音频）变化即安排落盘；音频由缓冲区序号另行判定
    pollTimer = setInterval(function () {
      if (!available || restoring) return;
      const s = collectMeta();
      if (!s.meta) return;
      if (signatureOf(s.meta) !== lastSig) scheduleSave();
    }, POLL_MS);

    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', function () { saveNow(); });

    if (!available) return;

    // 有已保存的进度才询问（空会话不打扰）
    try {
      const snap = await readSnapshot();
      if (snap && snap.meta && (snap.meta.audioIds || []).length) {
        const n = snap.meta.audioIds.length;
        const when = snap.meta.savedAt ? relativeTime(snap.meta.savedAt) : '';
        setActionsVisible(true);
        showBanner('发现上次未完成的进度：' + n + ' 个音频' + (when ? ' · ' + when : '') + '　是否恢复？');
      }
    } catch (e) {
      console.warn('[Remix Studio] 读取上次进度失败：', e);
    }
  }

  global.Persist = {
    init: init,
    isAvailable: function () { return available; },
    onPageChange: onPageChange,
    saveNow: saveNow,
    saveProjectFile: saveProjectFile,
    openProjectFile: openProjectFile,
    relativeTime: relativeTime,
    // 供 Node 仿真测试直接驱动内部逻辑（浏览器里不使用）
    _test: {
      encodeProject: encodeProject,
      decodeProject: decodeProject,
      encodeTrack: encodeTrack,
      collectMeta: collectMeta,
      signatureOf: signatureOf,
      applySnapshot: applySnapshot,
      probe: function () {
        return openDB().then(function (d) {
          db = d;
          const tx = d.transaction(STORE_META, 'readwrite');
          const st = tx.objectStore(STORE_META);
          return req(st.put({ t: 1 }, '__probe__'))
            .then(function () { return req(st.get('__probe__')); })
            .then(function (back) {
              return req(st.delete('__probe__')).then(function () { return txDone(tx); }).then(function () {
                if (!back || back.t !== 1) throw new Error('写入校验失败');
                available = true;
                return true;
              });
            });
        });
      },
      setAvailable: function (v) { available = !!v; },
      setRestoring: function (v) { restoring = !!v; },
      pastGrace: function () { startedAt = Date.now() - START_GRACE_MS - 1; }, // 跳过开场宽限期（测试用）
      clearStores: clearStores,
      readSnapshot: readSnapshot,
      markAllSaved: markAllSaved,
      save: save,
      discardSnapshot: discardSnapshot,
      savedSerials: savedSerials,
      status: function () { return { available: available, lastSavedAt: lastSavedAt, lastSig: lastSig }; }
    }
  };

  init();
})(window);
