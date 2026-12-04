'use strict';

/**
 * HYWmusic Desktop · 主进程
 * ------------------------------------------------------------
 * 职责：
 *   1. 创建窗口（无边框 + 原生窗口按钮叠加，贴合网页视觉）
 *   2. 代理对 https://103.79.184.97 的接口请求（复用 Electron session 的 Cookie）
 *   3. 登录 / 登出 / 会话查询（NextAuth credentials 流程）
 *   4. 本地配置存储（记住用户名等，不存密码）
 */

const {
  app,
  BrowserWindow,
  ipcMain,
  net,
  session,
  shell,
  nativeTheme,
  nativeImage,
  dialog,
  Tray,
  Menu,
} = require('electron');
const localEngine = require('./engine/local');
const path = require('path');
const fs = require('fs');
const os = require('os');
const nodeNet = require('net');
const { spawn } = require('child_process');

/* ------------------------------------------------------------------ */
/* 运行数据目录：全部放到 Windows 系统临时目录                          */
/*   运行数据：C:\Users\<用户名>\AppData\Local\Temp\HYWmusic-Data\      */
/* ------------------------------------------------------------------ */
/*
   单文件便携版的定位是「双击即用、不留痕」。把 userData / sessionData /
   logs / crashDumps 都指到系统 Temp 下的专用子目录，这样：
     - 配置、启动日志、会话 Cookie、缓存都集中在一处；
     - 不在 %APPDATA% 留下长期目录；
     - 刻意避开 electron-builder portable 的自解压目录
       （package.json 里 unpackDirName = "HYWmusic"，退出时会清理），
       数据目录用 "HYWmusic-Data"，两者不同名，配置才不会被连带删除。
   注意：系统清理 Temp 时这些设置可能被清除（含已激活的卡密 / 登录态），
   这是「临时数据」语义的预期行为。
*/
/* ------------------------------------------------------------------ */
/* 资源占用优化：关闭本应用用不到的 Chromium 后台服务                    */
/* ------------------------------------------------------------------ */
/*
   只裁剪「后台常驻但界面用不到」的模块，**不触碰任何渲染/动画路径**：
   GPU 合成、CSS 动画、模糊、过渡、圆角全部保持原样。
     - MediaRouter        投屏（Cast）服务，常驻内存
     - OptimizationHints  页面加载优化提示服务
     - Translate          内置翻译
     - AutofillServerCommunication  表单自动填充的远程同步
     - InterestFeedContentSuggestions  内容推荐
     - CalculateNativeWinOcclusion 不关（关了反而会增加后台 CPU）
*/
app.commandLine.appendSwitch('disable-features', [
  'MediaRouter',
  'OptimizationHints',
  'Translate',
  'AutofillServerCommunication',
  'InterestFeedContentSuggestions',
].join(','));
// 组件更新器在后台定期检查下载，桌面端用不到
app.commandLine.appendSwitch('disable-component-update');
// 磁盘缓存上限 100MB，避免长期使用后缓存无限膨胀（不影响渲染与动画）
app.commandLine.appendSwitch('disk-cache-size', String(100 * 1024 * 1024));

const TEMP_ROOT = path.join(os.tmpdir(), 'HYWmusic-Data');
try {
  fs.mkdirSync(TEMP_ROOT, { recursive: true });
  app.setPath('userData', TEMP_ROOT);
  app.setPath('sessionData', TEMP_ROOT);
  app.setPath('logs', path.join(TEMP_ROOT, 'logs'));
  app.setPath('crashDumps', path.join(TEMP_ROOT, 'crashDumps'));
} catch (err) {
  console.error('[hyw] 设置临时数据目录失败，回退默认 userData:', err.message);
}

/*
 * 缓存清理：只删「可再生」的浏览器缓存，不动配置 / 登录态 / 主题偏好。
 * 启动时清一次（上次退出时被占用的文件这时已释放），退出时再尽力清一次。
 */
