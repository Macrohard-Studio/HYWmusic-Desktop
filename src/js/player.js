/* ============================================================
   播放内核：队列 / 取链 / 播放控制 / 播放模式
   ============================================================ */

(function () {
  const audio = document.getElementById('audio');

  const state = {
    queue: [],          // 播放队列（歌曲对象数组）
    index: -1,          // 当前在队列中的位置
    current: null,      // 当前歌曲
    urlInfo: null,      // 取链结果 { url, quality, actualQuality, sourceName, tier }
    quality: '320k',
    mode: 'list',       // list | one | order | random
    randHistory: [],
    randForward: [],    // 随机模式下的前进历史，供「上一首」回退
    volume: 0.8,
    muted: false,
    loading: false,
    error: '',
    deviceId: '',
    rate: 1,
    preservesPitch: true,
    recoverTries: 0,   // 当前歌曲因链接失效自动重取链的次数
    failStreak: 0,     // 连续取链失败次数（用于自动跳过 + 防死循环）
  };

  const listeners = new Map();

  function on(evt, fn) {
    if (!listeners.has(evt)) listeners.set(evt, []);
    listeners.get(evt).push(fn);
  }

  function emit(evt, payload) {
    (listeners.get(evt) || []).forEach((fn) => {
      try { fn(payload); } catch (e) { console.error(e); }
    });
  }

  /* ---------------- 音量 ---------------- */

  function applyVolume() {
    audio.volume = state.muted ? 0 : Math.max(0, Math.min(1, state.volume));
  }

  function setVolume(v) {
    state.volume = Math.max(0, Math.min(1, v));
    state.muted = false;
    applyVolume();
    emit('volume', { volume: state.volume, muted: state.muted });
  }

  function toggleMute() {
    state.muted = !state.muted;
    applyVolume();
    emit('volume', { volume: state.volume, muted: state.muted });
  }

  /* ---------------- 输出设备 ---------------- */

  async function listDevices() {
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return [];
      const all = await navigator.mediaDevices.enumerateDevices();
      const outs = all.filter((d) => d.kind === 'audiooutput');
      return outs.map((d, i) => ({
        id: d.deviceId,
        label: d.label || `音频输出设备 ${i + 1}`,
        active: d.deviceId === state.deviceId,
        isDefault: d.deviceId === 'default' || d.deviceId === '',
      }));
    } catch (_) {
      return [];
    }
  }

  async function setDevice(id) {
    try {
      if (typeof audio.setSinkId !== 'function') {
        return { ok: false, error: '当前环境不支持切换输出设备' };
      }
      await audio.setSinkId(id || '');
      state.deviceId = id || '';
      emit('device', state.deviceId);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message || '切换失败' };
    }
  }

  /* ---------------- 倍速 ---------------- */

  function setRate(r) {
    state.rate = Math.max(0.5, Math.min(2, Number(r) || 1));
    try {
      audio.preservesPitch = state.preservesPitch !== false;
      // load() 里的 audio.load() 会把 playbackRate 重置为 defaultPlaybackRate；
      // 只设 playbackRate 的话，每次切歌都会静默回到 1.0x。
      audio.defaultPlaybackRate = state.rate;
      audio.playbackRate = state.rate;
    } catch (_) {}
    emit('rate', state.rate);
  }

  /** 保持音调不变（关掉后变速会变调） */
  function setPreservesPitch(v) {
    state.preservesPitch = v !== false;
    try { audio.preservesPitch = state.preservesPitch; } catch (_) {}
    emit('pitch', state.preservesPitch);
  }

  /* ---------------- 队列 ---------------- */

  function setQueue(songs, startIndex = 0, autoPlay = true) {
    // 不自动播放时必须作废在途取链，否则旧请求回来会覆盖这一队列
    if (!autoPlay) {
      loadSeq++;
      state.loading = false;
      emit('loading', false);
    }
    state.randHistory = [];
    state.randForward = [];
    state.failStreak = 0;
    state.recoverTries = 0;
    state.error = '';
    state.queue = Array.isArray(songs) ? songs.slice() : [];
    state.index = state.queue.length ? Math.max(0, Math.min(startIndex, state.queue.length - 1)) : -1;
    emit('queue', state.queue);
    if (state.index >= 0 && autoPlay) {
      load(state.queue[state.index]);
    }
  }

  function addToQueue(song, next = false) {
    if (!song) return;
    if (next && state.index >= 0) {
      const at = state.index + 1;
      state.queue.splice(at, 0, song);
      // 插入点之后的下标整体右移，否则随机模式「前进」会指到别的歌
      state.randForward = state.randForward
        .map((f) => (f >= at ? f + 1 : f))
        .filter((f) => f >= 0 && f < state.queue.length);
    } else {
      state.queue.push(song);
    }
    emit('queue', state.queue);
  }

  /**
   * 按索引删除队列项。
   * 队列里可能有两条 platform:songId 相同的歌（重复点「下一首播放」），
   * 用歌曲对象 findIndex 永远命中第一条，点第 3 行的 × 会删掉第 2 行。
   */
  function removeFromQueueAt(i) {
    if (typeof i !== 'number' || i < 0 || i >= state.queue.length) return;
    const wasPlaying = !audio.paused;
    state.queue.splice(i, 1);
    // 历史里存的是旧下标，删行后要整体左移并丢掉越界项，否则随机模式「上一首」会跳到无关的歌
    // 先剔除指向被删项的历史，再把后面的下标左移，最后丢掉越界项
    state.randHistory = state.randHistory
      .filter((h) => h !== i)
      .map((h) => (h > i ? h - 1 : h))
      .filter((h) => h >= 0 && h < state.queue.length);
    state.randForward = state.randForward
      .filter((h) => h !== i)
      .map((h) => (h > i ? h - 1 : h))
      .filter((h) => h >= 0 && h < state.queue.length);
    if (i < state.index) state.index -= 1;
    else if (i === state.index) {
      state.index = Math.min(state.index, state.queue.length - 1);
      emit('queue', state.queue);
      if (state.queue.length) load(state.queue[Math.max(0, state.index)], wasPlaying);
      else stop();
      return;
    }
    emit('queue', state.queue);
  }

  /** 兼容入口：按歌曲对象删除（命中第一条） */
  function removeFromQueue(song) {
    const i = state.queue.findIndex(sameSong(song));
    if (i < 0) return;
    removeFromQueueAt(i);
  }

  function clearQueue() {
    // 先作废在途取链并停播：否则清空后，先前 load() 的请求回来仍会写 src 开播
    loadSeq++;
    state.loading = false;
    try {
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
    } catch (_) {}
    // 当前曲目一并清掉，否则按播放键还会把「已清掉的歌」续上
    state.current = null;
    state.urlInfo = null;
    state.queue = [];
    state.index = -1;
    state.randHistory = [];
    state.randForward = [];
    state.failStreak = 0;
    state.recoverTries = 0;
    state.error = '';
    emit('loading', false);
    emit('song', null);
    emit('stop');
    emit('queue', state.queue);
  }

  function sameSong(a) {
    return (b) => b && a && b.songId === a.songId && b.platform === a.platform;
  }
  function songKeyOf(s) { return s ? `${s.platform}:${s.songId}` : ''; }

  /* ---------------- 取链 + 播放 ---------------- */

  function nextIndex(step = 1, peek = false) {
    const n = state.queue.length;
    if (!n) return -1;
    if (state.mode === 'random') {
      if (n === 1) return 0;
      // 随机模式也要记历史，否则「上一首」会随机跳到第三首，回不到刚才那首
      if (step < 0 && state.randHistory.length) {
        const back = state.randHistory.pop();
        if (state.index >= 0) state.randForward.push(state.index);
        if (back >= 0 && back < n) return back;
      }
      if (step > 0 && state.randForward.length) {
        // peek 只是「看一眼下一首是谁」，不能弹栈：否则自动跳过时
        // nextIndex(1,true) 吃掉一项，next() 又吃一项，前进历史直接丢失。
        const fwd = peek
          ? state.randForward[state.randForward.length - 1]
          : state.randForward.pop();
        if (fwd >= 0 && fwd < n) return fwd;
      }
      let r = state.index;
      while (r === state.index) r = Math.floor(Math.random() * n);
      // peek=true 只用于「看一眼下一首是谁」，不能写历史，否则一次跳过记两条
      if (step > 0 && state.index >= 0 && !peek) {
        state.randHistory.push(state.index);
        if (state.randHistory.length > 200) state.randHistory.shift();
      }
      return r;
    }
    const i = state.index + step;
    if (state.mode === 'order') return i >= n ? -1 : i;
    return ((i % n) + n) % n;
  }

  // 每次 load 领一个序号：快速切歌时，旧的取链请求可能在新歌之后返回，
  // 若不拦截会把 audio.src 覆盖成上一首，表现为「播 A 显示 B」。
  let loadSeq = 0;

  /**
   * 作废所有在途取链（本地播放 / 外部直接改 audio.src 时用）。
   * 不自增的话，先前 load() 的 await 校验依旧通过，会把本地曲目覆盖掉。
   */
  function getLoadSeq() { return loadSeq; }

  function invalidatePending() {
    loadSeq++;
    state.loading = false;
    emit('loading', false);
    return loadSeq;
  }

  // 「暂停状态下的自动换歌」不应自动出声：删队列当前行、改音质都会走这条路径
  let autoplaySuppressed = false;

  async function load(song, autoplay = true) {
    if (!song) return;
    const seq = ++loadSeq;
    autoplaySuppressed = !autoplay;
    // 本地文件没有可取的 URL（走 Blob），交给渲染层处理；
    // 否则 next()/prev() 走到这里会拿 platform='local' 去请求服务端。
    if (song.local) {
      state.current = song;
      state.loading = false;
      emit('loading', false);
      emit('song', song);
      emit('local', song);
      return;
    }
    // 同一首歌的重试不重置计数，换歌才重置
    if (!state.current || songKeyOf(song) !== songKeyOf(state.current)) state.recoverTries = 0;
    state.current = song;
    state.error = '';
    state.loading = true;
    state.urlInfo = null;
    emit('song', song);
    emit('loading', true);

    // 清掉上一首，避免残留音频
    try {
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
    } catch (_) {}

    // 按降级链依次尝试：所选档位拿不到就自动往下取，不报错
    const chain = window.API.qualityChain(state.quality);
    let res = null;
    for (const q of chain) {
      // IPC 会因超时/断网 reject：不兜住异常会冲出 load()，
      // state.loading 永远为 true（一直转圈、不报错、不跳过）
      try {
        res = await window.API.playUrl({
          platform: song.platform,
          songId: song.songId,
          quality: q,
          name: song.name,
          singer: song.singer,
        });
      } catch (err) {
        res = { ok: false, error: String((err && err.message) || '取链请求失败') };
      }
      if (seq !== loadSeq) return; // 已被更新的 load 取代
      if (res && res.ok) break;
      // 权限类问题，换音质也解决不了，直接跳出
      if (res && (res.permissionDenied || res.forbidden)) break;
    }

    // 平台/音质受限或失败时，自动换源重试一次
    if (!res || !res.ok) {
      let alt = null;
      // 只在本轮第一次失败时尝试换源：连续失败时再花 12 秒换源只会让跳过更慢
      if (state.failStreak === 0) {
        try { alt = await findAlternative(song); } catch (_) { alt = null; }
        if (seq !== loadSeq) return;
      }
      if (alt) {
        for (const q of chain) {
          try {
            res = await window.API.playUrl({
              platform: alt.platform,
              songId: alt.songId,
              quality: q,
              name: alt.name,
              singer: alt.singer,
            });
          } catch (err) {
            res = { ok: false, error: String((err && err.message) || '取链请求失败') };
          }
          if (seq !== loadSeq) return;
          if (res && res.ok) break;
          if (res && (res.permissionDenied || res.forbidden)) break;
        }
        if (res && res.ok) {
          song = { ...alt };
          state.current = alt;
          // 队列里还是那条播不了的旧歌：不同步会导致队列无高亮、
          // 点「当前歌」的 × 又重新加载坏链
          if (state.index >= 0 && state.queue[state.index]) {
            state.queue[state.index] = alt;
            emit('queue', state.queue);
          }
          emit('song', alt);
          emit('notice', { type: 'ok', text: `已自动切换到 ${window.API.platformOf(alt.platform).name} 播放` });
        }
      }
    }

    // 服务端可能返回 ok:true 但 data 缺 url：直接取 res.data.url 会抛 TypeError，
    // 导致 loading 永远为 true。统一归一成失败响应。
    if (res && res.ok && (!res.data || !res.data.url)) {
      res = { ok: false, error: '播放地址无效' };
    }
    if (!res || !res.ok) {
      state.loading = false;
      state.error = (res && res.error) || '取链失败';
      emit('loading', false);
      emit('error', state.error);

      // 取链彻底失败（如上游版权限制返回 500）：队列里还有别的歌就自动跳过，
      // 避免用户卡在某一首上反复点播放。连续失败 5 次则停下，防止无限跳。
      state.failStreak += 1;
      if (state.failStreak >= 5) {
        state.failStreak = 0;
        emit('notice', { type: 'err', text: '连续多首无法播放，请检查网络或切换音源' });
      } else if (state.queue.length > 1) {
        emit('notice', { type: 'err', text: '该歌曲无法获取播放地址，已自动跳过' });
        const skipSeq = seq;
        setTimeout(() => { if (skipSeq === loadSeq) next(false); }, 300);
      }
      return;
    }

    if (seq !== loadSeq) return; // 到这一步已被新 load 取代，不要动 audio
    state.urlInfo = res.data;
    audio.src = res.data.url;
    applyVolume();
    // audio.load() 会把 playbackRate 重置为 defaultPlaybackRate；
    // 这里再显式设一次，保证切歌后倍速与音调设置仍然生效
    try {
      audio.defaultPlaybackRate = state.rate;
      audio.playbackRate = state.rate;
      audio.preservesPitch = state.preservesPitch !== false;
    } catch (_) {}

    if (!autoplay) {
      // 暂停状态删队列行时只换歌不播放，避免「删一首歌反而开始放」
      state.loading = false;
      emit('loading', false);
      return;
    }
    try {
      await audio.play();
    } catch (err) {
      if (seq !== loadSeq) return; // 已被新的 load 取代，别改新歌的状态
      state.loading = false;
      emit('loading', false);
      if (err && err.name !== 'AbortError') {
        state.error = '播放失败：' + (err.message || err.name);
        emit('error', state.error);
      }
      return;
    }

    // play() 是异步的：期间用户可能已切歌，旧回调不能再写 loading/url
    if (seq !== loadSeq) return;
    state.loading = false;
    emit('loading', false);
    emit('url', state.urlInfo);
  }

  /** 在当前平台之外找一个同名歌曲 */
  async function findAlternative(song) {
    // 搜索时已把「同名同歌手的其他音源」挂在 __alts 上，直接用最省事
    if (song && Array.isArray(song.__alts) && song.__alts.length) {
      const alt = song.__alts[0];
      if (alt && alt.platform !== song.platform) return alt;
    }
    // 总时长上限：换源只是兜底，不能让它把播放流程卡住几分钟
    const work = findAlternativeInner(song);
    let timer = null;
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(null), 12000); });
    return Promise.race([work, timeout]).finally(() => { if (timer) clearTimeout(timer); });
  }

  async function findAlternativeInner(song) {
    // 只试最常用的几个源：全试一遍太慢，换源只是兜底
    const others = ['wy', 'tx', 'kg'].filter((p) => p !== song.platform);
    const key = String(song.name || '').toLowerCase().replace(/\s+/g, '');
    const singer = String(song.singer || '').toLowerCase().replace(/\s+/g, '');

    for (const p of others) {
      let res = null;
      try {
        // 单平台搜索同样可能超时，必须自己兜住：否则异常会中断整个播放流程，
        // 表现为「点了没反应、也没有任何提示」
        res = await window.API.search({ keyword: `${song.name} ${song.singer || ''}`.trim(), platform: p, limit: 8 });
      } catch (_) {
        continue;
      }
      if (!res || !res.ok || !res.data.length) continue;
      const hit = res.data.find(
        (x) => String(x.name || '').toLowerCase().replace(/\s+/g, '') === key &&
               (!singer || String(x.singer || '').toLowerCase().replace(/\s+/g, '').includes(singer))
      ) || res.data.find((x) => String(x.name || '').toLowerCase().replace(/\s+/g, '') === key);
      if (hit) return hit;
    }
    return null;
  }

  /* ---------------- 控制 ---------------- */

  async function playSong(song, queue, index) {
    state.failStreak = 0;
    if (queue && queue.length) {
      // 换了队列，旧历史里的下标全部失效
      state.randHistory = [];
      state.queue = queue.slice();
      state.index = typeof index === 'number' ? index : state.queue.findIndex(sameSong(song));
      if (state.index < 0) state.index = 0;
      emit('queue', state.queue);
    } else {
      const i = state.queue.findIndex(sameSong(song));
      if (i >= 0) {
        state.index = i;
      } else {
        // 「立即播放」一首不在当前队列里的歌：追加到队列末尾并把下标指过去。
        // 原来只保留旧 index，下一首会跳回旧队列里的位置，听感上像乱跳。
        state.queue.push(song);
        state.index = state.queue.length - 1;
        emit('queue', state.queue);
      }
    }
    await load(song);
  }

  function toggle() {
    autoplaySuppressed = false;
    if (!state.current) return;
    if (audio.paused) {
      if (!audio.src && state.current) load(state.current);
      else audio.play().catch(() => {});
    } else {
      audio.pause();
    }
  }

  /**
   * 切换曲目。
   * auto=true 表示由「播放结束」事件触发；keepSuppressed 只给内部的
   * 自动跳过（取链失败）用：暂停状态下不要因为换了首歌就自己响。
   * 手动按「下一首 / 上一首」必须出声，不能被 autoplaySuppressed 沾上。
   */
  function next(auto = false, keepSuppressed = false) {
    if (!state.queue.length) return;
    if (auto && state.mode === 'one') {
      audio.currentTime = 0;
      audio.play().catch(() => {});
      return;
    }
    const i = nextIndex(1);
    if (i < 0) { // 顺序播放到底
      audio.pause();
      emit('ended-all');
      return;
    }
    state.index = i;
    load(state.queue[i], keepSuppressed ? !autoplaySuppressed : true);
  }

  function prev() {
    if (!state.queue.length) return;
    if (audio.currentTime > 3) { audio.currentTime = 0; return; }
    const i = nextIndex(-1);
    if (i < 0) { audio.currentTime = 0; return; }
    state.index = i;
    // 手动上一首一定出声（与 next 保持一致）
    load(state.queue[i], true);
  }

  function seek(sec) {
    if (!audio.duration) return;
    audio.currentTime = Math.max(0, Math.min(sec, audio.duration));
  }

  function stop() {
    // 作废在途取链：否则 stop 之后 URL 才回来，仍会写 src 开播
    loadSeq++;
    state.loading = false;
    try {
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
    } catch (_) {}
    state.current = null;
    state.urlInfo = null;
    state.index = -1;
    state.randHistory = [];
    state.randForward = [];
    emit('song', null);
    emit('stop');
  }

  function setQuality(q) {
    if (state.quality === q) return;
    state.quality = q;
    emit('quality', q);
    // 有当前曲目就重新取链：暂停时也要换（否则用户改完音质要手动点播才生效）
    if (state.current) {
      const wasPaused = audio.paused;
      const t = audio.currentTime;
      const seq0 = getLoadSeq();
      load(state.current, !wasPaused).then(() => {
        // load 会被后续切歌/再次改音质取代：只有「这次 load」仍是最新时才恢复进度，
        // 否则会把上一首的 2:30 写进新歌，导致从接近结尾处开始播。
        if (getLoadSeq() !== seq0 + 1) return;
        try { audio.currentTime = t; } catch (_) {}
      }).catch(() => {});
    }
  }

  function setMode(m) {
    state.mode = m;
    // 切模式后旧的下标历史不再可信（尤其从随机切走再切回）
    state.randHistory = [];
    state.randForward = [];
    emit('mode', m);
  }

  /* ---------------- 音频事件 ---------------- */

  audio.addEventListener('timeupdate', () => {
    emit('time', { current: audio.currentTime, duration: audio.duration || 0 });
  });
  audio.addEventListener('durationchange', () => {
    emit('time', { current: audio.currentTime, duration: audio.duration || 0 });
  });
  audio.addEventListener('play', () => emit('state', { playing: true }));
  audio.addEventListener('pause', () => emit('state', { playing: false }));
  audio.addEventListener('waiting', () => emit('buffering', true));
  audio.addEventListener('playing', () => {
    // 只有真的出声才算成功：取链成功但链接失效时，计数要能继续累加
    state.failStreak = 0;
    // 重取链次数也要复位，否则同一首歌第二次链接失效时不再重试、直接跳过
    state.recoverTries = 0;
    emit('buffering', false);
  });
  audio.addEventListener('ended', () => next(true));
  /*
   * 上游音源给的 CDN 链接偶发失效（防盗链 / 过期），表现为 MEDIA_ERR_SRC_NOT_SUPPORTED。
   * 原来只弹提示就卡住；现在自动重取链一次，仍失败则跳下一首，保证播放不中断。
   */
  audio.addEventListener('error', () => {
    if (!audio.src || !state.current) return;
    // 本地文件损坏不该去请求 CDN：既没有意义，还会发出 source=local 的无效请求
    if (state.current.local) {
      emit('error', '本地文件无法播放，可能已损坏或被移动');
      return;
    }
    if (state.recoverTries < 1) {
      state.recoverTries += 1;
      emit('notice', { type: '', text: '链接失效，正在重新获取…' });
      const song = state.current;
      const t = audio.currentTime;
      const retrySeq = loadSeq;
      setTimeout(() => {
        // 300ms 内用户可能已经切歌：只有仍是同一首且没有新的 load 时才重试，
        // 否则会把刚切过去的歌劫持回上一首（表现为「点了新歌又跳回旧歌」）
        if (!state.current || songKeyOf(state.current) !== songKeyOf(song)) return;
        if (retrySeq !== loadSeq) return;
        const seq2 = getLoadSeq();
        // 沿用当前的「不自动出声」状态：暂停时删行触发的重试也不能自己开播
        load(song, !autoplaySuppressed).then(() => {
          if (getLoadSeq() !== seq2 + 1) return;
          try { if (t > 1) audio.currentTime = t; } catch (_) {}
        }).catch(() => {});
      }, 300);
      return;
    }
    state.recoverTries = 0;
    // 与「取链失败」共用连续失败计数：否则整队列链接全失效时会绕圈无限跳过
    state.failStreak += 1;
    if (state.failStreak >= 5) {
      state.failStreak = 0;
      audio.pause();
      emit('error', '连续多首无法播放，已停止自动跳过');
      emit('notice', { type: 'err', text: '连续多首无法播放，请检查网络或切换音源' });
      return;
    }
    if (state.queue.length > 1) {
      const skipSeq2 = loadSeq;
      setTimeout(() => {
        if (skipSeq2 !== loadSeq) return;
        // 顺序播放到底时 next() 会再弹「已播完」，这里先判一下避免两条提示同时出现
        if (nextIndex(1, true) < 0) { audio.pause(); emit('ended-all'); return; }
        emit('notice', { type: 'err', text: '该歌曲无法播放，已自动切到下一首' });
        next(false, true);
      }, 200);
    } else {
      emit('error', '音频加载失败，可能链接已失效');
    }
  });

  window.Player = {
    state,
    audio,
    on,
    emit,
    setQueue,
    addToQueue,
    removeFromQueue,
    removeFromQueueAt,
    clearQueue,
    playSong,
    toggle,
    invalidatePending,
    next,
    prev,
    seek,
    stop,
    setVolume,
    toggleMute,
    listDevices,
    setDevice,
    setRate,
    setPreservesPitch,
    getLoadSeq,
    setQuality,
    setMode,
    load,
    applyVolume,
    get playing() { return !audio.paused; },
    get time() { return audio.currentTime; },
    get duration() { return audio.duration || 0; },
  };
})();
