/* Remix Studio — id/class 完整性自动比对 */
'use strict';
const fs = require('fs');
const path = require('path');
// 相对脚本位置解析项目根目录，本地与 CI 通用
const DIR = path.resolve(__dirname, '../..') + path.sep;
const html = fs.readFileSync(DIR + 'index.html', 'utf8');
const css = fs.readFileSync(DIR + 'style.css', 'utf8');
const jsFiles = ['value-editor.js', 'rain-data.js', 'audio-engine.js', 'exporter.js', 'studio.js', 'main.js', 'splice.js', 'overlay.js', 'persist.js'];
const js = jsFiles.map((f) => fs.readFileSync(DIR + f, 'utf8')).join('\n');

/* id：JS 引用 ⊆ HTML/JS 模板存在 */
const ids = new Set();
for (const m of html.matchAll(/id="([^"]+)"/g)) ids.add(m[1]);
for (const m of js.matchAll(/id="([^"]+)"/g)) ids.add(m[1]);
const refs = new Set();
for (const m of js.matchAll(/getElementById\(\s*'([^']+)'\s*\)/g)) refs.add(m[1]);
for (const m of js.matchAll(/querySelector(?:All)?\(\s*'#([A-Za-z][\w-]*)/g)) refs.add(m[1]);
const missIds = [...refs].filter((r) => !ids.has(r));
console.log(missIds.length
  ? '✗ JS 引用但缺失的 id: ' + missIds.join(', ')
  : '✓ JS 引用的 ' + refs.size + ' 处 id 全部存在');

/* class：JS 查询/操作的 class 必须有 CSS 或存在于 HTML/JS 模板/className 赋值 */
const jsClasses = new Set();
for (const m of js.matchAll(/classList\.(?:add|remove|toggle|contains)\(\s*'([^']+)'/g)) jsClasses.add(m[1]);
for (const m of js.matchAll(/querySelector(?:All)?\(\s*'\.([A-Za-z][\w-]*)/g)) jsClasses.add(m[1]);
for (const m of js.matchAll(/className\s*=\s*'([^']+)'/g)) m[1].split(/\s+/).forEach((c) => c && jsClasses.add(c));
const cssClasses = new Set();
for (const m of css.matchAll(/\.([A-Za-z][\w-]*)/g)) cssClasses.add(m[1]);
const domClasses = new Set();
for (const m of html.matchAll(/class="([^"]+)"/g)) m[1].split(/\s+/).forEach((c) => c && domClasses.add(c));
for (const m of js.matchAll(/class="([^"]+)"/g)) m[1].split(/\s+/).forEach((c) => c && domClasses.add(c));
for (const m of js.matchAll(/className\s*=\s*'([^']+)'/g)) m[1].split(/\s+/).forEach((c) => c && domClasses.add(c));
const missCls = [...jsClasses].filter((c) => !cssClasses.has(c) && !domClasses.has(c));
console.log(missCls.length
  ? '✗ JS 使用但无样式也未创建的 class: ' + missCls.join(', ')
  : '✓ JS 查询/操作的 ' + jsClasses.size + ' 个 class 全部有样式或被创建');

/* 探针 */
for (const p of ['surround-section', 'surround-speed', 'surround-range', 'surround-state', 'distance-section', 'distance-slider', 'distance-val', 'distance-state', 'import-bar', 'studio-empty', 'studio-empty']) {
  if (!ids.has(p)) console.log('✗ 缺 id ' + p);
}
console.log('探针 id 检查完成');

/* 布局探针：叠加偏移行的网格列数必须与行内控件数一致，且滑块列 = 1fr（撑满整行） */
const ovRule = css.match(/#page-overlay \.splice-row\s*\{([^}]*)\}/);
if (!ovRule) {
  console.log('✗ 缺少 #page-overlay .splice-row 规则');
} else {
  const colsM = ovRule[1].match(/grid-template-columns:\s*([^;]+);/);
  const cols = colsM ? colsM[1].trim() : '';
  const nCols = cols ? cols.split(/\s+/).length : 0;
  const secondIsFr = /^auto\s+1fr(\s|$)/.test(cols);
  const rowM = js.match(/className = 'splice-row';[\s\S]*?row\.innerHTML\s*=\s*((?:'[^']*'\s*\+?\s*)+);/);
  const childCount = rowM ? (rowM[1].match(/<(?:span|input|button|div)\b/g) || []).length : -1;
  console.log(nCols === 3 && secondIsFr && childCount === 3
    ? '✓ 叠加偏移行：3 列网格 ↔ 3 个控件，滑块列 1fr 撑满'
    : `✗ 叠加偏移行失配：列数=${nCols}（${cols || '无'}），滑块列 1fr=${secondIsFr}，行内控件=${childCount}`);
}
