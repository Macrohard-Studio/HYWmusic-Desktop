/* ============================================================
   LRC 歌词解析
   ============================================================ */

(function () {
  const TIME_RE = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
  // 增强 LRC 的逐字标签 <00:12.50>，不剥离会当正文显示
  const ENH_TAG_RE = /<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>/g;

  /**
   * 解析 LRC 文本
   * 支持一行多时间标签：[00:12.00][01:20.00]歌词
   * @returns {{time:number, text:string}[]} 按时间升序
   */
  function parseLrc(raw) {
    if (!raw || typeof raw !== 'string') return [];
    const out = [];
    // 超长歌词（几万行）会把渲染进程卡死：解析与 innerHTML 都要有上限
    const MAX_LINES = 1200;
    const lines = raw.split(/\r?\n/);

    for (const line of lines.slice(0, MAX_LINES)) {
      const stamps = [];
      let m;
      TIME_RE.lastIndex = 0;
      while ((m = TIME_RE.exec(line)) !== null) {
        const min = parseInt(m[1], 10) || 0;
        const sec = parseInt(m[2], 10) || 0;
        let ms = 0;
        if (m[3]) {
          const frac = m[3];
          ms = frac.length === 1 ? parseInt(frac, 10) * 100
             : frac.length === 2 ? parseInt(frac, 10) * 10
             : parseInt(frac, 10);
        }
        stamps.push(min * 60 + sec + ms / 1000);
      }
      if (!stamps.length) continue;

      const text = line.replace(TIME_RE, '').replace(ENH_TAG_RE, '').trim();
      if (!text) continue;

      for (const t of stamps) out.push({ time: t, text });
    }

    out.sort((a, b) => a.time - b.time);
    return out;
  }

  /**
   * 合并原文与翻译（按时间就近匹配）
   */
  function mergeTranslation(main, trans) {
    if (!main.length || !trans.length) return main.map((l) => ({ ...l, trans: '' }));
    // 每条翻译只能用一次：两行共用 [00:10.00] 时，若都取最近的一条，
    // 第二条翻译永远显示不出来（两行都抢到第一条）。
    // 最常见的情况是原文/翻译行数完全一致：直接按下标一一对应，
    // 避免「时间最近」把下一行的翻译抢过来（翻译整体滞后时必现）。
    if (main.length === trans.length) {
      return main.map((line, i) => ({ ...line, trans: trans[i].text }));
    }
    // 行数不一致才退回单调匹配：只能往后取，取到就前进指针。
    let pi = 0;
    return main.map((line) => {
      let best = -1;
      let bestDiff = 0.6; // 允许 0.6s 误差
      for (let i = pi; i < trans.length; i++) {
        const d = Math.abs(trans[i].time - line.time);
        if (d < bestDiff) { bestDiff = d; best = i; }
        if (trans[i].time - line.time > 0.6) break; // 已超出窗口，后面只会更远
      }
      if (best < 0) return { ...line, trans: '' };
      pi = best + 1;
      return { ...line, trans: trans[best].text };
    });
  }

  /** 二分查找当前行索引 */
  function findIndex(lines, time) {
    if (!lines.length) return -1;
    let lo = 0;
    let hi = lines.length - 1;
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (lines[mid].time <= time + 0.05) { ans = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    if (ans < 0) return -1;
    // 二分只能落在「时间戳相同」这一组的最后一行，导致第一行永远不高亮；
    // 回退到组内第一行，让同一时刻的多行一起算作当前行。
    while (ans > 0 && Math.abs(lines[ans - 1].time - lines[ans].time) < 0.001) ans -= 1;
    return ans;
  }

  window.LRC = { parseLrc, mergeTranslation, findIndex };
})();