const CACHE_DIRS = ['Cache', 'Code Cache', 'GPUCache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'ShaderCache', 'GrShaderCache', 'Service Worker/CacheStorage'];

function cleanCaches(reason) {
  let removed = 0;
  for (const dir of CACHE_DIRS) {
    try {
      fs.rmSync(path.join(TEMP_ROOT, dir), { recursive: true, force: true });
      removed += 1;
    } catch (_) {}
  }
  if (removed) {
    try { console.log(`[hyw] 已清理缓存目录 ${removed} 项（${reason}）`); } catch (_) {}
  }
}

cleanCaches('启动');

const DEFAULT_BASE_URL = 'https://103.79.184.97';

/**
 * 应用版本：以 package.json 为准。
 * 直接跑 `electron main.js` 时 app.getVersion() 会回落成 Electron 版本号
 * （实测返回 33.4.11），必须显式读取，否则开发态「关于」页版本是错的。
 */
const APP_VERSION = (() => {
  try { return require('./package.json').version; } catch (_) { return app.getVersion(); }
})();

/** 服务端预设（可自行增删） */
const SERVER_PRESETS = [
  // 备用线路设为默认：官方线路的 /api/music/proxy 目前严重变慢（60s 仅 113KB），
  // 会导致「取链成功但播不出来」。等官方代理恢复后可把 def 改回去。
  { name: 'HYWmusic 备用', url: 'https://23.254.145.153', def: true, alias: '何意味音乐 · 备用线路' },
  { name: 'HYWmusic', url: 'https://103.79.184.97', alias: '何意味音乐 · 官方线路' },
];

/*
 * 自动选线：并发测各预设的 /music 响应时间，取最快的。
 * 结果只影响「自动」模式；用户手动填了自定义地址时不参与。
 */
let autoBase = '';
let autoLabel = '';
let autoMs = 0;

async function measureServer(url) {
  const t = Date.now();
  try {
    // 测「轻量 JSON 接口」而不是整页 HTML：
    // ① 冷启动时首页要 1.2s+，2.5s 超时容易误判为不可用（实测成品里 autoMs 恒为 0）
    // ② raw:true 时 httpRequest 会把 text 置空，原来的 HTML 判断永远失败
    // ③ 这个接口正是客户端实际依赖的接口，能真正反映「线路是否可用」
    const res = await httpRequest(`${url}/api/music/config?type=platforms`, { timeout: 6000, headerBase: url });
    if (!res || res.redirected || res.status !== 200) return Infinity;
    const j = res.json;
    if (!j || j.code !== 200) return Infinity;
    return Date.now() - t;
  } catch (_) {
    return Infinity;
  }
}

let measuring = false;
async function pickFastestServer() {
  if (measuring) return null; // 首次测量与 4 秒补测不要并发打两轮
  measuring = true;
  let list;
  try {
    list = await Promise.all(SERVER_PRESETS.map(async (p) => ({ p, ms: await measureServer(p.url) })));
  } finally {
    measuring = false;
  }
  list.sort((a, b) => a.ms - b.ms);
  const best = list.find((x) => isFinite(x.ms));
  if (!best) return null;
  autoBase = best.p.url;
  autoLabel = best.p.alias || best.p.name;
  autoMs = best.ms;
  logLine(`自动线路：${best.p.name}（${best.ms}ms）`);
  return best.p;
}

/** 当前是否处于「自动」模式 */
function isAutoMode() {
  const u = String(readConfig().serverUrl || '').trim();
  return !u || u === 'auto';
}

/** 服务端地址（可在客户端「服务器」下拉里改，存本地配置） */
function currentBase() {
  let u = '';
  try { u = String(readConfig().serverUrl || '').trim(); } catch (_) {}
  // 未配置时用「标记为 def 的预设」作为默认线路（而不是写死常量，
  // 否则切换默认线路时不会生效）
  if (!u || u === 'auto') {
    u = autoBase || (SERVER_PRESETS.find((p) => p.def) || SERVER_PRESETS[0]).url;
  }
  if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
  return u.replace(/\/+$/, '');
}
const PARTITION = 'persist:hywmusic';

/* ------------------------------------------------------------------ */
/* 启动日志（写到 userData/startup.log，便于排查"没有窗口"类问题）        */
/* ------------------------------------------------------------------ */

function logLine(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  try {
    console.log('[hyw]', msg);
  } catch (_) {}
  try {
    fs.appendFileSync(path.join(app.getPath('userData'), 'startup.log'), line + '\n');
  } catch (_) {}
}

/* ------------------------------------------------------------------ */
/* 安全模式自愈                                                        */
/* ------------------------------------------------------------------ */
/**
 * 某些环境（虚拟机 / 远程桌面 / 老显卡 / 嵌套沙箱）下 Chromium 的 GPU 或
 * 沙箱初始化会失败，进程直接 FATAL 退出，用户看到的现象就是"双击没反应、
 * 没有窗口"。
 *
 * 这里做自愈：运行中若监测到 GPU 子进程反复崩溃，就写入安全模式标记并以
 * 安全模式参数重启自己；此后每次启动都走安全模式（禁用硬件加速 + 关闭沙箱）。
 * 想恢复正常模式，删掉 userData 下的 `safe-mode.flag` 即可。
 */

const SAFE_MODE_FLAG = () => path.join(app.getPath('userData'), 'safe-mode.flag');
const SAFE_MODE_ARG = '--hyw-safe-mode';
const RELAUNCH_ARG = '--hyw-relaunch-child';

function isSafeModeRequested() {
  try {
    return process.argv.includes(SAFE_MODE_ARG) || fs.existsSync(SAFE_MODE_FLAG());
  } catch (_) {
    return false;
  }
}

const SAFE_MODE = isSafeModeRequested();
/** 由崩溃自愈拉起的子进程：跳过单实例锁，避免父进程尚未退出时被拒 */
const IS_RELAUNCH_CHILD = process.argv.includes(RELAUNCH_ARG);

if (SAFE_MODE) {
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('disable-gpu');
  app.commandLine.appendSwitch('disable-gpu-compositing');
  app.commandLine.appendSwitch('disable-software-rasterizer');
  app.commandLine.appendSwitch('no-sandbox');
}

let gpuCrashCount = 0;
let safeModeRelaunched = false;

function watchForGpuFailure() {
  app.on('child-process-gone', (_event, details) => {
    logLine('子进程异常：' + JSON.stringify(details));

    if (details.type !== 'GPU' || details.reason !== 'crashed') return;

    gpuCrashCount += 1;
    if (gpuCrashCount < 3 || safeModeRelaunched || SAFE_MODE) return;

    // 连续崩溃 → 写标记 + 拉起安全模式子进程后退出
    safeModeRelaunched = true;
    try {
      fs.writeFileSync(SAFE_MODE_FLAG(), new Date().toISOString());
    } catch (_) {}

    logLine('检测到 GPU 反复崩溃，拉起安全模式实例');
    try {
      const args = process.argv.slice(1)
        .filter((a) => a !== SAFE_MODE_ARG && a !== RELAUNCH_ARG)
        .concat([SAFE_MODE_ARG, RELAUNCH_ARG]);
      const child = spawn(process.execPath, args, {
        detached: true,
        stdio: 'ignore',
        cwd: process.cwd(),
      });
      child.unref();
      // 稍等子进程完成初始化，再退出自己
      setTimeout(() => app.exit(0), 400);
    } catch (err) {
      logLine('安全模式重启失败：' + err.message);
    }
  });
}

/* ------------------------------------------------------------------ */
/* 单实例：重复双击时聚焦（必要时强制显示）已有窗口                       */
/* ------------------------------------------------------------------ */

const gotLock = IS_RELAUNCH_CHILD ? true : app.requestSingleInstanceLock();
if (!gotLock) {
  logLine('已有实例在运行，本次启动退出');
  app.quit();
}

/* ------------------------------------------------------------------ */
/* 本地配置存储                                                        */
/* ------------------------------------------------------------------ */

function configPath() {
  return path.join(app.getPath('userData'), 'config.json');
}

/*
 * 配置读取缓存：currentBase() / httpRequest() 每个请求都会读配置，
 * 原先每次都同步 readFileSync，属于不必要的磁盘 IO。这里加内存缓存，
 * 写入时同步更新，行为与原先完全一致。
 */
let configCache = null;

function readConfig() {
  if (configCache) return configCache;
  try {
    configCache = JSON.parse(fs.readFileSync(configPath(), 'utf8')) || {};
  } catch (err) {
    // 文件不存在是正常的；解析失败说明档案损坏，先留一份 .corrupt 再重置，
    // 否则下一次写入会直接用空对象覆盖掉卡密与全部设置。
    if (err && err.code !== 'ENOENT') {
      try { fs.copyFileSync(configPath(), configPath() + '.corrupt'); } catch (_) {}
      try { logLine('配置文件损坏，已备份为 config.json.corrupt'); } catch (_) {}
    }
    configCache = {};
  }
  return configCache;
}

function writeConfig(patch) {
  const next = Object.assign({}, readConfig(), patch);
  try {
    fs.mkdirSync(path.dirname(configPath()), { recursive: true });
    const tmp = configPath() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
    fs.renameSync(tmp, configPath()); // 原子替换，避免写一半断电留下坏档
    configCache = next;               // 只有落盘成功才更新内存，防止内存/磁盘不一致
  } catch (err) {
    console.error('[config] 写入失败:', err.message);
    // 写失败时保留旧的内存状态，不要让界面显示一个根本没存下来的值
    return configCache || next;
  }
  return next;
}

/* ------------------------------------------------------------------ */
/* 界面隐藏：对外展示用的服务端别名                                        */
/* ------------------------------------------------------------------ */
/*
   目的：界面上不出现源站 IP / 主机名，避免截图、录屏、投屏时被旁观者看到。
   做法：主进程在返回「服务端信息」时把真实地址替换成固定的展示别名，
        真实地址只留在主进程内，不进入渲染进程的 DOM / 内存。

   注意（不要误判防护强度）：这属于**界面遮蔽**，只防"肉眼 / 截图"这一层。
   它不能阻止抓包、反编译 asar、或读取本地配置文件。
   要真正让人拿不到源站 IP，必须让源站前面有域名 + 边缘节点（CDN/WAF），
   使源站只接受边缘节点回源——那是部署层面的改造，不在本文件范围内。
*/

/** 界面上展示的服务端别名（想改显示名只改这里） */
const SERVER_ALIAS = '何意味音乐 · 官方线路';

/** 从地址中提取一个不含 IP 的短标识；纯 IP 一律不显示 */
function publicServerLabel(url) {
  const key = String(url || '').replace(/\/+$/, '');
  const preset = SERVER_PRESETS.find((p) => p.url.replace(/\/+$/, '') === key);
  if (preset && preset.alias) return preset.alias;
  let host = '';
  try { host = new URL(url).hostname; } catch (_) { host = String(url || ''); }
  // 纯 IPv4 / IPv6 字面量：绝不外露，统一回落到别名
  const isIp = /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || /^\[?[0-9a-f:]{3,}\]?$/i.test(host);
  if (!host || isIp) return SERVER_ALIAS;
  // 有域名时也只给域名本身，绝不带端口 / 路径 / 查询串
  return host.replace(/^www\./i, '');
}

/* ------------------------------------------------------------------ */
/* HTTP 请求封装（走 Electron session，自动携带 / 持久化 Cookie）        */
/* ------------------------------------------------------------------ */



/** 去掉 IPv6 方括号与末尾的点，统一小写 */
function normalizeHost(raw) {
  let h = String(raw || '').toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  while (h.endsWith('.')) h = h.slice(0, -1);
  return h;
}

/** 私网 / 回环 / 链路本地 / 保留地址（IPv4 + IPv6，含 IPv4-mapped） */
function hostIsPrivate(raw) {
  const h = normalizeHost(raw);
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  const kind = nodeNet.isIP(h);
  if (kind === 4) {
    const p = h.split('.').map(Number);
    const [a, b] = p;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a === 192 && b === 0) return true;
    if (a === 192 && b === 0 && p[2] === 2) return true;
    if (a === 198 && b === 51 && p[2] === 100) return true;
    if (a === 203 && b === 0 && p[2] === 113) return true;
    if (a >= 224) return true; // 组播 / 保留
    return false;
  }
  if (kind === 6) {
    if (h === '::' || h === '::1') return true;
    // IPv4-mapped（::ffff:127.0.0.1 / ::ffff:169.254.169.254）一律拒绝；
    // 这类地址此前会被当成「普通 IPv6」直接放行。
    const mapped = h.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return hostIsPrivate(mapped[1]);
    if (/^::ffff:[0-9a-f]{1,4}:[0-9a-f]{1,4}$/.test(h)) return true;
    if (/^fe[89ab][0-9a-f]?:/.test(h)) return true; // fe80::/10
    if (/^f[cd][0-9a-f]{2}:/.test(h)) return true;  // fc00::/7
    if (h.startsWith('64:ff9b:')) return true;      // NAT64
    if (h.startsWith('2001:db8:')) return true;     // 文档地址
    return false;
  }
  return false;
}

/**
 * 外链统一出口：只放行 https，或「当前服务端同主机的 http」（本地开发）；
 * 拒绝 URL 凭据、localhost/私有网段/链路本地地址，避免被用来打本机服务。
 */
