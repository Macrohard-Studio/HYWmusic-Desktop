# Source · HYWmusic 桌面播放器源码快照

> **版本：v2.0.0-rc1** ｜ 更新日期：2026-12-04（第十五轮）
>
> 与 `../v2.0.0-rc1/HYWmusic-Portable-2.0.0-rc1.exe` **一一对应**（同一份源码构建）。

---

## 这是什么

`D:\AI File\hyw\hyw-desktop` 的**纯源码快照**，不含构建产物与依赖目录：

- ❌ 不含 `node_modules/`（约 369 MB，`npm install` 可还原）
- ❌ 不含 `release/` / `dist/` / `shots/`（构建产物与测试截图）
- ✅ 包含全部可编辑源码、图标资源、依赖锁定文件、许可证与文档

总大小约 **643 KB**，26 个文件。

## 维护约定

- **每次发版后同步本目录**，保持与 `hyw-desktop` 一致（源码唯一来源仍是 `hyw-desktop`）。
- 同步内容：`main.js`、`preload.js`、`package.json`、`package-lock.json`、
  `verify-credit.js`、`LICENSE`、`README.md`、`.npmrc`、`build/`、`engine/`、`src/`。
- 不要复制 `node_modules/`、`release/`、`dist/`、`shots/`、`_backup/`。

## 目录结构

```
Source/
├── main.js              主进程：窗口 / 托盘 / HTTP 代理 / 双引擎搜索 / 下载 / IPC
├── preload.js           contextBridge 桥接层（window.hyw）
├── package.json         依赖与打包配置（version 2.0.0-rc1）
├── package-lock.json    依赖锁定
├── .npmrc               国内镜像配置
├── LICENSE              Apache License 2.0
├── README.md            项目文档
├── verify-credit.js     交付前署名 / 版权自检脚本
├── build/
│   └── icon.ico         应用图标
├── engine/
│   └── local.js         BR 自研引擎
└── src/
    ├── index.html
    ├── css/
    │   ├── theme.css    设计令牌 / 启动动画 / 提示条
    │   └── player.css   布局与组件
    ├── js/
    │   ├── icons.js     内联 SVG 图标集
    │   ├── themes.js    JSON 主题 + HSL 令牌派生（12 套）
    │   ├── api.js       接口封装 / 音源 / 音质 / 降级链
    │   ├── lyrics.js    LRC 解析与翻译合并
    │   ├── player.js    播放内核（队列 / 取链 / 播放模式 / 失效恢复）
    │   ├── boot-theme.js 启动动画配色（必须先于 app.js）
    │   └── app.js       界面与交互
    └── assets/          favicon + logo-32/64/128 + logo.svg
```

## 技术栈

| 项 | 说明 |
|---|---|
| 运行时 | Electron 33 |
| 渲染层 | 原生 HTML / CSS / JavaScript，**无框架、无构建步骤** |
| 音频 | HTML5 `<audio>` |
| 网络 | API 请求经主进程 `net.request` 代理；封面与音频由渲染层直连 CDN（CSP 仅放行 img/media） |
| 打包 | `electron-builder --win portable`（只出单文件便携版） |

## 从这份源码重新构建

环境要求：Node.js 20.19+ 或 22.12+（推荐 22 LTS）、Windows（打包目标 win32-x64）。

```bash
cd Source
npm install
npm run dist
```

产物输出到工程目录下的 `dist/`（`build.directories.output` = `dist`），
无论从 `hyw-desktop` 还是从本快照目录构建都一样，不会出现嵌套的 `version/version/`。

发布时把 `dist/HYWmusic-Portable-<version>.exe` 复制到 `version/<version>/` 即可。

## 自检

```bash
node verify-credit.js <app.asar>
```

检查署名 `Create BY BennerRock`、LICENSE 版权、package.json author、旧署名残留。

## 本版要点（v2.0.0-rc1）

- 第四至第八轮静态审查共 47+ 项：安全白名单、外链统一校验、播放竞态、
  缓存分线路、主题/开关接线、窄屏布局、构建路径固定 dist
- 点击委托整体 try/catch，IPC 异常不再静默卡死
- 进度恢复带 loadSeq 校验，切歌/改音质不会把上一首进度写进新歌
- 歌词请求异常兜底；可播性缓存加 TTL 清理与 500 条上限
- 成功色不再取主色（红主题下与错误同色）；线路菜单恢复预设入口
- verify-credit 全包扫描（js/html/css/md/json/LICENSE）
- 第十五轮：修正汽水音源 id（qz→qs）、testServer 只测预设/当前线路且卡密只发预设主机、
  「全部」补源含汽水、随机前进栈不再被 peek 消耗、随机历史随队列编辑维护、
  手动上一首/下一首一定出声、本地音乐重启后可重新导入补活、歌曲菜单播放带队列、
  歌词空格不触发全局播放、内置主题 muted-2 对比度 ≥4.5:1；
  顶栏三个按钮统一样式并各自展开同款下拉菜单；本地（Beta）音源入口暂时隐藏
