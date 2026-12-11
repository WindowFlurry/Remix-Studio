# Remix Studio

[![CI](https://github.com/WindowFlurry/Remix-Studio/actions/workflows/ci.yml/badge.svg)](https://github.com/WindowFlurry/Remix-Studio/actions/workflows/ci.yml)

纯浏览器的多轨音频二创工作台：导入音频，套场景、做拼接、玩叠加，最后导出成品。

无需安装、无需登录、没有后端。所有音频处理都在本地通过 Web Audio API 完成，文件不会上传到任何服务器。

## 功能

### 多轨工作区

- 一次导入多个 MP3 / WAV，波形实时绘制
- 拖拽移动、上下调整轨道顺序、隐藏轨道、全选、删除
- 撤销 / 重做（覆盖主界面与子界面操作）
- `Ctrl + 滚轮` 缩放时间轴
- 1x / 2x / 3x 变速播放，±5 秒 / ±30 秒跳转，点击波形定位
- 框选任意区间试听

### 场景蒙版

内置 6 种一键场景：

| 场景 | 特点 |
| --- | --- |
| 🫧 朦胧雾气 | 低通柔化 + 轻混响 |
| 📻 深夜电台 | 窄频带 + 底噪 + 短混响 |
| 🌧️ 雨夜车窗 | 雨声底噪 + 朦胧低通 |
| 🏛️ 大厅回声 | 长混响 + 延迟回声 |
| 🚿 浴室回声 | 中频突出 + 高密度混响 |
| 🌌 太空飘浮 | 超长混响 + 合唱加宽 |

### 微调控制

- **基础调节**：朦胧度、混响大小、温暖度、回声、飘忽感、声场宽度
- **EQ 均衡器**：低频增强、中频饱满、高频清晰、低切深度
- **整体音量**
- **主输出安全限幅**：叠加低频、混响、声场宽度时自动压住接近满刻度的峰值，避免鼓点削波产生“电流声”；正常电平完全直通
- 套用或清除场景时，手动微调会重置为 0

### 声音远近与 3D 环绕

- **距离**：空气吸收 + 早期反射 + 反射延迟，并做等响度补偿——听感是“变远”，不是“变小声”
- **3D 环绕**：HRTF 头部建模声像，可调环绕速度与范围，建议佩戴耳机
- 试听与导出效果一致

### 剪辑拼接

- 把两段音频首尾相接，支持 0–10 秒重叠
- 交叉淡入淡出，可拖动设定试听区域
- 一键自动对齐 BPM

### 叠加

- 两步向导：先框定叠加范围，再逐段微调
- 多段音频在同一区间混合，可单独调整每段音量与速度
- 随时试听叠加结果

### 导出与保存

- 勾选要导出的音频，混音为一个文件
- 导出 MP3；MP3 编码库不可用时自动回退为 16 位 WAV
- 使用 `OfflineAudioContext` 离线重渲染，带导出进度
- **自动保存**：状态变化后防抖写入 IndexedDB，重新打开页面可恢复上次进度
- **工程文件**：保存 / 打开 `.rmxproj`，可备份、可换机器
- `file://` 下 IndexedDB 受限时自动降级，工程文件功能仍可用

## 快速开始

```bash
git clone https://github.com/WindowFlurry/Remix-Studio.git
cd Remix-Studio
```

直接双击 `index.html` 即可运行：

```bash
# Windows
cmd.exe /c start "" "index.html"
```

也可以起一个本地静态服务器：

```bash
python -m http.server 8000
```

然后访问 <http://localhost:8000>。

### 环境说明

- 推荐最新版 Chrome / Edge
- MP3 导出需要联网（从 jsDelivr CDN 加载 `lamejs`）；离线时自动导出 WAV
- 部分浏览器在 `file://` 下会禁用 IndexedDB，此时自动保存不可用，但「保存工程 / 打开工程」不受影响

## 快捷键

| 快捷键 | 功能 |
| --- | --- |
| `Space` | 播放 / 暂停 |
| `←` / `→` | 后退 / 前进 5 秒（长按连续） |
| `Ctrl + A` | 全选音频 |
| `Delete` / `Backspace` | 删除选中音频 |
| `Esc` | 取消选择 / 退出选择模式 |
| `Ctrl + 滚轮` | 缩放时间轴 |

## 项目结构

```text
index.html       页面与 UI 骨架
style.css        暗色主题样式
main.js          UI 接线、播放控制、导出进度
audio-engine.js  Web Audio 音频图、场景预设、BPM 检测
studio.js        多轨工作区、选区、撤销重做
overlay.js       叠加子界面
splice.js        剪辑拼接子界面
persist.js       自动保存 / 恢复 / .rmxproj 工程文件
exporter.js      MP3 / WAV 编码与下载
value-editor.js  数值输入控件
rain-data.js     雨声音频数据
.claude/tests/   Node 仿真验收测试
```

## 开发

项目没有构建步骤、包管理器或框架，修改后刷新浏览器即可。

语法检查：

```bash
node --check audio-engine.js
node --check main.js
node --check studio.js
node --check splice.js
node --check overlay.js
node --check persist.js
node --check exporter.js
```

运行 Node 仿真测试（用桩模拟 DOM / WebAudio / IndexedDB，不依赖浏览器）：

```bash
node .claude/tests/test-sliders.js
node .claude/tests/test-studio-keys.js
node .claude/tests/test-persist.js
node .claude/tests/check-ids.js
```

每次 push / Pull Request 都会由 GitHub Actions 自动执行上述语法检查和全部验收测试，配置见 `.github/workflows/ci.yml`。

## 技术栈

- 纯静态 HTML / CSS / JavaScript，无框架、无打包、无后端
- Web Audio API 构建固定拓扑的音频处理图；导出时用 `OfflineAudioContext` 离线重渲染
- IndexedDB 保存工程元数据与 16 位 WAV 音频；`.rmxproj` 为自定义二进制工程格式
- 隐私优先：音频始终留在本地

## 许可

本项目未附带开源许可证，如需使用请先联系仓库作者。
