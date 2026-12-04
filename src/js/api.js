/* ============================================================
   接口封装 + 平台 / 音质 / 播放模式定义
   ============================================================ */

(function () {
  const bridge = window.hyw;

  /**
   * 内置音源。
   * 原始锁定清单（规格 11.2）：kw 酷我 / kg 酷狗 / tx QQ音乐 / wy 网易云 / mg 咪咕；
   * 后追加「汽水音乐（qs）」，与其余五源并列。
   */
  const PLATFORMS = [
    { id: 'all', name: '全部', short: 'ALL', color: '#8b93a7' },
    { id: 'wy', name: '网易云', short: 'WY', color: '#e8484a' },
    { id: 'tx', name: 'QQ音乐', short: 'TX', color: '#31c27c' },
    { id: 'kg', name: '酷狗', short: 'KG', color: '#2ba3f0' },
    { id: 'kw', name: '酷我', short: 'KW', color: '#ffb400' },
    { id: 'mg', name: '咪咕', short: 'MG', color: '#ff5c8a' },
    { id: 'qs', name: '汽水', short: 'QS', color: '#00c2b3' },
  ];

  /**
   * 音质档位（规格 11.2.1）—— 按「格式 + 位深」区分，不再细分采样率 / 码率。
   * api 字段为传给服务端的实际取值。
   */
  /**
   * 音质档位 —— 命名对齐平台习惯（「XX音质」+ 皇冠等级），
   * 在原有档位基础上**新增**「超清」与「母带」，不删除任何已有档位。
   * api  = 传给服务端的取值
   * tier = 皇冠等级 1..4，仅用于界面展示
   */
  // 精简为 5 档：母带 / Hi-Res / 无损 / 高品 / 标准（原来的 32bit、24bit、超清并入「无损」）
  const QUALITIES = [
    { id: 'master', name: '母带', api: 'master', ext: 'flac', tier: 4, desc: '母带级 Master' },
    { id: 'hires', name: 'Hi-Res', api: 'hires', ext: 'flac', tier: 3, desc: '高解析无损' },
    { id: 'flac16bit', name: '无损', api: 'flac', ext: 'flac', tier: 3, desc: 'FLAC · CD 级' },
    { id: '320k', name: '高品', api: '320k', ext: 'mp3', tier: 2, desc: '320kbps' },
    { id: '128k', name: '标准', api: '128k', ext: 'mp3', tier: 1, desc: '128kbps' },
  ];

  /**
   * 音质降级链：所选档位拿不到时，自动向下取最高可用档位（不报错、不空播）。
   * 实测 flac32bit 服务端会返回 400，必须靠这条链兜底。
   */
  /*
   * 取链顺序：始终从最高档往下试，第一个成功的就是当前能拿到的最好音质。
   * 设置里的「优先播放的音质」只作为**排序参考**，不限制实际播放质量。
   * 服务端对拿不到的档位会自动回落，因此多数情况下一次即可命中。
   */
  // 注意：服务端不认 flac32bit（实测返回 400 不支持的音质），不要放进降级链
  // 只能用 QUALITIES 里真实存在的 id：qualityChain() 会逐个过 apiQuality()，
  // 写成服务端取值（如 'flac'）或已删档位（如 'atmos'）会被静默映射成 320k，
  // 导致重复请求且无损档位永远拿不到。
  const QUALITY_CHAIN = ['master', 'hires', 'flac16bit', '320k', '128k'];

  // 说明：这里不再维护「每个档位都指向同一条完整链」的表——
  // 那样 qualityChain('128k') === qualityChain('master')，设置里的音质选择完全无效。
  // 现在从所选档位向下截取，既尊重用户选择，又保留「拿不到就降级」的行为。

  const PLAY_MODES = [
    { id: 'list', name: '列表循环', icon: 'repeat' },
    { id: 'one', name: '单曲循环', icon: 'repeatOne' },
    { id: 'order', name: '顺序播放', icon: 'listMusic' },
    { id: 'random', name: '随机播放', icon: 'shuffle' },
  ];

  // 本地引擎忽略 quality：同一条链试 5 次等于同一个请求重复 5 遍（最长白等 60 秒）
  let localMode = false;
  function setLocalMode(v) { localMode = !!v; }

  /** 某档位的降级尝试序列（返回服务端取值数组）：从所选档位向下取 */
  function qualityChain(id) {
    if (localMode) return [apiQuality(id)];
    const i = QUALITY_CHAIN.indexOf(id);
    const chain = i < 0 ? QUALITY_CHAIN : QUALITY_CHAIN.slice(i);
    return chain.map((x) => apiQuality(x));
  }

  /** 音质 id -> 服务端取值 */
  function apiQuality(id) {
    const q = QUALITIES.find((x) => x.id === id);
    return q ? q.api : '320k';
  }
  /**
   * 服务端「实际音质」-> 下载扩展名。
   * actualQuality 可能是 flac / master / hires / 320k / 128k，
   * 不能用 QUALITIES 的 id 直接查（那是界面档位 id）。
   */
  function extOfActual(actual) {
    const s = String(actual || '').toLowerCase();
    // 先判有损：'mp3_sq_bad' 里也含 sq，但它表示「有损且质量差」，不是无损；
    // 之前的边界 [^a-z] 会把下划线当分隔符，于是误判成 flac。
    if (/(^|[^a-z0-9])(mp3|aac|m4a|ogg|wma)([^a-z0-9]|$)/.test(s)) return 'mp3';
    if (/(flac|master|hires|atmos|lossless|sq)/.test(s)) return 'flac';
    return 'mp3';
  }

  /** 音质 id -> 下载扩展名 */
  function extOf(id) {
    const q = QUALITIES.find((x) => x.id === id);
    return q ? q.ext : 'mp3';
  }
  function platformOf(id) {
    return PLATFORMS.find((p) => p.id === id) || { id, name: id, short: '?', color: '#8b93a7' };
  }
  function qualityName(id) {
    const q = QUALITIES.find((x) => x.id === id);
    return q ? q.name : id;
  }

  function fmtTime(sec) {
    // duration 可能是 NaN / Infinity（流式加载早期、直播源），直接算会显示 NaN:NaN
    const n = Number(sec);
    if (!Number.isFinite(n) || n <= 0) return '0:00';
    const s = Math.floor(n);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
    return `${m}:${String(s % 60).padStart(2, '0')}`;
  }

  window.API = {
    PLATFORMS,
    QUALITIES,
    PLAY_MODES,
    apiQuality,
    qualityChain,
    setLocalMode,
    extOf,
    extOfActual,
    platformOf,
    qualityName,
    fmtTime,

    info: () => bridge.info(),
    storeGet: () => bridge.storeGet(),
    storeSet: (patch) => bridge.storeSet(patch),
    openExternal: (url) => bridge.openExternal(url),
    openSite: () => bridge.openSite(),
    setTheme: (t, bg) => bridge.setTheme(t, bg),
    getServer: () => bridge.getServer(),
    setServer: (u) => bridge.setServer(u),
    testServer: (u) => bridge.testServer(u),

    cardKeyVerify: (k) => bridge.cardKeyVerify(k),
    cardKeyClear: () => bridge.cardKeyClear(),
    cardKeyStatus: () => bridge.cardKeyStatus(),
    adminLogin: (u, p) => bridge.adminLogin(u, p),
    adminSession: () => bridge.adminSession(),
    adminLogout: () => bridge.adminLogout(),
    closePrefs: () => bridge.closePrefs(),
    setClosePrefs: (a, d) => bridge.setClosePrefs(a, d),
    minimizeToTray: () => bridge.minimizeToTray(),
    onVisibility: (cb) => bridge.onVisibility(cb),

    search: (params) => bridge.search(params),
    playUrl: (params) => bridge.playUrl(params),
    lyrics: (params) => bridge.lyrics(params),
    playlist: (params) => bridge.playlist(params),
    config: () => bridge.config(),
    platforms: () => bridge.platforms(),
    download: (params) => bridge.download(params),
  };
})();