function safeOpenExternal(url) {
  try {
    const u = new URL(String(url || ''));
    if (u.username || u.password || hostIsPrivate(u.hostname)) return false;
    let sameHostHttp = false;
    if (u.protocol === 'http:') {
      try { sameHostHttp = u.host === new URL(currentBase()).host; } catch (_) {}
    }
    if (u.protocol !== 'https:' && !sameHostHttp) return false;
    shell.openExternal(u.toString());
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * 判断 url 是否属于「当前服务端的 /api/ 路径」。
 * 必须比 origin 而不是字符串前缀：前缀匹配会让
 * https://<base>.evil.example/... 也被当成同源，从而把 Referer/Origin/卡密
 * 注入到攻击者主机。
 */
/**
 * 卡密只允许发往「预设线路」的主机。
 * 自定义地址 / 被渲染层改写的 serverUrl 一律不带 x-card-key：
 * 否则一个 XSS 就能把用户卡密送到攻击者服务器。
 */
function isTrustedKeyHost(base) {
  try {
    const host = new URL(String(base)).host;
    return SERVER_PRESETS.some((p) => {
      try { return new URL(p.url).host === host; } catch (_) { return false; }
    });
  } catch (_) {
    return false;
  }
}

function isSameApiUrl(url, base) {
  try {
    const u = new URL(String(url));
    const b = new URL(String(base));
    // 自定义地址可能带路径前缀（https://example.com/hyw），请求路径是 /hyw/api/...
    const prefix = b.pathname.replace(/\/+$/, '');
    return u.origin === b.origin && u.pathname.startsWith(prefix + '/api/');
  } catch (_) {
    return false;
  }
}

/**
 * 下载重定向的目标校验：只允许公网 http(s)。
 * 服务端 302 的 Location 若不校验就直接跟随，攻击者可以让主进程去读
 * 169.254.169.254 之类的云元数据或内网服务，并把结果写进文件。
 */
function isSafeRemoteUrl(raw) {
  let u;
  try { u = new URL(String(raw)); } catch (_) { return false; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  return !hostIsPrivate(u.hostname);
}

function httpRequest(url, options = {}) {
  const {
    method = 'GET',
    headers = {},
    body = null,
    ses = session.fromPartition(PARTITION),
    timeout = 20000,
    raw = false,
    headerBase = '',
  } = options;

  /*
   * 服务端只接受「本站来源」的取链调用：不带 Referer/Origin 会被判为外部
   * 调用并拒绝（HTTP 401）。这里对同源 /api/music/* 请求统一补上来源头，
   * 客户端因此无需任何凭据、无需登录、无需用户填写任何东西即可播放。
   * 用 currentBase() 动态生成，切换自定义服务端后同样生效。
   */
  // 探测其他线路时必须用「被探测的地址」作为鉴权基准，
  // 否则 currentBase() 仍指向当前线路，别的预设全部 401。
  const base = headerBase || currentBase();
  const outHeaders = Object.assign({}, headers);
  if (isSameApiUrl(url, base)) {
    if (!outHeaders.Referer && !outHeaders.referer) outHeaders.Referer = base + '/music';
    if (!outHeaders.Origin && !outHeaders.origin) outHeaders.Origin = base;
    // 已验证的卡密随每个请求发送（与官网 x-card-key 行为一致）。
    // 只发给预设线路：自定义/未知主机拿不到卡密。
    if (isTrustedKeyHost(base)) {
      try {
        const key = String(readConfig().cardKey || '').trim();
        if (key && !outHeaders['x-card-key']) outHeaders['x-card-key'] = key;
      } catch (_) {}
    }
  }

  return new Promise((resolve, reject) => {
    let req;
    try {
      // useSessionCookies: 必须为 true，否则不会带上 session 中已保存的 Cookie
      // （NextAuth 的 CSRF / 会话 Cookie 依赖它）
      req = net.request({ method, url, session: ses, redirect: 'manual', useSessionCookies: true });
    } catch (err) {
      return reject(err);
    }

    const timer = setTimeout(() => {
      try { req.abort(); } catch (_) {}
      reject(new Error('请求超时'));
    }, timeout);

    Object.keys(outHeaders).forEach((k) => {
      try { req.setHeader(k, outHeaders[k]); } catch (_) {}
    });

    req.on('response', (res) => {
      const chunks = [];
      // 上限：普通 JSON 8MB，下载 300MB。没有上限时，异常端点会被无限读进内存，
      // 而且 raw 下载还会额外 toString + JSON.parse，内存翻几倍。
      const limit = raw ? 300 * 1024 * 1024 : 8 * 1024 * 1024;
      let size = 0;
      let aborted = false;
      res.on('data', (c) => {
        if (aborted) return;
        size += c.length;
        if (size > limit) {
          aborted = true;
          clearTimeout(timer);
          try { req.destroy(); } catch (_) {}
          reject(new Error(raw ? '下载文件超过 300MB 上限' : '响应体超过 8MB 上限'));
          return;
        }
        chunks.push(c);
      });
      res.on('end', () => {
        if (aborted) return;
        clearTimeout(timer);
        const buf = Buffer.concat(chunks);
        let parsed = null;
        const text = raw ? '' : buf.toString('utf8');
        if (!raw) { try { parsed = JSON.parse(text); } catch (_) {} }
        resolve({
          status: res.statusCode,
          url,
          headers: res.headers,
          buffer: raw ? buf : undefined,
          text,
          json: parsed,
        });
      });
      res.on('error', (err) => { clearTimeout(timer); reject(err); });
    });

    req.on('redirect', (status, method, redirectUrl, responseHeaders) => {
      clearTimeout(timer);
      // redirect:'manual' 下必须自己收尾，否则 ClientRequest 一直挂着
      try { req.abort(); } catch (_) {}
      resolve({
        status,
        headers: responseHeaders || {},
        text: '',
        json: null,
        redirectUrl,
        redirected: true,
      });
    });

    req.on('error', (err) => { clearTimeout(timer); reject(err); });

    if (body) req.write(body);
    req.end();
  });
}

function pickLocation(headers) {
  const loc = headers && (headers.location || headers.Location);
  if (Array.isArray(loc)) return loc[0] || '';
  return loc || '';
}

/* ------------------------------------------------------------------ */
/* 认证：卡密 / 管理员登录                                             */
/* ------------------------------------------------------------------ */

/**
 * 卡密验证 —— 与官网一致：
 *   POST /api/music/card-key/verify  body {"key": "..."}
 *   成功返回 { valid:true, type:'normal'|'vip', tier, expireAt,
 *              features:[], allowedQualities:{}, releaseName }
 */
async function verifyCardKey(key) {
  const k = String(key || '').trim();
  if (!k) return { ok: false, error: '请输入卡密' };
  const res = await httpRequest(`${currentBase()}/api/music/card-key/verify`, {
    method: 'POST',
    // 显式带上待验证的卡密：否则 httpRequest 会把「已保存的旧卡密」注入 header，
    // 服务端若优先认 header，就会用 A 的权限验证 B
    headers: { 'Content-Type': 'application/json', 'x-card-key': k },
    body: JSON.stringify({ key: k }),
    timeout: 30000,
  });
  const j = res.json;
  if (j && j.valid === true) {
    const info = {
      // 不存明文 key（config.cardKey 已有），也不回传渲染层
      type: typeof j.type === 'string' ? j.type : 'normal',
      tier: j.tier || (j.type === 'vip' ? 'vip' : 'normal'),
      expireAt: j.expireAt || null,
      features: Array.isArray(j.features) ? j.features : [],
      allowedQualities: j.allowedQualities || {},
      releaseName: j.releaseName || null,
    };
    writeConfig({ cardKey: k, cardKeyInfo: info });
    logLine('卡密验证通过（' + (info.tier === 'vip' ? 'VIP' : '普通') + '）');
    // 只回掩码：明文卡密没有跨 IPC 的必要
    return { ok: true, info: Object.assign({}, info, { masked: maskSecret(k) }) };
  }
  return { ok: false, error: (j && j.message) || '卡密无效或已过期' };
}

function clearCardKey() {
  writeConfig({ cardKey: '', cardKeyInfo: null });
  logLine('已退出卡密');
  return true;
}

/** 读取当前卡密状态（不回传完整卡密到界面，只给脱敏摘要） */
/** 卡密掩码：短卡密不能按「前3+后3」显示，否则 ≤6 位等于明文 */
function maskSecret(k) {
  const v = String(k || '');
  if (!v) return '';
  if (v.length <= 8) return '****';
  return v.slice(0, 3) + '****' + v.slice(-3);
}

function cardKeyStatus() {
  const c = readConfig();
  const info = c.cardKeyInfo;
  if (!c.cardKey) return { active: false };
  const expireAt = (info && info.expireAt) || null;
  // 过期卡密不能再显示「已激活」：以前只展示 expireAt，从不判断
  const expMs = expireAt ? new Date(expireAt).getTime() : 0;
  if (expMs && Number.isFinite(expMs) && Date.now() > expMs) {
    return { active: false, expired: true, masked: maskSecret(c.cardKey), expireAt, tier: (info && info.tier) || 'normal' };
  }
  return {
    active: true,
    masked: maskSecret(c.cardKey),
    tier: (info && info.tier) || 'normal',
    expireAt,
    releaseName: (info && info.releaseName) || null,
  };
}

/**
 * 管理员登录 —— NextAuth credentials 流程：
 *   1) GET  /api/auth/csrf                 -> { csrfToken }（同时下发 Cookie）
 *   2) POST /api/auth/callback/credentials  (form-urlencoded, json=true)
 *   3) GET  /api/auth/session              -> { user: { name, role, permissions } }
 * session 由 Electron 持久分区自动保存，useSessionCookies 保证后续请求带上。
 */
async function adminLogin(username, password) {
  const u = String(username || '').trim();
  const p = String(password || '');
  if (!u || !p) return { ok: false, error: '请输入账号和密码' };
  const ses = session.fromPartition(PARTITION);

  // 先清掉旧会话：NextAuth 登录失败时不会清除已有 cookie，
  // 直接查 /session 会把上一个账号当成「登录成功」返回。
  try { await ses.clearStorageData({ storages: ['cookies'] }); } catch (_) {}

  const csrf = await httpRequest(`${currentBase()}/api/auth/csrf`, { ses, timeout: 20000 });
  const token = csrf.json && csrf.json.csrfToken;
  if (!token) return { ok: false, error: '无法连接服务端，请稍后重试' };

  const form = new URLSearchParams({
    csrfToken: token,
    username: u,
    password: p,
    callbackUrl: currentBase() + '/',
    json: 'true',
  }).toString();

  const post = await httpRequest(`${currentBase()}/api/auth/callback/credentials`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form,
    ses,
    timeout: 30000,
  });
  // 失败时 NextAuth 会跳到 /api/auth/error?error=CredentialsSignin
  // json:true 时 NextAuth 返回 200 + {"url":"...error=CredentialsSignin"}，
  // 不会走 302，所以两个地方都要看
  const postUrl = (post && (post.redirectUrl || (post.json && post.json.url))) || '';
  if (/[?&]error=/.test(String(postUrl))) {
    return { ok: false, error: '账号或密码错误' };
  }

  const sess = await httpRequest(`${currentBase()}/api/auth/session`, { ses, timeout: 20000 });
  const user = sess.json && sess.json.user;
  if (!user) return { ok: false, error: '账号或密码错误，或登录已过期' };

  const brief = {
    name: user.name || u,
    role: user.role || '',
    permissions: Array.isArray(user.permissions) ? user.permissions : [],
  };
  writeConfig({ adminUser: brief.name });
  logLine('管理员登录成功：' + brief.name);
  return { ok: true, user: brief };
}

async function adminSession() {
  const res = await httpRequest(`${currentBase()}/api/auth/session`, { timeout: 20000 });
  const user = res.json && res.json.user;
  if (!user) return { ok: false, loggedIn: false };
  return {
    ok: true,
    loggedIn: true,
    user: {
      name: user.name || '',
      role: user.role || '',
      permissions: Array.isArray(user.permissions) ? user.permissions : [],
    },
  };
}

async function adminLogout() {
  const ses = session.fromPartition(PARTITION);
  try {
    const csrf = await httpRequest(`${currentBase()}/api/auth/csrf`, { ses, timeout: 20000 });
    const token = csrf.json && csrf.json.csrfToken;
    if (token) {
      await httpRequest(`${currentBase()}/api/auth/signout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ csrfToken: token, callbackUrl: currentBase() + '/', json: 'true' }).toString(),
        ses,
        timeout: 20000,
      });
    }
  } catch (_) {}
  // 兜底：清掉本站 Cookie，确保本地不再保留会话
  try { await ses.clearStorageData({ storages: ['cookies'] }); } catch (_) {}
  writeConfig({ adminUser: '' });
  logLine('管理员已退出登录');
  return { ok: true };
}

/* ------------------------------------------------------------------ */
/* 音乐接口（何意味音乐 /api/music/*）                                  */
/* ------------------------------------------------------------------ */

/** 构造搜索查询串（artistSongs / 关键词通用） */
function buildSearchQuery(params, mode) {
  const q = new URLSearchParams();
  if (params.type === 'artistSongs') {
    q.set('type', 'artistSongs');
    q.set('platform', params.platform || 'wy');
    q.set('artistId', params.artistId || '');
    q.set('name', params.name || '');
    q.set('limit', String(params.limit || 50));
  } else {
    q.set('keyword', params.keyword || '');
    q.set('platform', params.platform || 'all');
    if (mode) q.set('mode', mode);
    if (params.limit) q.set('limit', String(params.limit));
    if (params.page) q.set('page', String(params.page));
  }
  return q;
}

/** 单引擎搜索（lx 或 api），返回统一结构 */
async function searchOnce(params, mode) {
  const q = buildSearchQuery(params, mode);
  // 服务端首次搜索（冷缓存）实测 18-26s，超时设 30s 留出余量，避免过早失败
  const res = await httpRequest(`${currentBase()}/api/music/search?${q.toString()}`, { timeout: 30000 });
  const j = res.json;
  if (j && j.code === 200) {
    // 服务端偶发返回 {} 或字符串，直接当数组用会让渲染层 for...of/map 抛错
    const list = Array.isArray(j.data) ? j.data : [];
    return {
      ok: true,
      data: list,
      total: j.total || list.length,
      mode: j.mode || mode,
      fallbackSource: j.fallbackSource || null,
    };
  }
  return {
    ok: false,
    status: res.status,
    error: (j && (j.message || j.error)) || `HTTP ${res.status}`,
  };
}

/** 合并两个引擎的结果：按 平台+songId 去重，缺失字段互相补全 */
function mergeSearchResults(groups) {
  const seen = new Map();
  const out = [];
  for (const { mode, res } of groups) {
    for (const song of (res.data || [])) {
      const key = song.songId
        ? `${song.platform}|${song.songId}`
        : `${song.platform}|${String(song.name || '').toLowerCase()}|${String(song.singer || '').toLowerCase()}`;
      const hit = seen.get(key);
      if (!hit) {
        const copy = Object.assign({}, song);
        copy.__engine = mode;
        seen.set(key, copy);
        out.push(copy);
        continue;
      }
      // 已存在：补齐对方有的字段（封面、音质标记等）
      if (!hit.picUrl && song.picUrl) hit.picUrl = song.picUrl;
      if (!hit.album && song.album) hit.album = song.album;
      if (!hit._original && song._original) hit._original = song._original;
      if (!hit.duration && song.duration) hit.duration = song.duration;
      hit.__engines = hit.__engines || [hit.__engine];
      if (!hit.__engines.includes(mode)) hit.__engines.push(mode);
    }
  }
  return out;
}

/**
 * 双引擎并发搜索（默认）。
 * lx 与 api 同时发出、互不等待，各自返回后合并去重 —— 任何一个先到都不会
 * 让另一个被跳过，最终列表是两个引擎的并集。
 */
async function dualSearch(params) {
  const settled = await Promise.all(
    ['lx', 'api'].map((mode) =>
      searchOnce(params, mode)
        .then((res) => ({ mode, res }))
        .catch((err) => ({ mode, res: { ok: false, error: (err && err.message) || '请求失败' } }))
    )
  );

  const okOnes = settled.filter((x) => x.res && x.res.ok);
  if (!okOnes.length) {
    const first = settled[0] || {};
    return {
      ok: false,
      status: first.res && first.res.status,
      error: (first.res && first.res.error) || '搜索失败',
    };
  }

  let data = mergeSearchResults(okOnes);

  /*
   * 补齐缺失音源：实测服务端 platform=all 经常漏平台
   * （lx 的 all 不给 tx；api 的 all 只回 wy），但单平台搜索大多有结果。
   * 这里对「结果里没出现过的平台」补发单源请求，保证合并结果覆盖所有音源。
   */
  if ((params.platform || 'all') === 'all') {
    const covered = new Set(data.map((x) => x.platform));
    const missing = ['wy', 'tx', 'kg', 'kw', 'mg', 'qs'].filter((p) => !covered.has(p));
    if (missing.length) {
      const extra = await Promise.all(
        missing.map((p) =>
          searchOnce(Object.assign({}, params, { platform: p }), 'api')
            .then((res) => ({ mode: 'api', res }))
            .catch(() => null)
        )
      );
      const extraOk = extra.filter((x) => x && x.res && x.res.ok && (x.res.data || []).length);
      if (extraOk.length) data = mergeSearchResults([...okOnes, ...extraOk]);
    }
  }

  return {
    ok: true,
    data,
    total: data.length,
    mode: 'default',
    engines: okOnes.map((x) => x.mode),
    // 两个都失败才叫失败；这里只要有一个成功就正常返回
    fallbackSource: okOnes[0].res.fallbackSource || null,
  };
}

/** 搜索歌曲：keyword 搜索，或 type=artistSongs 按歌手取歌 */
async function musicSearch(params = {}) {
  // BR 自研引擎：只有「本地（Beta）」模式才启用。
  // HYWmusic 线路下即使渲染层传了 engine=local 也不走自研，一律用服务端下发的接口。
  if (readConfig().serverMode === 'local') {
    return localEngine.search(params);
  }

  // 引擎三档收敛为两档：default（默认，lx + api 同时搜）、api / lx（仅设置页保留的强制单引擎）
  const engine = params.engine || 'default';
  if (engine === 'default' && params.type !== 'artistSongs') return dualSearch(params);

  const mode = engine === 'api' ? 'api' : 'lx';
  return searchOnce(params, mode);
}

/** 取播放地址 */
async function musicUrl(params = {}) {
  if (readConfig().serverMode === 'local') {
    // 把配置里的平台 Cookie 传下去（有 Cookie 才能走高音质接口），
    // 否则引擎里的 cookies 分支永远拿不到值、等于死代码。
    const local = await localEngine.url({ ...params, cookies: readConfig().engineCookies || {} });
    if (local && local.ok) return local;
    // BR 自研引擎拿不到（多为平台要求登录态）→ 回落服务端，避免「点了播不了」
    try {
      const qs = new URLSearchParams({
        source: params.platform || '',
        songId: params.songId || '',
        quality: params.quality || '320k',
        name: params.name || '',
        singer: params.singer || '',
        page: 'search',
      });
      const res = await httpRequest(`${currentBase()}/api/music/url?${qs.toString()}`, { timeout: 20000 });
      const j = res.json;
      if (j && j.url) {
        return { ok: true, data: { url: j.url, actualQuality: j.actualQuality || '', fallback: 'server' } };
      }
    } catch (_) {}
    return local;
  }
  const q = new URLSearchParams({
    source: params.platform || '',
    songId: params.songId || '',
    quality: params.quality || '320k',
    name: params.name || '',
    singer: params.singer || '',
    page: 'search',
  });

  const res = await httpRequest(`${currentBase()}/api/music/url?${q.toString()}`, { timeout: 60000 });
  const j = res.json;

  if (j && j.code === 200 && j.url) return { ok: true, data: j };

  // 不把服务端的权限类原文透到界面上，统一给中性提示
  const neutral = res.status === 401
    ? '音源暂时不可用，请稍后重试'
    : res.status === 403
      ? '当前音源不可用，可切换线路或音源后重试'
      : ((j && (j.message || j.error)) || `HTTP ${res.status}`);

  return {
    ok: false,
    status: res.status,
    permissionDenied: res.status === 401 || res.status === 403,
    forbidden: res.status === 403,
    error: neutral,
  };
}

/** 歌词（LRC / 翻译 / 音译 / 逐字） */
async function musicLyrics(params = {}) {
  const q = new URLSearchParams({
    platform: params.platform || '',
    songId: params.songId || '',
    name: params.name || '',
    singer: params.singer || '',
    duration: String(Math.max(0, Math.round(params.duration || 0))),
  });

  const res = await httpRequest(`${currentBase()}/api/music/lyrics?${q.toString()}`, { timeout: 45000 });
  const j = res.json;
  if (j && j.code === 200 && j.lyrics) return { ok: true, data: j };
  return { ok: false, error: (j && j.message) || '暂无歌词' };
}

/** 歌单解析：支持链接 / wy:ID / 平台+pid */
async function playlistParse(params = {}) {
  const q = new URLSearchParams();
  if (params.pid) {
    q.set('platform', params.platform || 'wy');
    q.set('pid', params.pid);
  } else {
    q.set('input', params.input || '');
  }

  const res = await httpRequest(`${currentBase()}/api/music/playlist/parse?${q.toString()}`, { timeout: 60000 });
  const j = res.json;
  if (j && j.code === 200 && j.data && j.data.songs && j.data.songs.length) {
    return { ok: true, data: j.data };
  }
  return { ok: false, error: (j && j.message) || '歌单打开失败，请检查链接或 ID' };
}

/** 平台 / 音质等运行时配置 */
/** 音源列表：HYWmusic 线路用服务端下发的；本地模式用 BR 自研引擎支持的 */
async function musicPlatforms() {
  if (String(readConfig().serverMode || '') === 'local') {
    // 统一成 { id: 名称 } 结构，和服端下发格式一致
    const data = {};
    (localEngine.SUPPORTED || Object.keys(localEngine.PLATFORM_META)).forEach((id) => {
      const meta = localEngine.PLATFORM_META[id];
      if (meta) data[id] = meta.name;
    });
    return { ok: true, mode: 'local', data };
  }
  const res = await httpRequest(`${currentBase()}/api/music/config?type=platforms`, { timeout: 12000 });
  const j = res.json;
  if (j && j.code === 200 && j.data) return { ok: true, mode: 'server', data: j.data };
  return { ok: false, error: (j && (j.error || j.message)) || '获取音源列表失败' };
}

async function musicConfig() {
  const res = await httpRequest(`${currentBase()}/api/music/config?type=all`, { timeout: 30000 });
  const j = res.json;
  if (j && j.code === 200) return { ok: true, data: j.data };
  return { ok: false, error: (j && j.error) || `HTTP ${res.status}` };
}

/** 下载音频到本地（走 session 拉取后弹保存框） */
async function musicDownload(params = {}) {
  if (typeof params.url !== 'string' || !/^https?:\/\//i.test(params.url)) {
    return { ok: false, error: '无效的音频地址' };
  }

  const q = new URLSearchParams({
    url: params.url,
    name: params.name || 'audio',
    ext: params.ext || 'mp3',
  });

  const ses = session.fromPartition(PARTITION);
  let res = await httpRequest(`${currentBase()}/api/music/download?${q.toString()}`, {
    ses,
    raw: true,
    timeout: 180000,
  });

  // 服务端会把下载请求 302 跳到真实文件地址（CDN）。httpRequest 用 redirect:'manual'，
  // 必须在这里手动跟随，否则会拿到空 body 并误报「HTTP 302」。
  let hops = 0;
  let currentUrl = `${currentBase()}/api/music/download`;
  while (res && res.redirected && res.redirectUrl && hops < 3) {
    hops += 1;
    // 跳转目标必须是公网 http(s)，否则拒绝跟随（防 SSRF 读内网/云元数据）
    // 服务端可能给相对 Location（/files/a.mp3），必须相对「上一跳」解析
    let nextUrl = res.redirectUrl;
    try { nextUrl = new URL(res.redirectUrl, res.url || currentUrl).toString(); } catch (_) {}
    if (!isSafeRemoteUrl(nextUrl)) {
      return { ok: false, error: '下载地址不安全，已阻止：' + String(res.redirectUrl).slice(0, 120) };
    }
    currentUrl = nextUrl;
    res = await httpRequest(nextUrl, { ses, raw: true, timeout: 180000 });
  }

  if (!res || res.status !== 200) {
    let msg = `HTTP ${(res && res.status) || '无响应'}`;
    try {
      // raw 模式下 res.text 恒为空，错误 JSON 在 buffer 里，取前 4KB 解码
      const text = res.text || (res.buffer ? res.buffer.slice(0, 4096).toString('utf8') : '');
      const j = JSON.parse(text);
      msg = j.message || j.error || msg;
    } catch (_) {}
    return { ok: false, error: `下载失败：${msg}` };
  }

  if (!res.buffer || !res.buffer.length) {
    return { ok: false, error: '下载失败：服务端返回了空文件' };
  }

  let safe = String(params.name || 'audio').replace(/[\\/:*?"<>|]/g, '_').slice(0, 120);
  // CON / PRN / NUL / COM1… 是 Windows 保留设备名，直接保存会失败（或写到设备上）
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(safe.trim())) safe = '_' + safe;
  // 扩展名来自渲染层，必须白名单化：ext='mp3/../../Desktop/x' 能把保存路径带出目录
  const ext = String(params.ext || 'mp3').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 5) || 'mp3';
  const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
    title: '保存歌曲',
    defaultPath: `${safe}.${ext}`,
  });
  if (canceled || !filePath) return { ok: false, canceled: true };

  try {
    // 300MB 同步写会卡住主进程（窗口无响应），改异步
    await fs.promises.writeFile(filePath, res.buffer);
  } catch (err) {
    return { ok: false, error: '写入文件失败：' + err.message };
  }
  return { ok: true, path: filePath };
}

/* ------------------------------------------------------------------ */
/* 窗口                                                                */
/* ------------------------------------------------------------------ */

let mainWindow = null;

/** 冒烟自检：设置 HYW_SMOKE=1 时，启动后收集渲染进程日志并自动退出 */
const SMOKE = process.env.HYW_SMOKE === '1';
const smokeLog = [];

function createWindow() {
  logLine('创建主窗口');

  mainWindow = new BrowserWindow({
    width: 1114,
    height: 718,
    minWidth: 860,
    minHeight: 540,
    // 直接显示：避免 ready-to-show 未触发时"什么都没有"
    show: true,
    backgroundColor: '#14161a',
    autoHideMenuBar: true,
    title: 'HYWmusic',
    icon: path.join(__dirname, 'build', 'icon.ico'),
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#14161a',
      symbolColor: '#e8ecf5',
      height: 40,
    },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,        // 关闭拼写检查：省词典内存与输入时的后台检查
      backgroundThrottling: true, // 窗口隐藏/最小化时降低渲染频率（可见时不受影响）
    },
  });

  // 多重兜底：任何一个事件到达都确保窗口可见
  let shown = false;
  const ensureVisible = (why) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (!shown) {
      shown = true;
      logLine('窗口可见（' + why + '）');
    }
    try {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    } catch (err) {
      logLine('显示窗口失败：' + err.message);
    }
  };

  mainWindow.once('ready-to-show', () => ensureVisible('ready-to-show'));
  mainWindow.webContents.once('did-finish-load', () => ensureVisible('did-finish-load'));
  setTimeout(() => ensureVisible('safety-timeout'), 1500);

  // 关闭：首次询问「最小化到托盘 / 直接退出」，默认最小化到托盘
  mainWindow.on('close', (e) => {
    if (isQuitting) return;

    const cfg = readConfig();
    if (cfg.closeAskDisabled) {
      if (cfg.closeAction === 'quit') {
        // 直接退出：不留下托盘/窗口/子进程
        forceQuitNow('关闭时选择直接退出');
        return;
      }
      // 托盘没建起来时 hide() 会让窗口和托盘都消失（幽灵进程），直接退出
      if (!trayOk) { forceQuitNow('托盘不可用，直接退出'); return; }
      e.preventDefault();
      minimizeToTray();
      return;
    }

    e.preventDefault();
    askCloseAction().catch((err) => {
      logLine('关闭弹窗异常：' + err.message);
      minimizeToTray();
    });
  });

  mainWindow.on('show', () => notifyVisibility(false));
  mainWindow.on('hide', () => notifyVisibility(true));
  mainWindow.on('minimize', () => notifyVisibility(true));
  mainWindow.on('restore', () => notifyVisibility(false));

  // 页面加载失败：窗口里给出提示，而不是白屏
  mainWindow.webContents.on('did-fail-load', (_e, code, desc, _url, isMainFrame) => {
    if (!isMainFrame) return;
    logLine(`主页面加载失败 ${code} ${desc}`);
    const html = `<!doctype html><meta charset="utf-8">
      <body style="margin:0;height:100vh;display:flex;align-items:center;justify-content:center;
                   font-family:'Microsoft YaHei',system-ui;background:#f2f3f7;color:#1a1d26">
        <div style="text-align:center;padding:24px">
          <div style="font-size:16px;font-weight:700;margin-bottom:8px">界面加载失败</div>
          <div style="font-size:13px;color:#666;line-height:1.8">
            错误码：${code} ${desc}<br/>请尝试重新安装本程序
          </div>
        </div>
      </body>`;
    mainWindow.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html)).catch(() => {});
  });

  mainWindow.webContents.on('render-process-gone', (_e, details) => {
    logLine('渲染进程异常退出：' + JSON.stringify(details));
    ensureVisible('render-process-gone');
  });

  mainWindow.loadFile(path.join(__dirname, 'src', 'index.html'));

  if (SMOKE) {
    mainWindow.webContents.on('console-message', (_e, level, message, line, sourceId) => {
      smokeLog.push(`[console:${level}] ${message} (${sourceId}:${line})`);
    });
    mainWindow.webContents.on('did-fail-load', (_e, code, desc) => {
      smokeLog.push(`[did-fail-load] ${code} ${desc}`);
    });
    setTimeout(async () => {
      // 通用探针：HYW_PROBE 传入一段 JS 表达式，结果打印到控制台（仅调试用）
      if (process.env.HYW_PROBE) {
        try {
          const r = await mainWindow.webContents.executeJavaScript(`(async () => { ${process.env.HYW_PROBE} })()`);
          console.log('[PROBE]', typeof r === 'string' ? r : JSON.stringify(r, null, 2));
        } catch (err) {
          console.log('[PROBE] 失败:', err.message);
        }
      }
      // 真实鼠标点击测试（HYW_CLICK_TEST=选择器1|选择器2|... 时启用）
      if (process.env.HYW_CLICK_TEST) {
        try {
          const sels = process.env.HYW_CLICK_TEST.split('|').filter(Boolean);
          for (const sel of sels) {
            const rect = await mainWindow.webContents.executeJavaScript(
              `(() => { const el = document.querySelector(${JSON.stringify(sel)});
                        if (!el) return null;
                        const r = el.getBoundingClientRect();
                        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; })()`
            );
            if (!rect) {
              console.log('[CLICKTEST] 找不到元素', sel);
              continue;
            }
            mainWindow.webContents.sendInputEvent({ type: 'mouseMove', x: rect.x, y: rect.y });
            mainWindow.webContents.sendInputEvent({ type: 'mouseDown', x: rect.x, y: rect.y, button: 'left', clickCount: 1 });
            mainWindow.webContents.sendInputEvent({ type: 'mouseUp', x: rect.x, y: rect.y, button: 'left', clickCount: 1 });
            await new Promise((r) => setTimeout(r, 700));
            const after = await mainWindow.webContents.executeJavaScript(
              `(() => { const d = document.querySelector('#dd-music');
                        return { route: (window.__hywState || {}).route,
                                 ddOpen: d ? d.classList.contains('open') : null,
                                 hasWebview: !!document.querySelector('#site-view, #console-view') }; })()`
            );
            console.log('[CLICKTEST]', sel, JSON.stringify(rect), '=>', JSON.stringify(after));
          }
          // 等内嵌页面加载，读正文
          await new Promise((r) => setTimeout(r, 8000));
          const body = await mainWindow.webContents.executeJavaScript(
            `(async () => { const wv = document.querySelector('#site-view');
                            if (!wv) return '(无 webview)';
                            try { return await wv.executeJavaScript('document.body.innerText.slice(0,80).replace(/\\\\s+/g," ")'); }
                            catch (e) { return 'ERR ' + e.message; } })()`
          );
          console.log('[CLICKTEST] 内嵌页正文:', body);
        } catch (err) {
          console.log('[CLICKTEST] 失败', err.message);
        }
      }

      try {
        const summary = await mainWindow.webContents.executeJavaScript(`(() => {
          return {
            hasShell: !!document.querySelector('.shell'),
            hasSide: !!document.querySelector('.side'),
            hasTopbar: !!document.querySelector('.topbar'),
            hasPlayerBar: !!document.querySelector('.pbar'),
            sideItems: document.querySelectorAll('.side__item').length,
            placeholder: (document.querySelector('.placeholder p') || {}).textContent || '',
            bootHidden: !document.getElementById('boot')
          };
        })()`);
        console.log('[SMOKE] DOM:', JSON.stringify(summary));
      } catch (err) {
        console.log('[SMOKE] 探测失败:', err.message);
      }

      // 截图（HYW_SHOT_DIR 指定输出目录）
      const shotDir = process.env.HYW_SHOT_DIR;
      if (shotDir) {
        const shot = async (name, js, wait) => {
          try {
            if (js) await mainWindow.webContents.executeJavaScript(js);
            await new Promise((r) => setTimeout(r, wait || 700));
            await mainWindow.webContents.executeJavaScript(`
              (async () => {
                document.body.style.transform = 'translateZ(0)';
                await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
                await new Promise(r => setTimeout(r, 120));
                document.body.style.transform = '';
                await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
                return true;
              })()
            `).catch(() => {});
            await new Promise((r) => setTimeout(r, 260));
            const img = await mainWindow.webContents.capturePage();
            fs.writeFileSync(path.join(shotDir, name + '.png'), img.toPNG());
            console.log('[SHOT]', name);
          } catch (err) {
            console.log('[SHOT]', name, '失败', err.message);
          }
        };

        const kw = process.env.HYW_SHOT_QUERY || '周杰伦';

        await shot('01-search-empty', null, 600);

        await shot('02-quality-menu', `
          (async () => {
            document.querySelector('[data-act="quality-menu"]').click();
            await new Promise(r => setTimeout(r, 700));
          })()
        `, 900);

        await shot('03-server-menu', `
          (async () => {
            document.querySelector('[data-act="quality-menu"]').click();
            await new Promise(r => setTimeout(r, 300));
            document.querySelector('[data-act="server-menu"]').click();
            await new Promise(r => setTimeout(r, 700));
          })()
        `, 900);

        await shot('04-search', `
          (async () => {
            document.querySelector('[data-act="server-menu"]').click();
            await new Promise(r => setTimeout(r, 250));
            const q = document.querySelector('#q');
            q.value = ${JSON.stringify(kw)};
            q.dispatchEvent(new Event('input', { bubbles: true }));
            document.querySelector('[data-act="do-search"]').click();
            await new Promise(r => setTimeout(r, 9000));
          })()
        `, 1500);

        await shot('05-playing', `
          (async () => {
            const btn = document.querySelector('.row .row__play');
            if (btn) btn.click();
            await new Promise(r => setTimeout(r, 8000));
            const ly = document.querySelector('[data-act="toggle-lyrics"]');
            if (ly) ly.click();
            await new Promise(r => setTimeout(r, 1500));
          })()
        `, 900);

        await shot('06-detail', `
          (async () => {
            document.querySelector('[data-act="open-detail"]').click();
            await new Promise(r => setTimeout(r, 1600));
          })()
        `, 700);

        await shot('07-settings-theme', `
          (async () => {
            document.querySelector('[data-act="close-detail"]').click();
            await new Promise(r => setTimeout(r, 300));
            document.querySelector('[data-view="settings"]').click();
            await new Promise(r => setTimeout(r, 300));
            document.querySelector('[data-cat="theme"]').click();
            await new Promise(r => setTimeout(r, 500));
          })()
        `, 800);

        await shot('08-theme-ink', `
          (async () => {
            document.querySelector('[data-theme-pick="china-ink"]').click();
            await new Promise(r => setTimeout(r, 600));
          })()
        `, 700);

        await shot('09-settings-keys', `
          (async () => {
            document.querySelector('[data-theme-pick="auto"]').click();
            await new Promise(r => setTimeout(r, 300));
            document.querySelector('[data-cat="keys"]').click();
            await new Promise(r => setTimeout(r, 500));
          })()
        `, 700);
      }

      console.log('[SMOKE] 渲染进程日志条数:', smokeLog.length);
      smokeLog.slice(0, 30).forEach((l) => console.log('  ', l));
      app.exit(smokeLog.some((l) => l.startsWith('[console:3]') || l.startsWith('[did-fail-load]')) ? 1 : 0);
    }, 7000);
  }

  // 注意：不要在 mainWindow 上再注册 setWindowOpenHandler。
  // Electron 每个 webContents 只保留一个 handler，后注册的会覆盖
  // web-contents-created 里的 deny-all；一旦对同源放行，window.open()
  // 会开出一个带 preload 桥的真实窗口，等于把 IPC 交给远程页面。

  mainWindow.webContents.on('will-navigate', (e, url) => {
    const u = String(url || '');
    if (u.startsWith('file://')) {
      // 只允许应用自身的 index.html：任意 file:// 页面会带着 preload 桥加载，
      // 等于把 window.hyw 交给本地任意 HTML。
      let same = false;
      try {
        const p = decodeURIComponent(new URL(u).pathname).replace(/^\//, '');
        same = path.resolve(p) === path.resolve(path.join(__dirname, 'src/index.html'));
      } catch (_) { same = false; }
      if (!same) e.preventDefault();
      return;
    }
    e.preventDefault();
    // 统一走 safeOpenExternal：http、私网、带凭据的链接一律不拉起浏览器
    safeOpenExternal(u);
  });

  mainWindow.on('closed', () => {
    logLine('窗口已关闭');
    mainWindow = null;
  });
}

function updateTitlebarOverlay(theme, bgColor) {
  if (!mainWindow) return;
  const dark = theme === 'dark';
  const color = /^#[0-9a-f]{6}$/i.test(bgColor || '') ? bgColor : (dark ? '#14161a' : '#f2f3f7');
  try {
    console.log('[hyw] 标题栏配色', theme, color, '(收到:', bgColor, ')');
    mainWindow.setTitleBarOverlay({
      // 跟随主题背景，避免出现与页面不一致的色块
      color,
      symbolColor: dark ? '#e8ecf5' : '#1a1d26',
      height: 40,
    });
  } catch (_) {}
}

/* ------------------------------------------------------------------ */
/* IPC                                                                 */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* 托盘 + 关闭行为                                                     */
/* ------------------------------------------------------------------ */

let tray = null;
let isQuitting = false;
let windowHidden = false;

let trayOk = true;
function createTray() {
  if (tray) return;
  try {
    const png = path.join(__dirname, 'src', 'assets', 'logo-32.png');
    let img = nativeImage.createFromPath(png);
    if (img.isEmpty()) img = nativeImage.createFromPath(path.join(__dirname, 'build', 'icon.ico'));
    if (img.isEmpty()) { trayOk = false; return; }

    tray = new Tray(img.resize({ width: 16, height: 16 }));
    tray.setToolTip('HYWmusic 何意味音乐');
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: '显示主界面', click: () => showMainWindow() },
        { type: 'separator' },
        {
          label: '退出 HYWmusic',
          click: () => {
            isQuitting = true;
            app.quit();
          },
        },
      ])
    );
    tray.on('click', () => showMainWindow());
    tray.on('double-click', () => showMainWindow());
    trayOk = true;
    logLine('托盘已创建');
  } catch (err) {
    // 构造失败必须落 trayOk=false，否则关窗时 hide() 会变成「窗口和托盘都没了」
    trayOk = false;
    logLine('创建托盘失败：' + err.message);
  }
}

function destroyTray() {
  if (!tray) return;
  try { tray.destroy(); } catch (_) {}
  tray = null;
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  try {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  } catch (err) {
    logLine('唤出窗口失败：' + err.message);
  }
}

/** 通知渲染层窗口可见性，用于停掉轮询等后台开销 */
function notifyVisibility(hidden) {
  windowHidden = hidden;
  try {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.setBackgroundThrottling(true);
      mainWindow.webContents.send('app:visibility', { hidden });
    }
  } catch (_) {}
}

function minimizeToTray() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (!tray) createTray();
  // 托盘真的建不起来时不能再 hide()：窗口消失 + 没有托盘图标 = 幽灵进程
  if (!tray) { forceQuitNow('托盘不可用，直接退出'); return; }
  mainWindow.hide();
  notifyVisibility(true);
  logLine('已最小化到托盘');
}

/** 关闭时的询问弹窗（默认最小化到托盘，可勾选不再提醒） */
async function askCloseAction() {
  const cfg = readConfig();

  const { response, checkboxChecked } = await dialog.showMessageBox(mainWindow, {
    type: 'question',
    buttons: ['最小化到托盘', '直接退出'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    title: '关闭 HYWmusic',
    message: '要最小化到系统托盘，还是直接退出程序？',
    detail: '最小化到托盘后程序会在后台继续运行，双击托盘图标即可重新打开。',
    checkboxLabel: '不再提醒，以后都用这个选择',
    checkboxChecked: false,
  });

  const action = response === 1 ? 'quit' : 'tray';

  if (checkboxChecked) {
    writeConfig({ closeAction: action, closeAskDisabled: true });
    logLine(`关闭行为已记住：${action === 'quit' ? '直接退出' : '最小化到托盘'}`);
  }

  if (action === 'quit') {
    isQuitting = true;
    app.quit();
  } else if (!trayOk && !tray) {
    // 托盘没建起来还去 hide()，用户会找不到窗口（只剩后台进程）
    forceQuitNow('托盘不可用，直接退出');
  } else {
    minimizeToTray();
  }
}

/* ------------------------------------------------------------------ */
/* IPC                                                                 */
/* ------------------------------------------------------------------ */

/**
 * IPC 统一错误契约：httpRequest 会因超时/网络错误 reject，如果 handler 直接返回
 * 业务 Promise，异常会以「未处理 rejection」逃到渲染层，UI 既没提示也没兜底。
 * 这里统一兜成 { ok:false, error }。
 */
function safeHandle(fn) {
  return async (...args) => {
    try {
      return await fn(...args);
    } catch (err) {
      const msg = String((err && err.message) || err || '未知错误');
      logLine('IPC 失败：' + msg);
      return { ok: false, error: msg };
    }
  };
}
/** 参数归一：IPC 传 null 时默认值不生效，params.engine 会抛 TypeError */
function asObj(v) { return v && typeof v === 'object' ? v : {}; }

function registerIpc() {
  /* 认证：卡密 / 管理员 */
  ipcMain.handle('auth:cardKeyVerify', safeHandle((_e, key) => verifyCardKey(key)));
  ipcMain.handle('auth:cardKeyClear', safeHandle(() => clearCardKey()));
  ipcMain.handle('auth:cardKeyStatus', safeHandle(() => cardKeyStatus()));
  ipcMain.handle('auth:adminLogin', safeHandle((_e, u, p) => adminLogin(u, p)));
  ipcMain.handle('auth:adminSession', safeHandle(() => adminSession()));
  ipcMain.handle('auth:adminLogout', safeHandle(() => adminLogout()));

  /* 音乐接口 */
  ipcMain.handle('music:search', safeHandle((_e, params) => musicSearch(asObj(params))));
  ipcMain.handle('music:url', safeHandle((_e, params) => musicUrl(asObj(params))));
  ipcMain.handle('music:lyrics', safeHandle((_e, params) => musicLyrics(asObj(params))));
  ipcMain.handle('music:playlist', safeHandle((_e, params) => playlistParse(asObj(params))));
  ipcMain.handle('music:config', safeHandle(() => musicConfig()));
  ipcMain.handle('music:platforms', safeHandle(() => musicPlatforms()));
  ipcMain.handle('music:download', safeHandle((_e, params) => musicDownload(asObj(params))));

  /*
   * 只把「界面设置」交给渲染层。配置里还有 serverUrl（真实源站地址）与
   * cardKey（明文卡密），按项目硬约束 #4 一律不出主进程——需要展示的信息
   * 走 app:getServer / 卡密状态接口。
   */
  const STORE_GET_WHITELIST = [
    'themePref', 'quality', 'engine', 'playMode', 'volume', 'rate', 'limit',
    'dlQuality', 'dblPlay', 'lyAlign', 'lyDrag', 'lyScale', 'lySize', 'showQtag',
    'anim', 'platform', 'closeAction', 'closeAskDisabled', 'preservesPitch',
  ];
  /**
   * 渲染层可写的键：只放界面偏好。
   * 绝不能包含 serverUrl / serverMode / cardKey / adminUser ——
   * 否则恶意脚本可把线路改到自己的服务器，把明文卡密送出去（且重启后仍在）。
   * 线路切换必须走 app:setServer。
   */
  // engineCookies 不放进 GET（不把 Cookie 回传渲染层），但必须可写，
  // 否则自研引擎的高音质路径永远拿不到值（死代码）。
  const STORE_SET_WHITELIST = STORE_GET_WHITELIST.concat(['engineCookies']);
  function sanitizeStoreSet(patch) {
    const out = {};
    if (!patch || typeof patch !== 'object') return out;
    STORE_SET_WHITELIST.forEach((k) => {
      if (Object.prototype.hasOwnProperty.call(patch, k)) out[k] = patch[k];
    });
    return out;
  }
  /** 只导出界面偏好键：卡密 / 真实地址 / 管理员身份一律不出主进程 */
  function sanitizeStoreGet(cfg) {
    const out = {};
    STORE_GET_WHITELIST.forEach((k) => { if (cfg && k in cfg) out[k] = cfg[k]; });
    return out;
  }
  ipcMain.handle('store:get', () => sanitizeStoreGet(readConfig()));
  // 注意：writeConfig 返回的是「完整配置」，直接返回会把 cardKey/serverUrl
  // 一并回传渲染层。这里必须再走一次白名单。
  ipcMain.handle('store:set', (_e, patch) => sanitizeStoreGet(writeConfig(sanitizeStoreSet(patch))));
  ipcMain.handle('store:reset', async () => {
    // 清了 adminUser 但不清 NextAuth cookie，重开设置仍显示「已登录」
    try { await session.fromPartition(PARTITION).clearStorageData({ storages: ['cookies'] }); } catch (_) {}
    writeConfig({
      themePref: 'auto',
      quality: '320k',
      platform: 'all',
      engine: 'default',
      playMode: 'list',
      volume: 0.8,
      rate: 1,
      // 与设置页下拉（20/30/50）和界面默认值保持一致
      limit: 30,
      // 重置回「自动选线」：serverUrl 留空 + serverMode:'auto'，
      // 与 app:setServer('auto') 的表达方式一致（isAutoMode 只看 serverUrl）
      serverUrl: '',
      serverMode: 'auto',
      cardKey: '',
      cardKeyInfo: null,
      adminUser: '',
      engineCookies: {},
      closeAction: 'tray',
      closeAskDisabled: false,
      // 这 9 个也在设置白名单里，不重置会「重置完还是旧值」
      dlQuality: '320k',
      dblPlay: true,
      lyAlign: 'center',
      lyDrag: true,
      lyScale: 1,
      lySize: 17,
      showQtag: true,
      anim: true,
      preservesPitch: true,
    });
    // 不返回完整配置：走 GET 白名单，避免把卡密 / 真实源站 IP 回传渲染层
    return sanitizeStoreGet(readConfig());
  });

  /* 服务端地址（对外只给展示别名，真实地址不出主进程） */
  ipcMain.handle('app:getServer', () => {
    const cur = currentBase();
    // 在主进程内比对，直接把"命中哪个预设"告诉渲染进程，避免地址外传
    const idx = SERVER_PRESETS.findIndex((p) => p.url.replace(/\/+$/, '') === cur);
    const curPreset = idx >= 0 ? SERVER_PRESETS[idx] : null;
    const auto = isAutoMode();
    return {
      label: (curPreset && curPreset.alias) || publicServerLabel(cur),
      alias: SERVER_ALIAS,
      auto,
      local: String(readConfig().serverMode || '') === 'local',
      autoMs,
      autoName: (curPreset && curPreset.name) || '',
      index: idx, // -1 表示自定义地址
      preset: SERVER_PRESETS.map((p) => ({
        name: p.name,
        label: publicServerLabel(p.url),
        def: !!p.def,
      })),
    };
  });
  ipcMain.handle('app:setServer', (_e, target) => {
    // 进度：数字 = 预设下标（渲染进程只需传序号）；
    //       字符串 = 自定义地址（仅"自定义地址…"这一条路径会传真实 URL）。
    let u;
    if (target === 'local') {
      // 本地（Beta）音源暂停开放：入口已隐藏，这里再兜一层，
      // 避免旧配置或渲染层直接调用重新打开。代码保留，后续可恢复。
      writeConfig({ serverMode: 'auto' });
      return { ok: false, error: '本地音源暂不可用' };
    }
    if (target === 'auto') {
      writeConfig({ serverUrl: '', serverMode: 'auto' });
      if (!autoBase) pickFastestServer().catch(() => {});
      logLine('服务端已切换为自动选线');
      return { ok: true, label: publicServerLabel(currentBase()), auto: true };
    }
    if (typeof target === 'number' && SERVER_PRESETS[target]) {
      u = SERVER_PRESETS[target].url;
    } else if (typeof target === 'number') {
      // 越界下标（如 setServer(5)）不能拼成 https://5，回落到当前线路
      u = currentBase();
    } else {
      u = String(target || '').trim();
      if (!u || u === 'auto') {
    u = autoBase || (SERVER_PRESETS.find((p) => p.def) || SERVER_PRESETS[0]).url;
  }
      if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
    }
    u = u.replace(/\/+$/, '');
    // 必须清掉 serverMode，否则从「本地（Beta）」切过来后主进程仍走自研引擎
    writeConfig({ serverUrl: u, serverMode: 'server' });
    // 日志同样不写真实地址，避免日志文件泄露
    logLine('服务端地址已切换为 ' + publicServerLabel(u));
    // 不返回真实地址：渲染层只需要别名，避免地址跨过 IPC 边界
    return { ok: true, label: publicServerLabel(u) };
  });
  ipcMain.handle('app:testServer', async (_e, target) => {
    let u;
    if (typeof target === 'number' && SERVER_PRESETS[target]) u = SERVER_PRESETS[target].url;
    else if (typeof target === 'number') {
      // 自定义线路时渲染层持有的 serverIdx 是 -1，不能拼成 https://-1
      u = currentBase();
    } else {
      u = String(target || '').trim();
      if (!u) u = currentBase();
      if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
    }
    u = u.replace(/\/+$/, '');
    // 只允许测试「预设线路」或「已保存的当前线路」：
    // 否则渲染层可以拿 hyw.testServer('https://attacker.example') 把请求打到任意主机。
    let tsHost = '';
    try { tsHost = new URL(u).host; } catch (_) { tsHost = ''; }
    let tsAllowed = false;
    try { tsAllowed = tsHost === new URL(currentBase()).host; } catch (_) {}
    if (!tsAllowed) {
      tsAllowed = SERVER_PRESETS.some((p) => {
        try { return new URL(p.url).host === tsHost; } catch (_) { return false; }
      });
    }
    if (!tsAllowed) return { ok: false, error: '只允许测试已保存的线路或预设线路' };
    try {
      // type=all 需要更高权限（实测 401）；测试连接改用公开的 type=platforms
      const res = await httpRequest(u + '/api/music/config?type=platforms', { timeout: 15000, headerBase: u });
      const label = publicServerLabel(u);
      if (res.json && res.json.code === 200) return { ok: true, label };
      return { ok: false, label, error: `HTTP ${res.status}` };
    } catch (err) {
      return { ok: false, label: publicServerLabel(u), error: err.message || '连接失败' };
    }
  });

  ipcMain.handle('app:openExternal', (_e, url) => ({ ok: safeOpenExternal(url) }));

  // 打开官网：地址在主进程侧拼接，渲染层不持有真实 IP
  ipcMain.handle('app:openSite', () => {
    const url = currentBase();
    return { ok: safeOpenExternal(url) };
  });

  // 进程级资源指标（诊断用：看清内存分布在主进程/GPU/渲染/utility）
  ipcMain.handle('app:metrics', () => {
    try {
      return (app.getAppMetrics() || []).map((m) => ({
        pid: m.pid,
        type: m.type,
        name: m.name || '',
        memMB: Math.round((m.memory && m.memory.workingSetSize || 0) / 1024),
        cpu: Math.round((m.cpu && m.cpu.percentCPUUsage || 0) * 10) / 10,
      }));
    } catch (_) { return []; }
  });

  ipcMain.handle('app:theme', (_e, theme, bgColor) => {
    updateTitlebarOverlay(theme, bgColor);
    return true;
  });

  ipcMain.handle('app:info', () => ({
    version: APP_VERSION,
    // 只给展示别名，真实地址不出主进程（关于页同样不泄露）
    baseLabel: publicServerLabel(currentBase()),
    partition: PARTITION,
    platform: process.platform,
  }));

  /* 关闭行为偏好 */
  ipcMain.handle('app:closePrefs', () => {
    const c = readConfig();
    return { action: c.closeAction || 'tray', askDisabled: !!c.closeAskDisabled };
  });
  ipcMain.handle('app:setClosePrefs', (_e, payload) => {
    const p = (payload && typeof payload === 'object') ? payload : {};
    const action = p.action === 'quit' ? 'quit' : 'tray';
    writeConfig({ closeAction: action, closeAskDisabled: !!p.askDisabled });
    return true;
  });

  /* 托盘 */
  ipcMain.handle('app:minimizeToTray', () => { minimizeToTray(); return true; });
}

/* ------------------------------------------------------------------ */
/* 生命周期                                                            */
/* ------------------------------------------------------------------ */

app.on('second-instance', () => {
  logLine('检测到第二次启动，尝试唤出已有窗口');
  if (!mainWindow) {
    createWindow();
    return;
  }
  try {
    if (mainWindow.isMinimized()) mainWindow.restore();
    if (!mainWindow.isVisible()) mainWindow.show();
    mainWindow.setSkipTaskbar(false);
    mainWindow.focus();
    mainWindow.moveTop();
  } catch (err) {
    logLine('唤出窗口失败：' + err.message);
  }
});

app.on('child-process-gone', (_event, details) => {
  // 具体处理见 watchForGpuFailure()
  if (details.type !== 'GPU') logLine('子进程异常：' + JSON.stringify(details));
});

/**
 * 彻底退出：销毁托盘、关闭所有窗口，并兜底强制结束。
 * 用户选「直接退出」时必须走这里，避免主进程残留（托盘/子进程把应用吊住）。
 */
function forceQuitNow(reason) {
  if (isQuitting) return;
  isQuitting = true;
  logLine('强制退出：' + (reason || ''));
  try { destroyTray(); } catch (_) {}
  try {
    BrowserWindow.getAllWindows().forEach((w) => {
      w.removeAllListeners('close');
      w.destroy();
    });
  } catch (_) {}
  try { app.quit(); } catch (_) {}
  // 兜底：900ms 内没退干净就硬结束，保证不留进程
  setTimeout(() => {
    try { app.exit(0); } catch (_) {
      try { process.exit(0); } catch (_) {}
    }
  }, 900);
}

app.on('before-quit', () => {
  // 用户主动退出（托盘菜单 / 关闭时选择直接退出 / Cmd+Q）
  isQuitting = true;
  logLine('应用正常退出');
  destroyTray();
});

/*
 * 证书：预设线路可能用纯 IP + 自签名证书部署。
 * 主进程的 httpRequest 已用 rejectUnauthorized:false，但 <audio> 走 Chromium 网络栈，
 * 必须在这里放行，否则备用线路的歌能取到链却播不出声。
 * 只对「预设线路」或「当前自定义地址」放行，其他站点仍严格校验。
 * 注意：整个应用只注册这一个 certificate-error 监听——多个监听各自调 callback
 * 会出现回调冲突，之前在 whenReady 里重复注册过一次，已合并到这里。
 */
app.on('certificate-error', (event, _wc, url, _err, _cert, callback) => {
  const value = String(url || '');
  // 用 host（含端口）精确比对。不能用 startsWith：像
  // https://103.79.184.97.evil.example/ 或 https://103.79.184.97@evil.example/
  // 都能通过前缀检查，等于给攻击者放行任意证书。
  let ok = false;
  try {
    const host = new URL(value).host;
    ok = SERVER_PRESETS.some((p) => {
      try { return new URL(p.url).host === host; } catch (_) { return false; }
    }) || host === new URL(currentBase()).host;
  } catch (_) {
    ok = false;
  }
  if (ok) {
    event.preventDefault();
    callback(true);
  } else {
    callback(false);
  }
});

// 退出时清理无关缓存（部分文件可能仍被占用，失败忽略，下次启动会再清）
app.on('will-quit', () => {
  cleanCaches('退出');
  try { destroyTray(); } catch (_) {}
  // 兜底：1.2s 后仍未结束就强制结束进程
  setTimeout(() => {
    try { app.exit(0); } catch (_) {
      try { process.exit(0); } catch (_) {}
    }
  }, 1200);
});

app.whenReady().then(() => {
  // 没抢到单实例锁：app.quit() 之后模块仍会继续执行，
  // 这里必须直接返回，否则第二下双击会闪出一个窗口再退出。
  if (!gotLock) return;
  // 本地（Beta）音源暂停开放：旧配置若停在 local，启动时迁回自动选线
  try {
    if (String(readConfig().serverMode || '') === 'local') {
      writeConfig({ serverMode: 'auto' });
      logLine('本地音源已停用，已迁回自动选线');
    }
  } catch (_) {}
  // 自动选线：后台测速，不阻塞窗口显示。
  // 补测必须挂在首次测速「结束之后」：首次最长 6s，固定 4s 定时器会撞上
  // measuring 标志被直接丢弃（且没有第三次）。
  pickFastestServer()
    .then((best) => { if (!best && !autoMs) return pickFastestServer(); return null; })
    .catch(() => {});
  // certificate-error 统一在文件上方注册一次，此处不再重复注册

  // 站外链接一律交给系统浏览器，应用内不开新窗口
  app.on('web-contents-created', (_e, contents) => {
    contents.setWindowOpenHandler(({ url }) => {
      safeOpenExternal(url);
      return { action: 'deny' };
    });
  });

  registerIpc();
  watchForGpuFailure();
  createTray();
  logLine(`启动 v${APP_VERSION} | 安全模式=${SAFE_MODE ? '开' : '关'} | Electron=${process.versions.electron}`);
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  // 有托盘时窗口关闭不代表退出，应用继续驻留托盘
  if (isQuitting) app.quit();
});

/*
 * 不再监听 nativeTheme 'updated' 直接改标题栏：
 * 固定主题（非 auto）下系统亮暗变化不该改动窗口配色；auto 模式下渲染层的
 * matchMedia 监听会重新 applyTheme 并通过 app:theme 发来准确的 --bg，
 * 这里再调一次只会覆盖成通用深浅色。
 */
