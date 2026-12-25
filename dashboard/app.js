/* StockBook Dashboard
 * 資料：data/meta.json、market.json、wave.json、m/YYYYMM.json（由 build/build_data.py 產生）、
 *       summary.json（法人金額與融資融券官方合計，由 build/build_summary.py 產生）
 */
(function () {
  'use strict';

  const DATA = 'data/';
  const S = {};            // 全域資料
  const charts = {};       // echarts 實例
  const $ = (id) => document.getElementById(id);
  const WHO = { f: '外資', i: '投信', d: '自營', t: '三大合計', fi: '外資＋投信' };

  // ------------------------------------------------------------ 工具
  const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
  const isNum = (x) => x !== null && x !== undefined && !Number.isNaN(x);
  const fmtD = (d) => d ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}` : '';
  const fmtDs = (d) => `${d.slice(4, 6)}/${d.slice(6, 8)}`;
  const fmt = (x, n = 0) => isNum(x) ? x.toLocaleString('zh-TW', { minimumFractionDigits: n, maximumFractionDigits: n }) : '—';
  const sgn = (x, n = 0) => isNum(x) ? (x > 0 ? '+' : '') + fmt(x, n) : '—';
  const pct = (x, n = 2) => isNum(x) ? (x > 0 ? '+' : '') + (x * 100).toFixed(n) + '%' : '—';
  const cls = (x) => !isNum(x) || x === 0 ? '' : x > 0 ? 'up' : 'down';
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const nameOf = (c) => (S.meta.names[c] || [])[0] || '';
  const indOf = (c) => (S.meta.names[c] || [])[1] || '';
  const stkLink = (c) => `<a class="stk" href="#stock/${c}">${c} ${esc(nameOf(c))}</a>`;
  const sum = (a) => a.reduce((s, x) => s + (isNum(x) ? x : 0), 0);
  const mean = (a) => a.length ? a.reduce((s, x) => s + x, 0) / a.length : NaN;
  const median = (a) => { if (!a.length) return NaN; const b = [...a].sort((x, y) => x - y); const m = b.length >> 1; return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2; };

  async function getJSON(p) {
    const r = await fetch(DATA + p, { cache: 'no-cache' });
    if (!r.ok) throw new Error(`${p}: HTTP ${r.status}`);
    return r.json();
  }

  // ------------------------------------------------------------ 載入
  async function load() {
    const [meta, market, wave, sm] = await Promise.all([getJSON('meta.json'), getJSON('market.json'), getJSON('wave.json'),
      getJSON('summary.json').catch(() => null)]);  // 官方合計抓不到時，概況退回用個股估算
    S.sum = sm || { days: {} };
    S.meta = meta; S.market = market; S.wave = wave;
    S.dates = meta.dates; S.N = S.dates.length;
    S.idx = Object.fromEntries(S.dates.map((d, i) => [d, i]));
    let done = 0;
    const months = await Promise.all(meta.months.map(async (m) => {
      const j = await getJSON(`m/${m}.json`);
      $('loadingText').textContent = `載入資料中… ${++done}/${meta.months.length}`;
      return j;
    }));
    // 組成每檔連續陣列
    const N = S.N, st = {};
    for (const mo of months) {
      const base = S.idx[mo.dates[0]];
      for (const [c, arr] of Object.entries(mo.s)) {
        let o = st[c];
        if (!o) {
          o = st[c] = { c: new Float64Array(N).fill(NaN), f: new Float64Array(N).fill(NaN), i: new Float64Array(N).fill(NaN), d: new Float64Array(N).fill(NaN) };
        }
        for (let k = 0; k < mo.dates.length; k++) {
          const j = base + k;
          if (arr[0][k] != null) o.c[j] = arr[0][k];
          if (arr[1][k] != null) { o.f[j] = arr[1][k]; o.i[j] = arr[2][k]; o.d[j] = arr[3][k]; }
        }
      }
    }
    for (const o of Object.values(st)) {
      o.t = new Float64Array(N);
      for (let j = 0; j < N; j++) o.t[j] = isNum(o.f[j]) ? o.f[j] + o.i[j] + o.d[j] : NaN;
      // 補值收盤價（停牌日沿用前值），回測用
      o.cf = new Float64Array(N); let last = NaN;
      for (let j = 0; j < N; j++) { if (isNum(o.c[j])) last = o.c[j]; o.cf[j] = last; }
    }
    S.st = st;
    S.codes = Object.keys(st).filter((c) => /^\d{4}$/.test(c));
    // 大盤：加權指數優先，否則 0050
    const tx = market.taiex.filter(isNum).length, e50 = market.etf0050.filter(isNum).length;
    S.benchName = tx >= e50 ? '加權指數' : '0050';
    const raw = tx >= e50 ? market.taiex : market.etf0050;
    S.bench = new Float64Array(N); let last = NaN;
    for (let j = 0; j < N; j++) { if (isNum(raw[j])) last = raw[j]; S.bench[j] = last; }
    // WaveScore：對應到 ≤ 該日的最近交易日
    S.waveByIdx = {};
    // 交易日本身的報告優先；週末／休市日的報告只在該交易日沒有報告時補上
    const wds = Object.keys(wave.days).sort();
    for (const d of wds) if (S.idx[d] !== undefined) S.waveByIdx[S.idx[d]] = wave.days[d];
    for (const d of wds) {
      if (S.idx[d] !== undefined) continue;
      let j = S.dates.findIndex((x) => x > d); j = j < 0 ? S.N - 1 : j - 1;
      if (j >= 0 && !S.waveByIdx[j]) S.waveByIdx[j] = wave.days[d];
    }
    // 最新有收盤價的交易日
    S.lastPx = S.N - 1;
    while (S.lastPx > 0 && !isNum(market.f[S.lastPx])) S.lastPx--;
  }

  // ------------------------------------------------------------ echarts 共用
  // 圖表容器尺寸一變就重畫（避免初始化時寬度為 0 而整張圖空白）
  const ro = window.ResizeObserver && window.echarts ? new ResizeObserver((es) => es.forEach((e) => {
    const c = echarts.getInstanceByDom(e.target);
    if (c && e.contentRect.width > 0) c.resize();
  })) : null;
  function chart(id) {
    if (!charts[id]) {
      charts[id] = echarts.init($(id), null, { renderer: 'canvas' });
      if (ro) ro.observe($(id));
    }
    return charts[id];
  }
  // 單張圖出錯時把錯誤顯示在圖的位置，不影響其他圖
  function safe(id, fn) {
    try { fn(); } catch (e) {
      console.error(id, e);
      const el = $(id);
      if (el) { const c = window.echarts && echarts.getInstanceByDom(el); if (c) c.dispose(); delete charts[id]; el.innerHTML = `<div class="empty">這張圖載入失敗：${esc(e.message)}</div>`; }
    }
  }
  function base() {
    const text = css('--sb-text'), text2 = css('--sb-text-2'), grid = css('--sb-grid'), border = css('--sb-border');
    return {
      text, text2, grid, border,
      textStyle: { fontFamily: css('--sb-font'), color: text2 },
      axisLine: { lineStyle: { color: border } },
      tooltip: {
        trigger: 'axis', confine: true,
        backgroundColor: css('--sb-surface'), borderColor: border, textStyle: { color: text, fontSize: 12.5 },
        axisPointer: { type: 'line', lineStyle: { color: text2, type: 'dashed' } },
      },
      legend: { textStyle: { color: text }, icon: 'roundRect', itemWidth: 12, itemHeight: 8, top: 0 },
    };
  }
  const xCat = (b, data, gridIndex = 0, show = true) => ({
    type: 'category', data, gridIndex, boundaryGap: true,
    axisLine: b.axisLine, axisTick: { show: false },
    axisLabel: { show, color: b.text2, hideOverlap: true },
  });
  const yVal = (b, gridIndex = 0, extra = {}) => Object.assign({
    type: 'value', gridIndex, scale: true,
    splitLine: { lineStyle: { color: b.grid } }, axisLabel: { color: b.text2 },
    nameTextStyle: { color: b.text2, align: 'left' },
  }, extra);
  const compact = (v) => Math.abs(v) >= 1e8 ? +(v / 1e8).toFixed(1) + '億' : Math.abs(v) >= 1e4 ? +(v / 1e4).toFixed(1) + '萬' : v;
  const rangeStart = (n, total) => (n && total > n ? (1 - n / total) * 100 : 0);
  const seriesColor = { f: () => css('--s-foreign'), i: () => css('--s-it'), d: () => css('--s-dealer') };

  // ------------------------------------------------------------ 表格
  function table(cols, rows, opts = {}) {
    if (!rows.length) return `<div class="empty">${opts.empty || '沒有資料'}</div>`;
    const th = cols.map((c, k) => `<th class="${c.l ? 'l' : ''} ${opts.sortable ? 'sortable' : ''}" data-k="${k}">${c.h}</th>`).join('');
    const tr = rows.map((r) => '<tr>' + cols.map((c) => {
      const v = c.v(r);
      return `<td class="${c.l ? 'l' : ''} ${c.cls ? c.cls(r) : ''}">${v}</td>`;
    }).join('') + '</tr>').join('');
    return `<table><thead><tr>${th}</tr></thead><tbody>${tr}</tbody></table>`;
  }

  // ------------------------------------------------------------ 共用計算
  // 某檔在 j 日往前 n 日的累計值
  function win(arr, j, n) { let s = 0, any = false; for (let k = Math.max(0, j - n + 1); k <= j; k++) if (isNum(arr[k])) { s += arr[k]; any = true; } return any ? s : NaN; }
  function streakAt(arr, j) { let k = 0; while (j - k >= 0 && arr[j - k] > 0) k++; return k; }
  function ret(o, j, n) { const a = o.cf[j - n], b = o.cf[j]; return j - n >= 0 && a > 0 && b > 0 ? b / a - 1 : NaN; }
  // 金額（億元）：張 × 1000 × 收盤 / 1e8
  const amt = (lots, px) => isNum(lots) && px > 0 ? lots * px / 1e5 : NaN;

  // ================================================================ 市場總覽
  const ov = { n: 66, indN: 5, who: 'f', days: 1, streakWho: 'i', mk: 'all' };

  // 每日序列：官方合計（summary.json）優先；沒有官方數字的日子用「買賣超股數 × 收盤價」估算
  // mk：all 上市＋上櫃、tw 上市、otc 上櫃。單位：億元，融券為張
  function marketSeries(mk) {
    const m = S.market, sd = S.sum.days, parts = mk === 'all' ? ['tw', 'otc'] : [mk];
    // 個股資料混有少數休市日；官方合計涵蓋的期間內，以官方有資料的日子為準
    const off = Object.keys(sd).sort(), lo = off[0], hi = off[off.length - 1];
    const dates = [...new Set([...S.dates.slice(0, S.lastPx + 1).filter((d) => !off.length || d < lo || d > hi), ...off])].sort();
    const r = { dates, idx: [], chg: [], turn: [], f: [], i: [], d: [], t: [], a: [], ac: [], m: [], s: [], sc: [], est: [] };
    // 所選市場都公布了才加總，避免只有上市就當成全市場
    const add = (o, get) => o && parts.every((p) => o[p]) ? parts.reduce((s, p) => s + get(o[p]), 0) : null;
    for (const d of dates) {
      const x = sd[d] || {}, k = S.idx[d], ix = x.idx || [];
      r.idx.push(ix[0] ?? (k !== undefined ? m.taiex[k] : null));
      r.chg.push(ix[1] ?? null); r.turn.push(ix[2] ?? null);
      const est = mk === 'all' && k !== undefined && !(x.inst && parts.every((p) => x.inst[p]));
      for (const w of ['f', 'i', 'd']) r[w].push(est ? m[w][k] : add(x.inst, (v) => v[w][0] - v[w][1]));
      const n = r.f.length - 1;
      r.t.push(isNum(r.f[n]) ? r.f[n] + r.i[n] + r.d[n] : null);
      r.est.push(est && isNum(r.f[n]));
      r.a.push(add(x.mg, (v) => v.a[0])); r.ac.push(add(x.mg, (v) => v.a[1]));
      r.m.push(add(x.mg, (v) => v.m[0]));
      r.s.push(add(x.mg, (v) => v.s[0])); r.sc.push(add(x.mg, (v) => v.s[1]));
    }
    return r;
  }
  const lastNum = (a) => { let j = a.length - 1; while (j >= 0 && !isNum(a[j])) j--; return j; };
  const kpiHtml = (k) => k.map((x) => `<div class="kpi"><div class="k">${x.k}</div><div class="v ${x.c}">${x.v}</div><div class="s">${x.s}</div></div>`).join('');

  function renderOverview() {
    const pj = S.lastPx;
    document.querySelectorAll('#tab-overview .px-date').forEach((el) => { el.textContent = `資料日 ${fmtDs(S.dates[pj])}`; });
    renderSummary();
    safe('chInd', renderInd);
    safe('rankBuy', renderRank); safe('streakTbl', renderStreak); safe('waveTbl', renderWaveLatest);
  }

  // 最上方的概況與大盤圖；切換上市／上櫃時只重畫這些
  function renderSummary() {
    const m = S.market, r = ov.r = marketSeries(ov.mk), j = lastNum(r.t);
    const where = { all: '上市＋上櫃', tw: '上市', otc: '上櫃' }[ov.mk];
    $('ovDate').textContent = fmtD(r.dates[lastNum(r.idx)]);
    $('sumInstDate').textContent = j >= 0 ? `資料日 ${fmtD(r.dates[j])}${r.est[j] ? '（估算）' : ''}` : '';
    const who = (w, name) => ({ k: name, v: sgn(r[w][j], 1) + ' 億', c: cls(r[w][j]), s: `5 日 ${sgn(win(r[w], j, 5), 1)} 億` });
    const k = [who('f', '外資買賣超'), who('i', '投信買賣超'), who('d', '自營商買賣超'),
      Object.assign(who('t', '三大法人合計'), { s: `20 日 ${sgn(win(r.t, j, 20), 0)} 億` })];
    const q = lastNum(r.idx);
    if (q >= 0) {
      const chg = isNum(r.chg[q]) ? r.chg[q] : r.idx[q] - r.idx[q - 1];
      k.unshift({ k: `加權指數 ${fmtDs(r.dates[q])}`, v: fmt(r.idx[q], 2), c: cls(chg),
        s: isNum(chg) ? `${sgn(chg, 2)}（${pct(chg / (r.idx[q] - chg))}）${isNum(r.turn[q]) ? ` · 成交 ${fmt(r.turn[q])} 億` : ''}` : '' });
    }
    if (isNum(m.adv[S.lastPx])) k.push({ k: `上漲／下跌家數 ${fmtDs(S.dates[S.lastPx])}`, v: `<span class="up">${m.adv[S.lastPx]}</span><span class="muted">/</span><span class="down">${m.dec[S.lastPx]}</span>`, c: '', s: '上市＋上櫃' });
    $('ovKpis').innerHTML = kpiHtml(k);

    const g = lastNum(r.a);
    $('sumMargin').hidden = $('mgCharts').hidden = g < 0;
    if (g >= 0) {
      const late = j > g ? `；${fmtDs(r.dates[j])} 的晚上公布後更新` : '';
      $('sumMgDate').textContent = `資料日 ${fmtD(r.dates[g])}${late}`;
      const ratio = (n) => r.s[n] / r.m[n];
      const prev = g > 0 && isNum(r.m[g - 1]) ? ratio(g) - ratio(g - 1) : NaN;
      $('mgKpis').innerHTML = kpiHtml([
        { k: '融資餘額', v: fmt(r.a[g], 1) + ' 億', c: '', s: `${fmt(r.m[g] / 1e4, 1)} 萬張` },
        { k: '融資增減', v: sgn(r.ac[g], 1) + ' 億', c: cls(r.ac[g]), s: `5 日 ${sgn(win(r.ac, g, 5), 1)} 億` },
        { k: '融券餘額', v: fmt(r.s[g] / 1e4, 2) + ' 萬張', c: '', s: where },
        { k: '融券增減', v: sgn(r.sc[g]) + ' 張', c: cls(r.sc[g]), s: `5 日 ${sgn(win(r.sc, g, 5))} 張` },
        { k: '券資比', v: (ratio(g) * 100).toFixed(2) + '%', c: '', s: isNum(prev) ? `前日 ${(ratio(g - 1) * 100).toFixed(2)}%` : '融券餘額 ÷ 融資餘額（張）' },
      ]);
    }
    renderFlowCharts();
  }

  function renderFlowCharts() {
    const est = ov.r.est.filter(Boolean).length;
    $('flowNote').textContent = `單位：億元，官方公布金額（${{ all: '上市＋上櫃', tw: '上市', otc: '上櫃' }[ov.mk]}）${est ? `；其中 ${est} 天以買賣超股數 × 收盤價估算` : ''}`;
    safe('chMarket', renderMarketChart); safe('chCum', renderCum);
    if (!$('mgCharts').hidden) {
      safe('chMargin', () => renderBalance('chMargin', '融資', 'a', 'ac', 1, 1, '億'));
      safe('chShort', () => renderBalance('chShort', '融券', 's', 'sc', 1e4, 2, '萬張'));
    }
  }

  // 上：餘額線；下：每日增減
  function renderBalance(id, name, bal, chg, unit, nd, u) {
    const b = base(), r = ov.r, N = lastNum(r[bal]) + 1, s = ov.n ? Math.max(0, N - ov.n) : 0;
    const v = (a) => a.slice(s, N).map((x) => isNum(x) ? +(x / unit).toFixed(nd + 1) : null);
    const x = r.dates.slice(s, N).map(fmtD), color = css('--sb-accent');
    chart(id).setOption({
      textStyle: b.textStyle,
      tooltip: Object.assign(b.tooltip, { valueFormatter: (y) => isNum(y) ? `${fmt(y, nd)} ${u}` : '—' }),
      axisPointer: { link: [{ xAxisIndex: 'all' }] },
      grid: [{ left: 56, right: 16, top: 28, height: '42%' }, { left: 56, right: 16, top: '66%', bottom: 28 }],
      xAxis: [xCat(b, x, 0, false), xCat(b, x, 1)],
      yAxis: [yVal(b, 0, { name: '餘額', splitNumber: 3 }), yVal(b, 1, { scale: false, name: '增減', splitNumber: 2 })],
      series: [
        { name: `${name}餘額`, type: 'line', data: v(r[bal]), showSymbol: false, connectNulls: true, lineStyle: { width: 2, color }, itemStyle: { color } },
        { name: `${name}增減`, type: 'bar', xAxisIndex: 1, yAxisIndex: 1, barMaxWidth: 14, itemStyle: { color: (p) => p.value >= 0 ? css('--sb-up') : css('--sb-down') }, data: v(r[chg]) },
      ],
    }, true);
  }

  function renderMarketChart() {
    const b = base(), m = ov.r, N = Math.max(lastNum(m.t), lastNum(m.idx)) + 1;
    const x = m.dates.slice(0, N).map(fmtD);
    const bar = (k, name) => ({
      name, type: 'bar', stack: 'flow', xAxisIndex: 1, yAxisIndex: 1, data: m[k].slice(0, N),
      itemStyle: { color: seriesColor[k](), borderColor: css('--sb-surface'), borderWidth: 0.5 }, barMaxWidth: 14, emphasis: { focus: 'series' },
    });
    chart('chMarket').setOption({
      textStyle: b.textStyle,
      tooltip: Object.assign(b.tooltip, { valueFormatter: (v) => isNum(v) ? fmt(v, 2) : '—' }),
      axisPointer: { link: [{ xAxisIndex: 'all' }] },
      legend: Object.assign(b.legend, { data: ['外資', '投信', '自營'], right: 8 }),
      grid: [{ left: 56, right: 16, top: 30, height: '30%' }, { left: 56, right: 16, top: '46%', bottom: 56 }],
      xAxis: [xCat(b, x, 0, false), xCat(b, x, 1)],
      yAxis: [yVal(b, 0, { name: '加權指數', splitNumber: 3 }), yVal(b, 1, { scale: false, name: '億元' })],
      dataZoom: [{ type: 'inside', xAxisIndex: [0, 1], start: rangeStart(ov.n, N), end: 100 },
                 { type: 'slider', xAxisIndex: [0, 1], start: rangeStart(ov.n, N), end: 100, height: 18, bottom: 8, borderColor: b.border, textStyle: { color: b.text2 } }],
      series: [
        { name: '加權指數', type: 'line', data: m.idx.slice(0, N), showSymbol: false, lineStyle: { width: 2, color: b.text }, itemStyle: { color: b.text }, connectNulls: true },
        bar('f', '外資'), bar('i', '投信'), bar('d', '自營'),
      ],
    }, true);
  }

  function renderCum() {
    const b = base(), m = ov.r, N = lastNum(m.t) + 1;
    const s = ov.n ? Math.max(0, N - ov.n) : 0;
    const cum = (a) => { let t = 0; return a.slice(s, N).map((v) => (t += isNum(v) ? v : 0, +t.toFixed(2))); };
    const line = (k, name) => ({ name, type: 'line', data: cum(m[k]), showSymbol: false, lineStyle: { width: 2, color: seriesColor[k]() }, itemStyle: { color: seriesColor[k]() },
      endLabel: { show: true, formatter: '{a}', color: b.text, fontSize: 12 } });
    chart('chCum').setOption({
      textStyle: b.textStyle, tooltip: Object.assign(b.tooltip, { valueFormatter: (v) => fmt(v, 1) + ' 億' }),
      legend: b.legend, grid: { left: 56, right: 48, top: 30, bottom: 28 },
      xAxis: xCat(b, m.dates.slice(s, N).map(fmtD)),
      yAxis: yVal(b, 0, { scale: false }),
      series: [line('f', '外資'), line('i', '投信'), line('d', '自營')],
    }, true);
  }

  function renderInd() {
    const b = base(), j = S.lastPx, n = ov.indN, agg = {};
    for (const c of S.codes) {
      const o = S.st[c], ind = indOf(c);
      if (!ind || ind === '未知' || ind === 'nan') continue;
      let s = 0;
      for (let k = Math.max(0, j - n + 1); k <= j; k++) { const a = amt(o.t[k], o.cf[k]); if (isNum(a)) s += a; }
      agg[ind] = (agg[ind] || 0) + s;
    }
    const all = Object.entries(agg).sort((a, b2) => b2[1] - a[1]);
    const top = all.slice(0, 8), bot = all.slice(-8).filter((x) => !top.includes(x));
    const rows = [...top, ...bot].sort((a, b2) => a[1] - b2[1]);
    chart('chInd').setOption({
      textStyle: b.textStyle,
      tooltip: Object.assign(b.tooltip, { axisPointer: { type: 'shadow' }, valueFormatter: (v) => sgn(v, 1) + ' 億' }),
      grid: { left: 96, right: 36, top: 8, bottom: 24 },
      xAxis: yVal(b, 0, { scale: false }),
      yAxis: { type: 'category', data: rows.map((r) => r[0]), axisLabel: { color: b.text }, axisTick: { show: false }, axisLine: b.axisLine },
      series: [{ type: 'bar', name: '三大法人', barMaxWidth: 14, data: rows.map((r) => ({ value: +r[1].toFixed(2), itemStyle: { color: r[1] >= 0 ? css('--sb-up') : css('--sb-down'), borderRadius: r[1] >= 0 ? [0, 4, 4, 0] : [4, 0, 0, 4] } })) }],
    }, true);
  }

  function renderRank() {
    const j = S.lastPx, n = ov.days, who = ov.who, list = [];
    for (const c of S.codes) {
      const o = S.st[c]; let lots = 0, a = 0, any = false;
      for (let k = Math.max(0, j - n + 1); k <= j; k++) { if (isNum(o[who][k])) { any = true; lots += o[who][k]; const x = amt(o[who][k], o.cf[k]); if (isNum(x)) a += x; } }
      if (any) list.push({ c, lots, a, px: o.cf[j], r: ret(o, j, n) });
    }
    const cols = [
      { h: '股票', l: true, v: (r) => stkLink(r.c) },
      { h: '金額(億)', v: (r) => sgn(r.a, 2), cls: (r) => cls(r.a) },
      { h: '張數', v: (r) => sgn(r.lots) },
      { h: '收盤', v: (r) => fmt(r.px, 2) },
      { h: n === 1 ? '漲跌' : `${n}日漲跌`, v: (r) => pct(r.r), cls: (r) => cls(r.r) },
    ];
    list.sort((x, y) => y.a - x.a);
    $('rankBuy').innerHTML = table(cols, list.slice(0, 15));
    $('rankSell').innerHTML = table(cols, list.slice(-15).reverse());
  }

  function renderStreak() {
    const j = S.lastPx, who = ov.streakWho, list = [];
    for (const c of S.codes) {
      const o = S.st[c], k = streakAt(o[who], j);
      if (k >= 3) list.push({ c, k, lots: win(o[who], j, k), a: (() => { let s = 0; for (let q = j - k + 1; q <= j; q++) { const x = amt(o[who][q], o.cf[q]); if (isNum(x)) s += x; } return s; })(), r: ret(o, j, k) });
    }
    list.sort((x, y) => y.k - x.k || y.a - x.a);
    $('streakTbl').innerHTML = table([
      { h: '股票', l: true, v: (r) => stkLink(r.c) },
      { h: '連買天數', v: (r) => `<b>${r.k}</b>` },
      { h: '累計(億)', v: (r) => sgn(r.a, 2), cls: (r) => cls(r.a) },
      { h: '期間漲跌', v: (r) => pct(r.r), cls: (r) => cls(r.r) },
    ], list.slice(0, 15), { empty: '目前沒有連買 3 天以上的股票' });
  }

  // 各報告最新一期點名（picks_hist.json + picks_v2.json；還沒載入時先顯示 WaveScore）
  function latestByReport() {
    const out = {};
    if (S.ph) {
      const reps = S.ph.reports;
      for (const [c, list] of Object.entries(S.ph.by_code)) {
        for (const [ri, d, si, rk] of list) {
          const rid = reps[ri][0];
          const cur = out[rid] || (out[rid] = { d: '', rows: [] });
          if (d > cur.d) { cur.d = d; cur.rows = []; }
          if (d === cur.d) cur.rows.push({ c, sub: S.ph.subs[si] || '', rk });
        }
      }
    } else {
      const ds = Object.keys(S.wave.days).sort(), d = ds[ds.length - 1];
      if (d) out.wave = { d, rows: S.wave.days[d].map((r) => ({ c: r[0], sub: r[3] || '', rk: r[1] })) };
    }
    if (S.v2 && Array.isArray(S.v2.today)) {
      const mainH = String((S.v2.meta && S.v2.meta.main) || 20);
      out.v2 = { d: (S.v2.meta && S.v2.meta.price_to) || '', rows: S.v2.today.map((t, i) => ({ c: t.c, sub: t.score && t.score[mainH] != null ? `分數 ${t.score[mainH]}` : '', rk: i + 1 })) };
    }
    for (const v of Object.values(out)) v.rows.sort((x, y) => (x.rk ?? 999) - (y.rk ?? 999));
    return out;
  }
  function renderWaveLatest() {
    if (!S.ph) ensureStockExtras();
    const L = latestByReport(), who = ov.latestWho || '';
    const order = ['stealth', 'flows', 'broker', 'reco', 'wave', 'v2'].filter((r) => L[r]);
    const ids = who ? order.filter((r) => r === who) : order;
    const rows = [];
    for (const rid of ids) for (const r of L[rid].rows.slice(0, who ? 30 : 5)) rows.push({ rid, d: L[rid].d, ...r });
    $('waveDate').textContent = who
      ? (L[who] ? `${LANE_SHORT[who]} · 資料日 ${fmtD(L[who].d)} · 共 ${L[who].rows.length} 檔` : '')
      : `每份報告最新一期的前 5 名 · ${order.map((r) => `${LANE_SHORT[r]} ${fmtDs(L[r].d)}`).join('、')}`;
    const j = S.lastPx;
    $('waveTbl').innerHTML = table([
      { h: '報告', l: true, v: (r) => `<span class="dot" style="background:var(--r-${r.rid})"></span>${esc(LANE_SHORT[r.rid])}` },
      { h: '#', v: (r) => r.rk ?? '' },
      { h: '股票', l: true, v: (r) => stkLink(r.c) },
      { h: '分類', l: true, v: (r) => esc(r.sub) },
      { h: '最新漲跌', v: (r) => S.st[r.c] ? pct(ret(S.st[r.c], j, 1)) : '—', cls: (r) => S.st[r.c] ? cls(ret(S.st[r.c], j, 1)) : '' },
    ], rows, { empty: S.ph ? '沒有報告資料' : '載入報告資料中…' });
  }

  // ================================================================ 個股
  const stS = { code: '2330', n: 132 };

  // 各報告的點名紀錄（picks_hist.json）與 v2 今日名單（picks_v2.json），進個股頁時才載入
  const LANE_SHORT = { stealth: '法人偷偷買', flows: '法人進出 T86', broker: '券商分點', reco: '綜合推薦', wave: 'WaveScore', v2: 'v2 新版算法' };
  function ensureStockExtras() {
    if (S.phLoading) return;
    S.phLoading = true;
    Promise.all([
      getJSON('picks_hist.json').catch(() => null),
      S.v2 ? Promise.resolve(S.v2) : getJSON('picks_v2.json').catch(() => null),
    ]).then(([ph, v2]) => {
      S.ph = ph || { reports: [], subs: [], by_code: {} };
      if (v2) S.v2 = v2;
      if (current === 'stock') renderStock();
      if (current === 'overview') safe('waveTbl', renderWaveLatest);
      fillBtReports();
      if (current === 'backtest' && bt.ran) runBacktest();
    });
  }
  // 日期 → 交易日序號（非交易日對到之前最近的交易日）
  function idxOnOrBefore(d) {
    if (S.idx[d] !== undefined) return S.idx[d];
    let lo = 0, hi = S.N - 1, r = -1;
    while (lo <= hi) { const m = (lo + hi) >> 1; if (S.dates[m] <= d) { r = m; lo = m + 1; } else hi = m - 1; }
    return r;
  }
  function stockPicks(c) {
    const out = [];
    if (S.ph) {
      const reps = S.ph.reports;
      for (const [ri, d, si, rk] of (S.ph.by_code[c] || [])) {
        const k = idxOnOrBefore(d); if (k < 0) continue;
        out.push({ k, d, rid: reps[ri][0], rname: reps[ri][1], sub: S.ph.subs[si] || '', rk });
      }
    } else {
      // 還沒載入時先用 WaveScore
      for (const [k, rows] of Object.entries(S.waveByIdx)) {
        const r = rows.find((x) => x[0] === c);
        if (r) out.push({ k: Number(k), d: S.dates[k], rid: 'wave', rname: 'WaveScore 智能解說', sub: r[1] <= 10 ? '前 10 名' : '11–30 名', rk: r[1] });
      }
    }
    if (S.v2 && Array.isArray(S.v2.today)) {
      const i = S.v2.today.findIndex((x) => x.c === c);
      if (i >= 0) {
        const t = S.v2.today[i], d = (S.v2.meta && S.v2.meta.price_to) || S.dates[S.N - 1];
        const sc = t.score ? t.score[String((S.v2.meta && S.v2.meta.main) || 20)] : null;
        out.push({ k: idxOnOrBefore(d), d, rid: 'v2', rname: 'v2 新版算法', sub: `今日名單${sc != null ? `（分數 ${sc}）` : ''}`, rk: i + 1 });
      }
    }
    return out.sort((x, y) => x.k - y.k || x.rid.localeCompare(y.rid));
  }

  // 大戶持股與季財報（data/fund/，依代號第一碼分檔），看到那一檔才載入
  const fund = {};
  function loadFund(c) {
    const k = c[0];
    if (!fund.meta) fund.meta = getJSON('fund/meta.json').catch(() => null);
    if (!fund[k]) fund[k] = getJSON(`fund/${k}.json`).catch(() => null);
    return Promise.all([fund.meta, fund[k]]);
  }
  async function renderFund(c) {
    const [M, part] = await loadFund(c);
    if (stS.code !== c) return;   // 載入期間已經換看別檔
    const x = (part && part[c]) || { h: [], q: [] };
    const p1 = (v, n = 1) => isNum(v) ? v.toFixed(n) + '%' : '—';
    const pp = (v) => isNum(v) ? `${v > 0 ? '+' : ''}${v.toFixed(2)} 個百分點` : '';

    // 大戶持股：[週, 千張%, 400 張以上%, 10 張以下%, 千張人數, 股東數]
    const h = x.h, L = h[h.length - 1], P = h[h.length - 2];
    $('stHoldNote').textContent = L ? `資料日 ${fmtD(M.weeks[L[0]])} · 每週更新` : '';
    const d = (i) => P && isNum(L[i]) && isNum(P[i]) ? L[i] - P[i] : NaN;
    $('stHoldKpis').innerHTML = L ? [
      { k: '超過 1,000 張', v: p1(L[1], 2), s: P ? `較前週 ${pp(d(1))}` : `${fmt(L[4])} 人` },
      { k: '超過 400 張', v: p1(L[2], 2), s: P ? `較前週 ${pp(d(2))}` : '' },
      { k: '10 張以下', v: p1(L[3], 2), s: P ? `較前週 ${pp(d(3))}` : '' },
      { k: '股東人數', v: fmt(L[5]), s: P ? `較前週 ${sgn(d(5))}` : '' },
    ].map((q) => `<div class="kpi"><div class="k">${q.k}</div><div class="v">${q.v}</div><div class="s">${q.s}</div></div>`).join('') : '<div class="empty">沒有這檔的大戶持股資料</div>';
    $('stHoldFoot').textContent = !L ? '' : '各級距持股占集保庫存的比例。' + (h.length < 2 ? '來源只提供最新一週，第二週起會顯示變化與走勢圖。' : '');
    $('chHold').hidden = h.length < 2;
    if (h.length >= 2) safe('chHold', () => {
      const b = base(), ln = (name, i, color) => ({ name, type: 'line', data: h.map((r) => r[i]), symbolSize: 6, showSymbol: h.length < 15, lineStyle: { width: 2, color }, itemStyle: { color } });
      chart('chHold').setOption({
        textStyle: b.textStyle, legend: b.legend, grid: { left: 48, right: 16, top: 34, bottom: 28 },
        tooltip: Object.assign(b.tooltip, { valueFormatter: (v) => p1(v, 2) }),
        xAxis: xCat(b, h.map((r) => fmtD(M.weeks[r[0]]))),
        yAxis: yVal(b, 0, { axisLabel: { color: b.text2, formatter: '{value}%' } }),
        series: [ln('超過 1,000 張', 1, css('--s-foreign')), ln('超過 400 張', 2, css('--s-it')), ln('10 張以下', 3, css('--s-bench'))],
      }, true);
      chart('chHold').resize();
    });

    // 季財報：[季, 營收, 營收年增, 毛利率, 營益率, 淨利, 淨利年增, EPS]
    const g = (v) => isNum(v) ? `${v > 0 ? '+' : ''}${v.toFixed(1)}%` : '—';
    $('stFinNote').textContent = x.q.length ? '單季，金額單位：億元' : '';
    $('stFin').innerHTML = table([
      { h: '季別', l: true, v: (r) => M.quarters[r[0]] },
      { h: '營收', v: (r) => fmt(r[1], 1) },
      { h: '年增', v: (r) => g(r[2]), cls: (r) => cls(r[2]) },
      { h: '毛利率', v: (r) => p1(r[3]) },
      { h: '營益率', v: (r) => p1(r[4]) },
      { h: '淨利', v: (r) => fmt(r[5], 1), cls: (r) => r[5] < 0 ? 'down' : '' },
      { h: '年增', v: (r) => g(r[6]), cls: (r) => cls(r[6]) },
      { h: 'EPS', v: (r) => fmt(r[7], 2), cls: (r) => r[7] < 0 ? 'down' : '' },
    ], x.q.slice().reverse(), { empty: '沒有這檔的季財報資料' });
  }

  async function renderStockLabels(c) {
    const lab = await loadLabels();
    if (c !== stS.code) return;
    const own = Object.entries(LABELS).filter(([k]) => lab?.s[c]?.[k]);
    $('stLabels').hidden = !own.length;
    $('stLabels').innerHTML = own.map(([k, L]) => `<div><span class="rtag">${L.n}</span> ${esc(L.t(lab.s[c][k]))} <span class="muted small">${fmtD(lab.meta.asof[k])}</span></div>`).join('');
  }
  function renderStock(code) {
    if (code) stS.code = code;
    if (!S.ph) ensureStockExtras();
    const c = stS.code, o = S.st[c];
    $('stInput').value = c;
    if (!o) { $('stTitle').textContent = `找不到 ${c}`; $('stKpis').innerHTML = ''; return; }
    $('stTitle').innerHTML = `${c} ${esc(nameOf(c))} <span class="muted">${esc(indOf(c))} · ${esc((S.meta.names[c] || [])[2] || '')}</span>`;
    let j = S.N - 1; while (j > 0 && !isNum(o.c[j])) j--;
    const picks = stockPicks(c);
    const recent = picks.filter((p) => p.k > j - 20);
    const last = picks[picks.length - 1];
    const kp = [
      { k: `收盤 ${fmtDs(S.dates[j])}`, v: fmt(o.c[j], 2), c: cls(ret(o, j, 1)), s: `${pct(ret(o, j, 1))}` },
      { k: '5 日／20 日漲跌', v: pct(ret(o, j, 5), 1), c: cls(ret(o, j, 5)), s: `20 日 ${pct(ret(o, j, 20), 1)}` },
      { k: '60 日漲跌', v: pct(ret(o, j, 60), 1), c: cls(ret(o, j, 60)), s: '' },
      { k: '外資 5 日（張）', v: sgn(win(o.f, j, 5)), c: cls(win(o.f, j, 5)), s: `20 日 ${sgn(win(o.f, j, 20))}；連買 ${streakAt(o.f, j)} 天` },
      { k: '投信 5 日（張）', v: sgn(win(o.i, j, 5)), c: cls(win(o.i, j, 5)), s: `20 日 ${sgn(win(o.i, j, 20))}；連買 ${streakAt(o.i, j)} 天` },
      { k: '報告點名（近 20 日）', v: `${recent.length} 次`, c: '', s: last ? `最近 ${fmtD(last.d)} ${esc(LANE_SHORT[last.rid] || last.rname)}` : '期間內沒有報告點名' },
    ];
    $('stKpis').innerHTML = kp.map((x) => `<div class="kpi"><div class="k">${x.k}</div><div class="v ${x.c}">${x.v}</div><div class="s">${x.s}</div></div>`).join('');

    renderFund(c); renderStockFactors(c); renderStockLabels(c);

    // 圖：股價／各報告點名時間軸／每日買賣超／累積買賣超
    const b = base(), x = S.dates.map(fmtD);
    const close = Array.from(o.c, (v) => isNum(v) ? v : null);
    const ma = (n) => close.map((_, k) => { if (k < n - 1) return null; let s = 0, m = 0; for (let q = k - n + 1; q <= k; q++) if (close[q] != null) { s += close[q]; m++; } return m ? +(s / m).toFixed(2) : null; });
    const cum = (a) => { let t = 0; return Array.from(a, (v) => (t += isNum(v) ? v : 0)); };
    const bar = (k, name) => ({ name, type: 'bar', stack: 'f', xAxisIndex: 2, yAxisIndex: 2, data: Array.from(o[k], (v) => isNum(v) ? v : null), itemStyle: { color: seriesColor[k]() }, barMaxWidth: 10 });
    const line = (k, name) => ({ name, type: 'line', xAxisIndex: 3, yAxisIndex: 3, data: cum(o[k]), showSymbol: false, lineStyle: { width: 2, color: seriesColor[k]() }, itemStyle: { color: seriesColor[k]() } });
    const laneIds = (S.ph && S.ph.reports.length ? S.ph.reports.map((r) => r[0]) : ['wave']).concat(S.v2 ? ['v2'] : []);
    const lanes = laneIds.map((r) => LANE_SHORT[r] || r);
    // 每份報告一個顏色；同一份報告在股價線與時間軸用同一個圖例名稱，點圖例可一起開關
    const laneColor = (r) => css('--r-' + r) || css('--sb-up');
    const pickLabel = (p) => `${esc(p.rname)}${p.sub ? '・' + esc(p.sub) : ''}${p.rk ? ` 第 ${p.rk} 名` : ''}`;
    const pickSeries = [];
    laneIds.forEach((rid, li) => {
      const ps = picks.filter((p) => p.rid === rid);
      if (!ps.length) return;
      const name = lanes[li], color = laneColor(rid);
      const seen = new Set(), onPrice = [];
      for (const p of ps) if (!seen.has(p.k) && close[p.k] != null) { seen.add(p.k); onPrice.push({ value: [x[p.k], close[p.k]], n: ps.filter((q) => q.k === p.k) }); }
      pickSeries.push(
        { name, type: 'scatter', data: onPrice, symbol: 'circle', symbolSize: 7, symbolOffset: [0, 9 + li * 7], z: 5,
          itemStyle: { color, borderColor: css('--sb-surface'), borderWidth: 1 },
          tooltip: { trigger: 'item', formatter: (q) => `${q.value[0]}<br/>` + q.data.n.map(pickLabel).join('<br/>') } },
        { name, type: 'scatter', xAxisIndex: 1, yAxisIndex: 1, data: ps.map((p) => ({ value: [x[p.k], name], p })), symbolSize: 9,
          itemStyle: { color, borderColor: css('--sb-surface'), borderWidth: 1.5 },
          tooltip: { trigger: 'item', formatter: (q) => `${fmtD(q.data.p.d)}<br/>${pickLabel(q.data.p)}` } });
    });
    const zoomAxes = [0, 1, 2, 3];
    chart('chStock').setOption({
      textStyle: b.textStyle,
      tooltip: Object.assign(b.tooltip, { valueFormatter: (v) => isNum(v) ? fmt(v, Math.abs(v) < 1000 ? 2 : 0) : '—' }),
      axisPointer: { link: [{ xAxisIndex: 'all' }] },
      legend: Object.assign(b.legend, { data: ['收盤', 'MA20', 'MA60', '外資', '投信', '自營', ...lanes.filter((n, i) => picks.some((p) => p.rid === laneIds[i])).map((n) => ({ name: n, icon: 'circle' }))] }),
      grid: [
        { left: 92, right: 16, top: 34, height: '33%' },
        { left: 92, right: 16, top: '41%', height: '13%' },
        { left: 92, right: 16, top: '58%', height: '15%' },
        { left: 92, right: 16, top: '78%', bottom: 46 },
      ],
      xAxis: [xCat(b, x, 0, false), xCat(b, x, 1, false), xCat(b, x, 2, false), xCat(b, x, 3)],
      yAxis: [
        yVal(b, 0, { name: '股價' }),
        { type: 'category', gridIndex: 1, data: lanes, inverse: true, axisTick: { show: false }, axisLine: b.axisLine,
          axisLabel: { color: b.text, fontSize: 11 }, splitLine: { show: true, lineStyle: { color: b.grid } } },
        yVal(b, 2, { scale: false, name: '每日（張）', splitNumber: 2, axisLabel: { color: b.text2, formatter: compact } }),
        yVal(b, 3, { scale: false, name: '累積（張）', splitNumber: 2, axisLabel: { color: b.text2, formatter: compact } }),
      ],
      dataZoom: [{ type: 'inside', xAxisIndex: zoomAxes, start: rangeStart(stS.n, S.N), end: 100 },
                 { type: 'slider', xAxisIndex: zoomAxes, start: rangeStart(stS.n, S.N), end: 100, height: 16, bottom: 6, borderColor: b.border, textStyle: { color: b.text2 } }],
      series: [
        { name: '收盤', type: 'line', data: close, showSymbol: false, connectNulls: true, lineStyle: { width: 2, color: b.text }, itemStyle: { color: b.text } },
        { name: 'MA20', type: 'line', data: ma(20), showSymbol: false, lineStyle: { width: 1.5, color: css('--s-bench'), type: 'dashed' }, itemStyle: { color: css('--s-bench') } },
        { name: 'MA60', type: 'line', data: ma(60), showSymbol: false, lineStyle: { width: 1.5, color: css('--sb-text-2'), type: 'dotted' }, itemStyle: { color: css('--sb-text-2') } },
        ...pickSeries,
        bar('f', '外資'), bar('i', '投信'), bar('d', '自營'),
        line('f', '外資'), line('i', '投信'), line('d', '自營'),
      ],
    }, true);

    // 報告點名紀錄（含隔日起 5／20 日報酬）
    const wrows = picks.slice().reverse().map((p) => ({ p, r5: fwd(o, p.k, 5), r20: fwd(o, p.k, 20) }));
    $('stWave').innerHTML = table([
      { h: '日期', l: true, v: (w) => fmtD(w.p.d) },
      { h: '報告', l: true, v: (w) => `<span class="dot" style="background:var(--r-${w.p.rid})"></span>${esc(LANE_SHORT[w.p.rid] || w.p.rname)}` },
      { h: '分類', l: true, v: (w) => esc(w.p.sub) },
      { h: '名次', v: (w) => w.p.rk ?? '' },
      { h: '隔日起 5 日', v: (w) => pct(w.r5, 1), cls: (w) => cls(w.r5) },
      { h: '隔日起 20 日', v: (w) => pct(w.r20, 1), cls: (w) => cls(w.r20) },
    ], wrows, { empty: S.ph ? '期間內沒有任何報告點名這檔股票' : '載入報告紀錄中…' });

    const drows = []; for (let k = j; k > j - 20 && k >= 0; k--) drows.push(k);
    $('stDaily').innerHTML = table([
      { h: '日期', l: true, v: (k) => fmtD(S.dates[k]) },
      { h: '收盤', v: (k) => fmt(o.c[k], 2) },
      { h: '漲跌', v: (k) => pct(ret(o, k, 1)), cls: (k) => cls(ret(o, k, 1)) },
      { h: '外資', v: (k) => sgn(o.f[k]), cls: (k) => cls(o.f[k]) },
      { h: '投信', v: (k) => sgn(o.i[k]), cls: (k) => cls(o.i[k]) },
      { h: '自營', v: (k) => sgn(o.d[k]), cls: (k) => cls(o.d[k]) },
    ], drows);
  }
  // 訊號日 k，隔日收盤進場，持有 n 日
  function fwd(o, k, n) { const a = o.c[k + 1], b2 = o.cf[k + 1 + n]; return k + 1 + n < S.N && a > 0 && b2 > 0 ? b2 / a - 1 : NaN; }

  // ================================================================ 回測
  function readForm() {
    const f = $('btForm'), g = (n) => f.elements[n];
    return {
      sig: g('sig').value, rep: g('rep').value, rsub: g('rsub').value, rTopN: +g('rTopN').value || 10, topN: +g('topN').value || 10, grade: g('grade').value, minScore: +g('minScore').value || 0,
      who: g('who').value, streakK: +g('streakK').value || 3, flipK: +g('flipK').value || 5, rankN: +g('rankN').value || 10,
      minAmt: +g('minAmt').value || 0, hold: Math.max(1, +g('hold').value || 5), entry: +g('entry').value, cost: (+g('cost').value || 0) / 100,
      minPx: +g('minPx').value || 0, from: (g('from').value || '').replace(/-/g, ''), to: (g('to').value || '').replace(/-/g, ''), noOverlap: g('noOverlap').checked,
    };
  }

  // 產生訊號：[{j, c, meta}]
  function signals(p) {
    const out = [], N = S.N;
    const inRange = (j) => (!p.from || S.dates[j] >= p.from) && (!p.to || S.dates[j] <= p.to);
    if (p.sig === 'report') {
      if (!S.ph) return out;
      const reps = S.ph.reports;
      for (const [c, list] of Object.entries(S.ph.by_code)) {
        if (!S.st[c]) continue;
        for (const [ri, d, si, rk] of list) {
          const rid = reps[ri][0];
          if (p.rep && rid !== p.rep) continue;
          const sub = S.ph.subs[si] || '';
          if (p.rsub && sub !== p.rsub) continue;
          if (rk != null && rk > p.rTopN) continue;
          const j = idxOnOrBefore(d); if (j < 0 || !inRange(j)) continue;
          out.push({ j, c, g: rid, m: `${LANE_SHORT[rid] || rid} 第${rk ?? '?'}名${sub ? ' ' + sub : ''}` });
        }
      }
      return out;
    }
    if (p.sig === 'wave') {
      for (const [k, rows] of Object.entries(S.waveByIdx)) {
        const j = Number(k); if (!inRange(j)) continue;
        for (const r of rows) {
          if (r[1] > p.topN || (p.grade && r[3] !== p.grade) || (r[2] ?? 0) < p.minScore) continue;
          if (S.st[r[0]]) out.push({ j, c: r[0], m: `第${r[1]}名 ${r[3] || ''}` });
        }
      }
      return out;
    }
    const lots = (o, j) => p.who === 'fi' ? o.f[j] + o.i[j] : p.who === 't' ? o.t[j] : o[p.who][j];
    const buy = (o, j) => p.who === 'fi' ? (o.f[j] > 0 && o.i[j] > 0) : lots(o, j) > 0;
    const sell = (o, j) => p.who === 'fi' ? (o.f[j] < 0 && o.i[j] < 0) : lots(o, j) < 0;
    for (let j = 1; j < N; j++) {
      if (!inRange(j)) continue;
      if (p.sig === 'rank') {
        const day = [];
        for (const c of S.codes) { const o = S.st[c]; if (!buy(o, j)) continue; const a = amt(lots(o, j), o.cf[j]); if (a >= p.minAmt) day.push([c, a]); }
        day.sort((x, y) => y[1] - x[1]);
        day.slice(0, p.rankN).forEach(([c, a], r) => out.push({ j, c, m: `第${r + 1}名 ${a.toFixed(2)}億` }));
        continue;
      }
      for (const c of S.codes) {
        const o = S.st[c];
        if (!buy(o, j)) continue;
        const a = amt(lots(o, j), o.cf[j]); if (!(a >= p.minAmt)) continue;
        if (p.sig === 'streak') {
          // 剛好達到 K 天的那一天才觸發（避免同一段連買重複進場）
          let k = 0; while (j - k >= 0 && buy(o, j - k)) k++;
          if (k === p.streakK) out.push({ j, c, m: `連買${k}天` });
        } else if (p.sig === 'flip') {
          let k = 0; while (j - 1 - k >= 0 && sell(o, j - 1 - k)) k++;
          if (k >= p.flipK) out.push({ j, c, m: `連賣${k}天後轉買` });
        }
      }
    }
    return out;
  }

  // 依訊號建立交易
  function trades(sig, p, hold) {
    const out = [], busyUntil = {};
    sig.sort((a, b) => a.j - b.j || a.c.localeCompare(b.c));
    for (const s of sig) {
      const o = S.st[s.c], e = s.j + p.entry, x = e + hold;
      if (x >= S.N) continue;
      const pe = o.c[e], px = o.cf[x];
      if (!(pe > 0) || !(px > 0) || pe < p.minPx) continue;
      const bk = (s.g || '') + s.c;
      if (p.noOverlap && busyUntil[bk] !== undefined && e <= busyUntil[bk]) continue;
      busyUntil[bk] = x;
      const r = px / pe - 1 - p.cost;
      const br = S.bench[x] / S.bench[e] - 1;
      out.push({ ...s, e, x, pe, px, r, ex: isNum(br) ? r - br : NaN });
    }
    return out;
  }

  function equity(tr, p) {
    const N = S.N, sumR = new Float64Array(N), cnt = new Uint16Array(N);
    let first = N;
    for (const t of tr) {
      const o = S.st[t.c]; first = Math.min(first, t.e);
      for (let k = t.e + 1; k <= t.x; k++) {
        const a = o.cf[k - 1], b = o.cf[k];
        let r = a > 0 && b > 0 ? b / a - 1 : 0;
        if (k === t.x) r -= p.cost;
        sumR[k] += r; cnt[k]++;
      }
    }
    if (first >= N) return null;
    const eq = [], bm = [], dates = [];
    let v = 100, peak = 100, mdd = 0;
    const b0 = S.bench[first];
    for (let k = first; k < N; k++) {
      if (k > first && cnt[k]) v *= 1 + sumR[k] / cnt[k];
      peak = Math.max(peak, v); mdd = Math.min(mdd, v / peak - 1);
      eq.push(+v.toFixed(2)); bm.push(isNum(S.bench[k]) && b0 > 0 ? +(S.bench[k] / b0 * 100).toFixed(2) : null); dates.push(fmtD(S.dates[k]));
    }
    const invested = Array.from(cnt).slice(first).filter((c) => c > 0).length / (N - first);
    return { eq, bm, dates, mdd, total: v / 100 - 1, invested };
  }

  const bt = { trades: [], page: 0, sortK: 'j', sortDir: -1 };

  // 報告下拉選單（picks_hist.json 載入後填入）
  function fillBtReports() {
    const f = $('btForm'); if (!f || !S.ph) return;
    const cur = f.elements.rep.value;
    f.elements.rep.innerHTML = '<option value="">全部報告（分開比較）</option>' + S.ph.reports.map(([id]) => `<option value="${id}">${esc(LANE_SHORT[id] || id)}</option>`).join('');
    f.elements.rep.value = cur;
    fillBtSubs();
  }
  function fillBtSubs() {
    const f = $('btForm'); if (!S.ph) return;
    const rid = f.elements.rep.value, cur = f.elements.rsub.value, ri = S.ph.reports.findIndex((r) => r[0] === rid);
    const seen = new Map();
    if (ri >= 0) for (const list of Object.values(S.ph.by_code)) for (const [r, , si] of list) if (r === ri) seen.set(si, (seen.get(si) || 0) + 1);
    const opts = [...seen.entries()].sort((a, b) => b[1] - a[1]).map(([si]) => S.ph.subs[si]).filter(Boolean);
    f.elements.rsub.innerHTML = '<option value="">全部</option>' + opts.map((x) => `<option>${esc(x)}</option>`).join('');
    f.elements.rsub.value = opts.includes(cur) ? cur : '';
    f.elements.rsub.disabled = !opts.length;
  }
  const REP_ORDER = ['stealth', 'flows', 'broker', 'reco', 'wave'];

  function runBacktest() {
    const p = readForm();
    if (p.sig === 'report' && !S.ph) {
      ensureStockExtras();
      $('btOut').hidden = true; $('btNote').textContent = '載入各報告點名資料中…';
      return;
    }
    const sig = signals(p);
    const tr = trades(sig.slice(), p, p.hold);
    const cmp = p.sig === 'report' && !p.rep;
    const groups = cmp ? REP_ORDER.filter((g) => tr.some((t) => t.g === g)) : [];
    $('btOut').hidden = false;
    const notes = [`共 ${sig.length} 個訊號、${tr.length} 筆交易`, `大盤基準：${S.benchName}`];
    if (cmp) notes.push('上方數字為所有報告合併計算，各報告分開的結果見「各報告比較」');
    if (S.meta.coverage.price_days < S.meta.coverage.days) notes.push(`有 ${S.meta.coverage.days - S.meta.coverage.price_days} 天沒有收盤價（多為休市日），當天訊號略過`);
    if (p.sig !== 'wave' && S.meta.coverage.otc_days < S.meta.coverage.price_days) notes.push('上櫃股的法人資料從較晚日期開始');
    $('btNote').textContent = notes.join('　·　');
    $('btCmpCard').hidden = !groups.length;
    if (!tr.length) { $('btKpis').innerHTML = '<div class="kpi"><div class="k">結果</div><div class="v">沒有交易</div><div class="s">放寬條件或調整期間</div></div>'; return; }
    const rs = tr.map((t) => t.r), wins = rs.filter((r) => r > 0), loss = rs.filter((r) => r <= 0);
    const ex = tr.map((t) => t.ex).filter(isNum);
    const eqr = equity(tr, p);
    const pf = loss.length ? sum(wins) / Math.abs(sum(loss)) : Infinity;
    const k = [
      { k: '交易次數', v: fmt(tr.length), s: `${new Set(tr.map((t) => t.c)).size} 檔股票` },
      { k: '勝率', v: (wins.length / tr.length * 100).toFixed(1) + '%', c: wins.length / tr.length >= 0.5 ? 'up' : 'down', s: `${wins.length} 勝 ${loss.length} 敗` },
      { k: `平均報酬（${p.hold} 日）`, v: pct(mean(rs)), c: cls(mean(rs)), s: `中位數 ${pct(median(rs))}` },
      { k: `平均超額（vs ${S.benchName}）`, v: pct(mean(ex)), c: cls(mean(ex)), s: `贏過大盤 ${(ex.filter((x) => x > 0).length / Math.max(1, ex.length) * 100).toFixed(0)}%` },
      { k: '盈虧比', v: isFinite(pf) ? pf.toFixed(2) : '∞', s: `平均賺 ${pct(mean(wins))}／賠 ${pct(mean(loss))}` },
      { k: '策略累積報酬', v: pct(eqr.total, 1), c: cls(eqr.total), s: `${S.benchName} ${pct(eqr.bm[eqr.bm.length - 1] / 100 - 1, 1)}` },
      { k: '最大回撤', v: pct(eqr.mdd, 1), c: 'down', s: `持股天數占比 ${(eqr.invested * 100).toFixed(0)}%` },
    ];
    $('btKpis').innerHTML = k.map((x) => `<div class="kpi"><div class="k">${x.k}</div><div class="v ${x.c || ''}">${x.v}</div><div class="s">${x.s}</div></div>`).join('');

    const b = base();
    const gq = {};
    for (const g of groups) {
      const t = tr.filter((x) => x.g === g), r = t.map((x) => x.r), w = r.filter((x) => x > 0), l = r.filter((x) => x <= 0);
      const e = t.map((x) => x.ex).filter(isNum);
      gq[g] = { t, eq: equity(t, p), n: t.length, win: w.length / t.length, avg: mean(r), med: median(r), ex: mean(e), pf: l.length ? sum(w) / Math.abs(sum(l)) : Infinity };
    }
    if (groups.length) {
      $('btCmp').innerHTML = table([
        { h: '報告', l: true, v: (g) => `<span class="dot" style="background:var(--r-${g})"></span>${esc(LANE_SHORT[g])}` },
        { h: '交易', v: (g) => fmt(gq[g].n) },
        { h: '勝率', v: (g) => (gq[g].win * 100).toFixed(1) + '%', cls: (g) => gq[g].win >= 0.5 ? 'up' : 'down' },
        { h: `平均報酬（${p.hold} 日）`, v: (g) => pct(gq[g].avg), cls: (g) => cls(gq[g].avg) },
        { h: '中位數', v: (g) => pct(gq[g].med), cls: (g) => cls(gq[g].med) },
        { h: '平均超額', v: (g) => pct(gq[g].ex), cls: (g) => cls(gq[g].ex) },
        { h: '盈虧比', v: (g) => isFinite(gq[g].pf) ? gq[g].pf.toFixed(2) : '∞' },
        { h: '累積報酬', v: (g) => gq[g].eq ? pct(gq[g].eq.total, 1) : '—', cls: (g) => gq[g].eq ? cls(gq[g].eq.total) : '' },
        { h: '最大回撤', v: (g) => gq[g].eq ? pct(gq[g].eq.mdd, 1) : '—', cls: () => 'down' },
      ], groups);
    }
    // 比較模式：每份報告各一條權益曲線，對齊到全部交易的起始日
    let eqSeries;
    if (groups.length) {
      const d0 = eqr.dates;
      eqSeries = groups.filter((g) => gq[g].eq).map((g) => {
        const q = gq[g].eq, off = d0.length - q.dates.length, col = css('--r-' + g);
        return { name: LANE_SHORT[g], type: 'line', data: Array(off).fill(null).concat(q.eq), showSymbol: false, connectNulls: false,
          lineStyle: { width: 2, color: col }, itemStyle: { color: col } };
      });
    } else {
      eqSeries = [{ name: '策略', type: 'line', data: eqr.eq, showSymbol: false, lineStyle: { width: 2, color: css('--sb-accent') }, itemStyle: { color: css('--sb-accent') }, endLabel: { show: true, formatter: '策略', color: b.text } }];
    }
    chart('chEquity').setOption({
      textStyle: b.textStyle, tooltip: Object.assign(b.tooltip, { valueFormatter: (v) => fmt(v, 1) }), legend: b.legend,
      grid: { left: 52, right: 72, top: 30, bottom: 50 },
      xAxis: xCat(b, eqr.dates), yAxis: yVal(b),
      dataZoom: [{ type: 'inside' }, { type: 'slider', height: 16, bottom: 6, borderColor: b.border, textStyle: { color: b.text2 } }],
      series: eqSeries.concat([
        { name: S.benchName, type: 'line', data: eqr.bm, showSymbol: false, lineStyle: { width: 2, color: css('--s-bench'), type: groups.length ? 'dashed' : 'solid' }, itemStyle: { color: css('--s-bench') }, endLabel: { show: !groups.length, formatter: '{a}', color: b.text } },
      ]),
    }, true);

    // 持有天數敏感度
    const Hs = [1, 2, 3, 5, 10, 20, 40, 60];
    const hs = Hs.map((h) => { const t = trades(sig.slice(), p, h); const r = t.map((q) => q.r); return { h, n: t.length, avg: mean(r), win: r.filter((x) => x > 0).length / Math.max(1, r.length) }; }).filter((x) => x.n > 0);
    const hBar = (id, vals, fmtv, colorFn, name) => chart(id).setOption({
      textStyle: b.textStyle,
      tooltip: Object.assign(b.tooltip, { axisPointer: { type: 'shadow' }, formatter: (ps) => { const q = hs[ps[0].dataIndex]; return `持有 ${q.h} 日（${q.n} 筆）<br/>平均報酬 ${pct(q.avg)}<br/>勝率 ${(q.win * 100).toFixed(1)}%`; } }),
      grid: { left: 52, right: 16, top: 16, bottom: 30 },
      xAxis: xCat(b, hs.map((q) => q.h + '日')), yAxis: yVal(b, 0, { scale: false, axisLabel: { color: b.text2, formatter: fmtv } }),
      series: [{ name, type: 'bar', barMaxWidth: 28, data: vals.map((v, i) => ({ value: v, itemStyle: { color: colorFn(v, i), borderRadius: v >= 0 ? [4, 4, 0, 0] : [0, 0, 4, 4] } })),
        label: { show: true, position: 'top', color: b.text, fontSize: 11, formatter: (q) => fmtv(q.value) } }],
    }, true);
    if (groups.length) {
      const hg = groups.map((g) => { const sg = sig.filter((s) => s.g === g); return Hs.map((h) => { const t = trades(sg.slice(), p, h), r = t.map((q) => q.r); return { n: t.length, avg: mean(r), win: r.filter((x) => x > 0).length / Math.max(1, r.length) }; }); });
      const gBar = (id, key, fmtv) => chart(id).setOption({
        textStyle: b.textStyle, legend: b.legend,
        tooltip: Object.assign(b.tooltip, { axisPointer: { type: 'shadow' }, formatter: (ps) => `持有 ${Hs[ps[0].dataIndex]} 日<br/>` + ps.map((q) => { const v = hg[q.seriesIndex][q.dataIndex]; return `${q.marker}${q.seriesName}：${v.n ? fmtv(key === 'avg' ? v.avg * 100 : v.win * 100) : '—'}（${v.n} 筆）`; }).join('<br/>') }),
        grid: { left: 52, right: 16, top: 34, bottom: 30 },
        xAxis: xCat(b, Hs.map((h) => h + '日')), yAxis: yVal(b, 0, { scale: false, axisLabel: { color: b.text2, formatter: fmtv } }),
        series: groups.map((g, gi) => { const col = css('--r-' + g); return { name: LANE_SHORT[g], type: 'bar', barMaxWidth: 10, itemStyle: { color: col }, data: hg[gi].map((v) => v.n ? +((key === 'avg' ? v.avg : v.win) * 100).toFixed(2) : null) }; }),
      }, true);
      gBar('chHoldRet', 'avg', (v) => (v > 0 ? '+' : '') + (+v).toFixed(1) + '%');
      gBar('chHoldWin', 'win', (v) => (+v).toFixed(0) + '%');
    } else {
    hBar('chHoldRet', hs.map((q) => +(q.avg * 100).toFixed(2)), (v) => (v > 0 ? '+' : '') + (+v).toFixed(1) + '%', (v) => v >= 0 ? css('--sb-up') : css('--sb-down'), '平均報酬');
    hBar('chHoldWin', hs.map((q) => +(q.win * 100).toFixed(1)), (v) => (+v).toFixed(0) + '%', (v, i) => hs[i].h === p.hold ? css('--sb-accent') : css('--s-bench'), '勝率');
    }

    // 報酬分布
    const step = 2, lo = Math.max(-30, Math.floor(Math.min(...rs) * 100 / step) * step), hi = Math.min(40, Math.ceil(Math.max(...rs) * 100 / step) * step);
    const bins = []; for (let v = lo; v < hi; v += step) bins.push({ v, n: 0 });
    for (const r of rs) { const q = Math.min(bins.length - 1, Math.max(0, Math.floor((r * 100 - lo) / step))); if (bins[q]) bins[q].n++; }
    chart('chHist').setOption({
      textStyle: b.textStyle,
      tooltip: Object.assign(b.tooltip, { axisPointer: { type: 'shadow' }, formatter: (ps) => { const q = bins[ps[0].dataIndex]; return `${q.v}% ~ ${q.v + step}%：${q.n} 筆`; } }),
      grid: { left: 44, right: 16, top: 16, bottom: 30 },
      xAxis: xCat(b, bins.map((q) => q.v + '%')), yAxis: yVal(b, 0, { scale: false, minInterval: 1 }),
      series: [{ type: 'bar', barCategoryGap: '8%', data: bins.map((q) => ({ value: q.n, itemStyle: { color: q.v >= 0 ? css('--sb-up') : css('--sb-down'), borderRadius: [3, 3, 0, 0] } })) }],
    }, true);

    // 各月
    const byM = {}; for (const t of tr) { const m = S.dates[t.e].slice(0, 6); (byM[m] = byM[m] || []).push(t.r); }
    const ms = Object.keys(byM).sort();
    chart('chMonthly').setOption({
      textStyle: b.textStyle,
      tooltip: Object.assign(b.tooltip, { axisPointer: { type: 'shadow' }, formatter: (ps) => { const m = ms[ps[0].dataIndex]; return `${m.slice(0, 4)}-${m.slice(4)}<br/>平均 ${pct(mean(byM[m]))}（${byM[m].length} 筆）`; } }),
      grid: { left: 52, right: 16, top: 16, bottom: 30 },
      xAxis: xCat(b, ms.map((m) => `${m.slice(2, 4)}/${m.slice(4)}`)), yAxis: yVal(b, 0, { scale: false, axisLabel: { color: b.text2, formatter: (v) => v + '%' } }),
      series: [{ type: 'bar', barMaxWidth: 24, data: ms.map((m) => { const v = +(mean(byM[m]) * 100).toFixed(2); return { value: v, itemStyle: { color: v >= 0 ? css('--sb-up') : css('--sb-down'), borderRadius: v >= 0 ? [4, 4, 0, 0] : [0, 0, 4, 4] } }; }) }],
    }, true);

    bt.trades = tr; bt.page = 0;
    renderTrades();
  }

  const tradeCols = [
    { h: '訊號日', l: true, k: 'j', v: (t) => fmtD(S.dates[t.j]) },
    { h: '股票', l: true, k: 'c', v: (t) => stkLink(t.c) },
    { h: '訊號', l: true, k: 'm', v: (t) => (t.g ? `<span class="dot" style="background:var(--r-${t.g})"></span>` : '') + esc(t.m) },
    { h: '進場日', k: 'e', v: (t) => fmtD(S.dates[t.e]) },
    { h: '進場價', k: 'pe', v: (t) => fmt(t.pe, 2) },
    { h: '出場日', k: 'x', v: (t) => fmtD(S.dates[t.x]) },
    { h: '出場價', k: 'px', v: (t) => fmt(t.px, 2) },
    { h: '報酬', k: 'r', v: (t) => pct(t.r), cls: (t) => cls(t.r) },
    { h: '超額', k: 'ex', v: (t) => pct(t.ex), cls: (t) => cls(t.ex) },
  ];
  function renderTrades() {
    const P = 50, list = bt.trades.slice().sort((a, b) => { const x = a[bt.sortK], y = b[bt.sortK]; return (x > y ? 1 : x < y ? -1 : 0) * bt.sortDir; });
    const pages = Math.ceil(list.length / P);
    $('btTrades').innerHTML = table(tradeCols, list.slice(bt.page * P, bt.page * P + P), { sortable: true });
    $('btTrades').querySelectorAll('th').forEach((th) => th.addEventListener('click', () => {
      const k = tradeCols[+th.dataset.k].k; bt.sortDir = bt.sortK === k ? -bt.sortDir : -1; bt.sortK = k; bt.page = 0; renderTrades();
    }));
    let h = '';
    for (let i = 0; i < pages; i++) if (pages <= 12 || i < 3 || i > pages - 3 || Math.abs(i - bt.page) <= 2) h += `<button class="btn small ${i === bt.page ? 'on' : ''}" data-p="${i}">${i + 1}</button>`; else if (!h.endsWith('…')) h += '…';
    $('btPager').innerHTML = pages > 1 ? h : '';
    $('btPager').querySelectorAll('button').forEach((x) => x.addEventListener('click', () => { bt.page = +x.dataset.p; renderTrades(); }));
  }
  function downloadCsv() {
    const rows = [['訊號日', '代號', '名稱', '訊號', '進場日', '進場價', '出場日', '出場價', '報酬%', '超額%']];
    for (const t of bt.trades) rows.push([fmtD(S.dates[t.j]), t.c, nameOf(t.c), t.m, fmtD(S.dates[t.e]), t.pe, fmtD(S.dates[t.x]), t.px, (t.r * 100).toFixed(2), isNum(t.ex) ? (t.ex * 100).toFixed(2) : '']);
    const blob = new Blob(['﻿' + rows.map((r) => r.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\n')], { type: 'text/csv' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'backtest_trades.csv'; a.click();
  }

  // ================================================================ 報告回測與預測
  const rp = { mk: 'tw', h: '20', curve: null, recentR: '', page: 0 };
  const HS = ['1', '3', '5', '10', '20', '60'];
  // 報告固定配色（依報告順序，不隨篩選改變）；淺色／深色各自一組
  const RP_COL = { light: ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17'], dark: ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23'] };
  const rpColor = (i) => RP_COL[document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light'][i % 6];
  const rpModel = (m, h) => (m.models || {})[h];
  const VD = (v) => {
    if (!v) return '';
    const c = /顯著贏|略贏/.test(v) ? 'good' : /顯著輸|略輸/.test(v) ? 'bad' : 'meh';
    return `<span class="vd ${c}">${esc(v)}</span>`;
  };
  const tval = (t) => isNum(t) ? `<span class="muted small">t=${t.toFixed(1)}</span>` : '';
  const rpName = (id) => { const r = (S.picks.markets[rp.mk].reports || []).find((x) => x.id === id); return r ? r.name : id; };
  const stkCell = (c, n) => rp.mk === 'tw' ? `<a class="stk" href="#stock/${c}">${c} ${esc(n || nameOf(c))}</a>` : `<span class="mono">${esc(c)}</span>`;

  async function renderReports() {
    if (!S.picks) {
      try { S.picks = await getJSON('picks.json'); }
      catch (e) { $('rpBody').hidden = true; $('rpPending').hidden = false; $('rpPending').innerHTML = '<div class="empty">報告回測資料還沒產生（picks.json）。排程跑過一次後就會出現。</div>'; return; }
    }
    const m = S.picks.markets[rp.mk];
    const pend = !m || m.pending;
    $('rpPending').hidden = !pend; $('rpBody').hidden = pend;
    if (pend) {
      const l = m && m.latest;
      $('rpPending').innerHTML = `<div class="empty">${esc((m && m.note) || '尚無資料')}${l ? `<br>最新一份（${fmtD(l.d)}）點名：${l.picks.map(esc).join('、')}` : ''}</div>`;
      $('rpAsof').textContent = '';
      return;
    }
    $('rpAsof').textContent = `價格資料至 ${fmtD(m.price_to)}`;
    renderRpKpis(m); renderRpHoriz(m); renderRpFilt(m); renderRpTable(m); renderRpBar(m); renderRpCurve(m); renderRpToday(m); renderRpModel(m); renderRpRecent(m);
  }

  function renderRpKpis(m) {
    const h = rp.h, all = m.reports.map((r) => ({ r, s: r.stats['全部'][h] })).filter((x) => x.s);
    const best = all.slice().sort((a, b) => b.s.sel - a.s.sel)[0];
    const n = all.reduce((t, x) => t + x.s.n, 0);
    const avgNet = all.reduce((t, x) => t + x.s.avg * x.s.n, 0) / Math.max(1, n);
    const beatTx = all.filter((x) => x.s.exc > 0).length;
    const md = rpModel(m, h);
    const k = [
      { k: '回測樣本', v: fmt(n), s: `${m.reports.length} 份報告 · ${fmtD(m.price_from)} 起` },
      { k: `平均 ${h} 日淨報酬`, v: pct(avgNet), c: cls(avgNet), s: `已扣來回成本 ${(m.cost * 100).toFixed(2)}%` },
      { k: `贏${m.bench}的報告`, v: `${beatTx} / ${all.length}`, s: `以 ${h} 日平均超額計` },
      { k: '選股力最好', c: 'sm', v: best ? esc(best.r.name) : '—', s: best ? `比${rp.mk === 'tw' ? '全市場平均' : '大盤'} ${pct(best.s.sel)}（未扣成本）` : '' },
      { k: `${h} 日預測可信度`, v: md ? (Math.abs(md.ic_t) >= 2 ? (md.ic > 0 ? '有一些' : '反向') : '很弱') : '—', s: md ? `樣本外 IC ${md.ic}（t=${md.ic_t}）` : '樣本不足' },
    ];
    $('rpKpis').innerHTML = k.map((x) => `<div class="kpi"><div class="k">${x.k}</div><div class="v ${x.c || ''}">${x.v}</div><div class="s">${x.s}</div></div>`).join('');
  }

  function renderRpHoriz(m) {
    const tw = rp.mk === 'tw', b = base();
    const rows = m.reports.map((r, i) => ({ r, i, bb: r.stats['全部'].best || {} }));
    const st = (x, h) => x.r.stats['全部'][String(h)] || {};
    const cols = [
      { h: '報告', l: true, v: (x) => `<span class="dot" style="background:${rpColor(x.i)}"></span>${esc(x.r.name)}` },
    ];
    if (tw) cols.push({ h: '訊號最強', v: (x) => x.bb.h_sig ? `${x.bb.h_sig} 日 ${tval(x.bb.t_sig)}` : '—' });
    cols.push(
      { h: '扣成本最佳', v: (x) => `<b>${x.bb.h} 日</b> ${tval(x.bb.t)}` },
      { h: '該天數淨報酬', v: (x) => pct(st(x, x.bb.h).avg), cls: (x) => cls(st(x, x.bb.h).avg) },
      { h: '勝率', v: (x) => pct(st(x, x.bb.h).win, 0).replace('+', '') },
      { h: `對${m.bench}`, v: (x) => pct(st(x, x.bb.h).exc), cls: (x) => cls(st(x, x.bb.h).exc) },
      { h: '前半段挑 → 後半段', v: (x) => x.bb.h_first ? `${x.bb.h_first} 日 → ${pct(x.bb.oos)}` : '—', cls: (x) => cls(x.bb.oos) },
      { h: '說明', l: true, cls: () => 'wrap', v: (x) => esc(x.bb.note || '') },
    );
    $('rpHoriz').innerHTML = table(cols, rows);
    const line = (id, key, fmtY, extra, yFmt, scale) => {
      const ser = rows.map((x) => ({
        type: 'line', name: x.r.name, data: HS.map((h) => { const v = st(x, h)[key]; return isNum(v) ? v : null; }),
        symbol: 'circle', symbolSize: 8, lineStyle: { width: 2, color: rpColor(x.i) }, itemStyle: { color: rpColor(x.i), borderColor: css('--sb-surface'), borderWidth: 2 },
        markPoint: undefined,
      }));
      chart(id).setOption({
        textStyle: b.textStyle, legend: { ...b.legend, type: 'scroll' },
        tooltip: { ...b.tooltip, valueFormatter: fmtY },
        grid: { left: 8, right: 12, top: 34, bottom: 8, containLabel: true },
        xAxis: xCat(b, HS.map((h) => h + ' 日')),
        yAxis: yVal(b, 0, { scale: !!scale, axisLabel: { color: b.text2, formatter: yFmt } }),
        series: ser.concat(extra || []),
      }, true);
    };
    const zero = { type: 'line', data: [], markLine: { symbol: 'none', silent: true, lineStyle: { color: b.text2, type: 'dashed' }, label: { show: false }, data: [{ yAxis: 0 }] } };
    if (tw) { $('chRpHSel').parentElement.hidden = false; line('chRpHSel', 'ts', (v) => isNum(v) ? 't=' + v.toFixed(2) : '—', [zero], (v) => v.toFixed(1)); }
    else $('chRpHSel').parentElement.hidden = true;
    line('chRpHNet', 'win', (v) => isNum(v) ? (v * 100).toFixed(1) + '%' : '—', [], (v) => (v * 100).toFixed(0) + '%', true);
    const hs = rows.filter((x) => x.bb.h_sig).map((x) => `${x.r.name} ${x.bb.h_sig} 日`).join('、');
    $('rpHorizNote').textContent = (tw ? `不扣成本時，訊號最強的天數各不相同（${hs}），代表各報告發酵速度不同。` : '') +
      `但每次進出要付 ${(m.cost * 100).toFixed(2)}% 成本，抱得短，成本就吃掉大部分優勢，所以扣成本後最好的天數都偏長。60 日只有約 4 段不重疊的期間，樣本太少，只顯示不參與挑選。左圖是選股力的 t 值（越高代表越不像運氣，最高點就是發酵最完整的天數）；右圖是扣成本後的勝率。滑鼠移過去可看每個點的數字。`;
  }

  function renderRpFilt(m) {
    const R = m.rule, C = m.combo, h = rp.h, b = base();
    if (!R || !C) { $('rpFilt').innerHTML = '<div class="empty">尚無資料</div>'; return; }
    const tw = rp.mk === 'tw';
    $('rpFiltNote').textContent = `${h} 個交易日 · 規則訂定日 ${fmtD(R.date)}`;
    $('rpFiltState').innerHTML = `目前（${fmtD(R.asof)}）${m.bench}${R.mkt_up_now ? '<b class="up">在 20 日均線之上</b>，大盤濾網允許進場' : '<b class="down">在 20 日均線之下</b>，大盤濾網建議暫停新進場'}。` +
      (tw ? `「大型股」= 近 20 日法人買賣金額排全市場前 ${Math.round((1 - R.big_pct) * 100)}%。` : '美股沒有法人資料，只有大盤濾網。');
    const rows = [];
    const add = (grp, name, v, label, st) => rows.push({ grp, name, v, label, a: st.all[h], l: st.live[h] });
    for (const [v, label] of R.variants) add(true, '全部報告合併', v, label, C[v].stats);
    for (const r of m.reports) if (r.fstats) for (const [v, label] of R.variants) add(false, r.name, v, label, r.fstats[v]);
    const cols = [
      { h: '報告', l: true, v: (x) => x.v === 'raw' ? `<b>${esc(x.name)}</b>` : '', cls: (x) => x.grp ? '' : '' },
      { h: '篩選', l: true, v: (x) => esc(x.label) },
      { h: '筆數', v: (x) => x.a ? fmt(x.a.n) : '—' },
      { h: '淨報酬', v: (x) => x.a ? pct(x.a.avg) : '—', cls: (x) => cls(x.a?.avg) },
      { h: '勝率', v: (x) => x.a ? pct(x.a.win, 0).replace('+', '') : '—' },
      { h: `對${m.bench}`, v: (x) => x.a ? `${pct(x.a.exc)} ${tval(x.a.t)}` : '—', cls: (x) => cls(x.a?.exc) },
      { h: '前半段／後半段', v: (x) => x.a ? `${pct(x.a.h1)}／${pct(x.a.h2)}` : '—' },
      { h: '上線後（筆數・對大盤）', v: (x) => x.l ? `${fmt(x.l.n)} 筆・${pct(x.l.exc)}` : '<span class="muted small">累積中</span>', cls: (x) => cls(x.l?.exc) },
    ];
    $('rpFilt').innerHTML = table(cols, rows);
    $('rpFilt').querySelectorAll('tbody tr').forEach((tr, i) => rows[i].v === 'raw' && tr.classList.add('grp'));
    // 合併資金曲線
    const ser = [];
    let dates = null;
    R.variants.forEach(([v, label], i) => {
      const c = C[v].curve; if (!c) return;
      if (!dates || c.dates.length > dates.length) dates = c.dates;
      ser.push({ v, label, c, color: rpColor(i) });
    });
    if (!dates) return;
    const idx = Object.fromEntries(dates.map((d, i) => [d, i]));
    const align = (c, key) => { const out = new Array(dates.length).fill(null); c.dates.forEach((d, i) => { if (idx[d] !== undefined) out[idx[d]] = c[key][i]; }); return out; };
    const base0 = C.raw.curve;
    const series = ser.map((x) => ({ type: 'line', name: x.label, data: align(x.c, 'eq'), showSymbol: false, connectNulls: true, lineStyle: { width: x.v === 'raw' ? 1.5 : 2, color: x.color }, itemStyle: { color: x.color } }));
    series.push({ type: 'line', name: m.bench, data: align(base0, 'bench'), showSymbol: false, lineStyle: { width: 1.5, type: 'dashed', color: css('--s-bench') }, itemStyle: { color: css('--s-bench') } });
    chart('chRpFilt').setOption({
      textStyle: b.textStyle, legend: b.legend, tooltip: { ...b.tooltip, valueFormatter: (v) => isNum(v) ? fmt(v, 1) : '—' },
      grid: { left: 8, right: 12, top: 30, bottom: 8, containLabel: true },
      xAxis: xCat(b, dates.map(fmtD)), yAxis: yVal(b), series,
    }, true);
    const f = C[R.variants[R.variants.length - 1][0]].curve;
    $('rpFiltFoot').textContent = `起點 = 100，扣成本。原始 ${pct(base0.ret)}（最大回撤 ${pct(base0.mdd)}）；${R.variants[R.variants.length - 1][1]} ${pct(f?.ret)}（最大回撤 ${pct(f?.mdd)}）；${m.bench} ${pct(base0.bret)}。大盤濾網關閉時那幾天不進新部位，所以曲線會走平。篩選門檻是看過歷史才定的，請以「上線後」欄位的累積結果為準。`;
  }

  function renderRpTable(m) {
    const h = rp.h, rows = [];
    for (const r of m.reports) for (const sub of r.subs) {
      const s = r.stats[sub][h]; if (!s) continue;
      rows.push({ grp: sub === '全部', name: sub === '全部' ? r.name : sub, s, v: s.vd, vs: s.vds, r });
    }
    const tw = rp.mk === 'tw';
    const cols = [
      { h: '報告／分組', l: true, v: (x) => x.grp ? `${esc(x.name)} <span class="muted small">${x.r.n_days} 天 · 每天約 ${x.r.avg_picks} 檔</span>` : esc(x.name), cls: (x) => x.grp ? '' : 'sub' },
      { h: '筆數', v: (x) => fmt(x.s.n) },
      { h: '平均淨報酬', v: (x) => pct(x.s.avg), cls: (x) => cls(x.s.avg) },
      { h: '中位數', v: (x) => pct(x.s.med), cls: (x) => cls(x.s.med) },
      { h: '勝率', v: (x) => pct(x.s.win, 0).replace('+', '') },
      { h: `對${m.bench}`, v: (x) => `${pct(x.s.exc)} ${tval(x.s.t)}`, cls: (x) => cls(x.s.exc) },
      { h: '贏大盤比例', v: (x) => pct(x.s.beat, 0).replace('+', '') },
    ];
    if (tw) cols.push({ h: '選股力', v: (x) => `${pct(x.s.sel)} ${tval(x.s.ts)}`, cls: (x) => cls(x.s.sel) });
    cols.push({ h: `結論（${h} 日）`, l: true, v: (x) => VD(x.v) + (tw ? ' ' + VD(x.vs) : '') });
    $('rpTable').innerHTML = table(cols, rows);
    $('rpTable').querySelectorAll('tbody tr').forEach((tr, i) => rows[i].grp && tr.classList.add('grp'));
    $('rpTblNote').textContent = `${h} 個交易日 · 報告日之後第一個交易日收盤進場`;
    $('rpLegend').textContent = tw
      ? `「對${m.bench}」= 扣成本後報酬 − 加權指數；「選股力」= 扣成本前報酬 − 全市場等權平均（隨便挑一檔的平均）。同期加權指數 ${pct(m.reports[0].curve?.bret)}，等權平均只有 ${pct(m.reports[0].curve?.ewret)}，所以多數報告輸大盤但贏一般個股。`
      : `對大盤 = 扣成本後報酬 − ${m.bench}。`;
  }

  function renderRpBar(m) {
    const b = base(), h = rp.h, key = rp.mk === 'tw' ? 'sel' : 'exc';
    const list = m.reports.map((r) => ({ n: r.name, s: r.stats['全部'][h] })).filter((x) => x.s).sort((a, c) => a.s[key] - c.s[key]);
    $('rpBarNote').textContent = rp.mk === 'tw' ? `${h} 日、未扣成本；成本 ${(m.cost * 100).toFixed(2)}% 線以右才有賺頭` : `${h} 日、扣成本後對 ${m.bench}`;
    chart('chRpBar').setOption({
      textStyle: b.textStyle, tooltip: { ...b.tooltip, trigger: 'item', formatter: (p) => `${esc(p.name)}<br>${pct(p.value)}（t=${list[p.dataIndex].s[key === 'sel' ? 'ts' : 't']}）<br>樣本 ${fmt(list[p.dataIndex].s.n)} 筆` },
      grid: { left: 8, right: 56, top: 8, bottom: 8, containLabel: true },
      xAxis: { type: 'value', axisLabel: { color: b.text2, formatter: (v) => (v * 100).toFixed(1) + '%' }, splitLine: { lineStyle: { color: b.grid } } },
      yAxis: { type: 'category', data: list.map((x) => x.n), axisLabel: { color: b.text }, axisTick: { show: false }, axisLine: b.axisLine },
      series: [{
        type: 'bar', barMaxWidth: 18, data: list.map((x) => ({ value: x.s[key], itemStyle: { color: x.s[key] >= 0 ? css('--sb-up') : css('--sb-down'), borderRadius: x.s[key] >= 0 ? [0, 4, 4, 0] : [4, 0, 0, 4] } })),
        label: { show: true, position: 'right', color: b.text, formatter: (p) => pct(p.value) },
        markLine: rp.mk === 'tw' ? { symbol: 'none', silent: true, lineStyle: { color: b.text2, type: 'dashed' }, label: { color: b.text2, formatter: '成本' }, data: [{ xAxis: m.cost }] } : undefined,
      }],
    }, true);
  }

  function renderRpCurve(m) {
    const sel = $('rpCurveSel');
    const opts = m.reports.filter((r) => r.curve).map((r) => `<option value="${r.id}">${esc(r.name)}</option>`).join('');
    if (sel.dataset.mk !== rp.mk) { sel.innerHTML = opts; sel.dataset.mk = rp.mk; rp.curve = sel.value; }
    const r = m.reports.find((x) => x.id === (rp.curve || sel.value)) || m.reports[0];
    const c = r.curve; if (!c) return;
    const b = base();
    const ser = [
      { name: r.name, data: c.eq, color: css('--sb-accent'), width: 2 },
      { name: m.bench, data: c.bench, color: css('--s-bench'), width: 1.5, dash: 'dashed' },
    ];
    if (c.ew) ser.push({ name: '全市場等權平均', data: c.ew, color: css('--s-it'), width: 1.5, dash: 'dotted' });
    chart('chRpCurve').setOption({
      textStyle: b.textStyle, legend: b.legend, tooltip: { ...b.tooltip, valueFormatter: (v) => fmt(v, 1) },
      grid: { left: 8, right: 12, top: 30, bottom: 8, containLabel: true },
      xAxis: xCat(b, c.dates.map(fmtD)), yAxis: yVal(b),
      series: ser.map((s) => ({ type: 'line', name: s.name, data: s.data, showSymbol: false, lineStyle: { width: s.width, type: s.dash || 'solid', color: s.color }, itemStyle: { color: s.color } })),
    }, true);
    $('rpCurveNote').textContent = `起點 = 100，每天名單等權買進、各持有 ${c.h || 5} 天（這份報告扣成本後的最佳天數），資金分 ${c.h || 5} 份輪流投入，扣成本。累積 ${pct(c.ret)}（${m.bench} ${pct(c.bret)}${c.ew ? `、等權平均 ${pct(c.ewret)}` : ''}），最大回撤 ${pct(c.mdd)}（大盤 ${pct(c.bmdd)}）。`;
  }

  function renderRpToday(m) {
    const onlyPass = $('rpOnlyPass').checked;
    const passes = (x) => (rp.mk !== 'tw' || x.big) && x.up !== false;
    const rows = (m.today || []).filter((x) => !onlyPass || passes(x));
    if (!m.models || !rows.length) { $('rpToday').innerHTML = '<div class="empty">樣本還不夠，無法打分</div>'; $('rpTodayNote').textContent = ''; $('rpTodayFoot').textContent = ''; return; }
    const q = (x) => (rpModel(m, String(x.h)) || { quint: [] }).quint[x.qk - 1] || {};
    const ds = [...new Set(rows.flatMap((x) => x.reports.map((r) => r.d)))].sort();
    $('rpTodayNote').textContent = `報告日 ${ds.map(fmtDs).join('、')} · 共 ${rows.length} 檔`;
    const cols = [
      { h: '分數', l: true, v: (x) => `<span class="scorebar"><i style="width:${Math.max(2, x.score * 0.6)}px"></i><b>${x.score}</b></span>` },
      { h: '股票', l: true, v: (x) => stkCell(x.c, x.n) },
      { h: '被哪些報告點名', l: true, cls: () => 'wrap', v: (x) => x.reports.map((r) => `<span class="rtag" title="${fmtD(r.d)} 第 ${r.rk} 名">${esc(rpName(r.r))}・${esc(r.sub)}</span>`).join('') },
      { h: '建議持有', v: (x) => `${x.h} 日`, cls: () => 'mono' },
      { h: '篩選', l: true, v: (x) => (rp.mk === 'tw' ? (x.big ? '<span class="vd good">大型股</span>' : '<span class="vd meh">非大型</span>') : '') + (x.up === false ? ' <span class="vd bad">大盤偏弱</span>' : '') },
      { h: '共識', v: (x) => x.cons },
      { h: '近 5 日漲幅', v: (x) => pct(x.mom5, 1), cls: (x) => cls(x.mom5) },
    ];
    if (rp.mk === 'tw') cols.push({ h: '近 5 日法人買超天數', v: (x) => isNum(x.inst5) ? x.inst5 : '—' });
    cols.push(
      { h: '歷史同組：持有期淨報酬', v: (x) => pct(q(x).net), cls: (x) => cls(q(x).net) },
      { h: '勝率', v: (x) => pct(q(x).win, 0).replace('+', '') },
      { h: '贏大盤機率', v: (x) => pct(q(x).beat, 0).replace('+', '') },
    );
    $('rpToday').innerHTML = table(cols, rows);
    $('rpTodayFoot').innerHTML = `「建議持有」= 點名這檔的報告裡，歷史上扣成本後最好的持有天數（被多份報告點名時取證據最強那份）；分數用同一個持有天數的模型算，是在這一期名單裡的百分位（100 = 最看好）。「歷史同組」是過去樣本外分數落在同一個五分組、持有同樣天數的實際表現。各組差距不大，請當作參考排序，<b>不是買賣訊號</b>。`;
  }

  function renderRpModel(m) {
    const md = rpModel(m, rp.h), b = base();
    $('rpModelH').textContent = `${rp.h} 日模型（上方切換持有天數）`;
    if (!md) { $('rpModelKpis').innerHTML = ''; $('rpModelNote').textContent = '樣本不足，尚未訓練模型。'; chart('chRpQuint').clear(); chart('chRpCoef').clear(); return; }
    const key = rp.mk === 'tw' ? 'sel' : 'bx';
    const k = [
      { k: '樣本外 IC', v: md.ic, s: `t=${md.ic_t} · 前半 ${md.ic_h1}／後半 ${md.ic_h2}` },
      { k: 'IC 為正的天數', v: pct(md.ic_pos, 0).replace('+', ''), s: `${md.days} 個進場日` },
      { k: '最高組 − 平均', v: pct(md.quint[4][key] - md.base[key]), c: cls(md.quint[4][key] - md.base[key]), s: rp.mk === 'tw' ? `${rp.h} 日選股超額` : `${rp.h} 日對大盤` },
      { k: '各天數 IC', v: '', s: HS.filter((x) => rpModel(m, x)).map((x) => `${x}日 ${rpModel(m, x).ic}`).join(' · ') },
    ];
    $('rpModelKpis').innerHTML = k.map((x) => `<div class="kpi"><div class="k">${x.k}</div><div class="v ${x.c || ''}">${x.v}</div><div class="s">${x.s}</div></div>`).join('');
    chart('chRpQuint').setOption({
      textStyle: b.textStyle, tooltip: { ...b.tooltip, trigger: 'item', formatter: (p) => { const x = md.quint[p.dataIndex]; return `第 ${x.q} 組（${x.q === 5 ? '最看好' : x.q === 1 ? '最不看好' : ''}）<br>選股超額 ${pct(x.sel)}<br>淨報酬 ${pct(x.net)} · 勝率 ${pct(x.win, 0)}<br>${fmt(x.n)} 筆`; } },
      grid: { left: 8, right: 12, top: 16, bottom: 8, containLabel: true },
      xAxis: xCat(b, md.quint.map((x) => x.q === 1 ? '1 最不看好' : x.q === 5 ? '5 最看好' : String(x.q))),
      yAxis: yVal(b, 0, { scale: false, axisLabel: { color: b.text2, formatter: (v) => (v * 100).toFixed(1) + '%' } }),
      series: [{ type: 'bar', barMaxWidth: 36, data: md.quint.map((x) => ({ value: x[key], itemStyle: { color: x[key] >= 0 ? css('--sb-up') : css('--sb-down'), borderRadius: x[key] >= 0 ? [4, 4, 0, 0] : [0, 0, 4, 4] } })), label: { show: true, position: 'top', color: b.text, formatter: (p) => pct(p.value) } }],
    }, true);
    const strong = Math.abs(md.ic_t) >= 2;
    $('rpModelNote').textContent = `每天依模型分數把名單分 5 組，看之後 ${rp.h} 日的實際${rp.mk === 'tw' ? '選股超額（未扣成本、對等權平均）' : '對大盤超額（扣成本）'}。從 ${fmtD(md.from)} 起、共 ${fmt(md.n)} 筆，全部是訓練時沒看過的資料。` +
      (strong ? '' : ' IC 的 t 值未達 2，代表模型排序能力很弱，最高組勝過平均的差距可能只是運氣。');
    const ce = Object.entries(md.coef).filter(([k2]) => k2 !== '截距').map(([k2, v]) => { const [r, sub] = k2.split(':'); return { n: sub ? `${rpName(r)}・${sub}` : k2, v }; }).sort((a, c) => a.v - c.v);
    chart('chRpCoef').setOption({
      textStyle: b.textStyle, tooltip: { ...b.tooltip, trigger: 'item', formatter: (p) => `${esc(p.name)}<br>${pct(p.value)}` },
      grid: { left: 8, right: 48, top: 4, bottom: 8, containLabel: true },
      xAxis: { type: 'value', axisLabel: { color: b.text2, formatter: (v) => (v * 100).toFixed(1) + '%' }, splitLine: { lineStyle: { color: b.grid } } },
      yAxis: { type: 'category', data: ce.map((x) => x.n), axisLabel: { color: b.text, fontSize: 11 }, axisTick: { show: false }, axisLine: b.axisLine },
      series: [{ type: 'bar', barMaxWidth: 12, data: ce.map((x) => ({ value: x.v, itemStyle: { color: x.v >= 0 ? css('--sb-up') : css('--sb-down'), borderRadius: x.v >= 0 ? [0, 4, 4, 0] : [4, 0, 0, 4] } })), label: { show: true, position: 'right', color: b.text2, fontSize: 11, formatter: (p) => pct(p.value) } }],
    }, true);
    $('chRpCoef').style.height = Math.max(260, ce.length * 22 + 30) + 'px'; chart('chRpCoef').resize();
  }

  function renderRpRecent(m) {
    const F = m.recent_fields || [], ix = Object.fromEntries(F.map((f, i) => [f, i]));
    const sel = $('rpRecentSel');
    if (sel.dataset.mk !== rp.mk) {
      sel.innerHTML = '<option value="">全部報告</option>' + m.reports.map((r) => `<option value="${r.id}">${esc(r.name)}</option>`).join('');
      sel.dataset.mk = rp.mk; rp.recentR = ''; rp.page = 0;
    }
    const list = (m.recent || []).filter((x) => !rp.recentR || x[ix.r] === rp.recentR).sort((a, c) => (c[ix.d] > a[ix.d] ? 1 : c[ix.d] < a[ix.d] ? -1 : a[ix.rk] - c[ix.rk]));
    const P = 50, pages = Math.ceil(list.length / P);
    rp.page = Math.min(rp.page, Math.max(0, pages - 1));
    const g = (x, k) => x[ix[k]];
    const cols = [
      { h: '報告日', v: (x) => fmtD(g(x, 'd')) },
      { h: '報告', l: true, v: (x) => esc(rpName(g(x, 'r'))) },
      { h: '分組', l: true, v: (x) => esc(g(x, 'sub')) },
      { h: '股票', l: true, v: (x) => stkCell(g(x, 'c')) },
      { h: '進場日', v: (x) => g(x, 'ed') ? fmtDs(g(x, 'ed')) : '尚未' },
      { h: '1 日', v: (x) => pct(g(x, 'r1')), cls: (x) => cls(g(x, 'r1')) },
      { h: '5 日', v: (x) => pct(g(x, 'r5')), cls: (x) => cls(g(x, 'r5')) },
      { h: '5 日對大盤', v: (x) => pct(g(x, 'x5')), cls: (x) => cls(g(x, 'x5')) },
      { h: '至今（持有天數）', v: (x) => isNum(g(x, 'rt')) ? `${pct(g(x, 'rt'))} <span class="muted small">${g(x, 'nt')}天</span>` : '—', cls: (x) => cls(g(x, 'rt')) },
    ];
    $('rpRecent').innerHTML = table(cols, list.slice(rp.page * P, rp.page * P + P), { empty: '這段期間沒有點名紀錄' });
    let h = '';
    for (let i = 0; i < pages; i++) h += `<button class="btn small ${i === rp.page ? 'on' : ''}" data-p="${i}">${i + 1}</button>`;
    $('rpPager').innerHTML = pages > 1 ? h : '';
    $('rpPager').querySelectorAll('button').forEach((x) => x.addEventListener('click', () => { rp.page = +x.dataset.p; renderRpRecent(m); }));
  }

  // ================================================================ 新版算法 v2（獨立資料 picks_v2.json，跟原本的報告回測分開）
  const v2 = { h: '20' };
  const V2_FAC = { track: '報告戰績', liq: '法人成交規模', cap: '市值', cons: '報告共識', rev: '月營收年增', revind: '營收年增（同業相比）', mom20: '近 20 日漲幅', turn: '成交金額', marg: '融資增加', fpct: '外資持股增加', pe: '本益比' };
  async function renderV2() {
    if (!S.v2) {
      try { S.v2 = await getJSON('picks_v2.json'); }
      catch (e) { $('v2Body').hidden = true; $('v2Pending').hidden = false; $('v2Pending').innerHTML = '<div class="empty">v2 資料還沒產生（picks_v2.json）。排程跑過一次後就會出現。</div>'; return; }
    }
    const D = S.v2;
    $('v2Asof').textContent = `價格資料至 ${fmtD(D.meta.price_to)}`;
    safe('v2Kpis', () => renderV2Kpis(D)); safe('chV2Curve', () => renderV2Cmp(D)); safe('chV2Quint', () => renderV2Quint(D));
    safe('v2Adopt', () => renderV2Adopt(D)); safe('v2Fac', () => renderV2Fac(D)); safe('v2Today', () => renderV2Today(D));
    try { await renderEnh(); } catch (e) { console.error('enh', e); }
  }
  // ---- 權值股增強（enhanced.json）
  async function renderEnh() {
    if (!S.enh) {
      try { S.enh = await getJSON('enhanced.json'); } catch (e) { $('enhTbl').innerHTML = '<div class="empty">權值股增強資料還沒產生（enhanced.json）。</div>'; return; }
    }
    const E = S.enh, M = E.meta, st = E.strategies, b = base(), keys = ['three_d', 'mix_d', 'three', 'lgb', 'base'].filter((k) => st[k]);
    $('enhNote').textContent = `市值前 ${M.uni_n} 大 · 每月調整 · ${fmtD(M.first)} 起`;
    $('enhState').innerHTML = `本月 ${fmtD(M.rebal)} 調整，到 ${fmtD(M.price_to)} 加權指數 ${pct(M.mtd_tx)}。` + (M.defended_now === undefined ? '' : M.defended_now ? `<b class="down">調整日加權指數在 200 日線之下，防守版本這個月不加減碼。</b>` : `調整日加權指數在 200 日線之上，防守版本照常加減碼。`) + `「對基準」= 比只照市值配置多賺多少（扣成本，年化），這才是算法本身的貢獻。`;
    const tv = (t) => isNum(t) ? `<span class="muted small">t=${t.toFixed(1)}</span>` : '';
    const cols = [
      { h: '版本', l: true, v: (k) => `<b>${esc(st[k].label)}</b>` },
      { h: '年化報酬', v: (k) => `${pct(st[k].all.ann, 1)} <span class="muted small">大盤 ${pct(st[k].all.tx_ann, 1)}</span>` },
      { h: '對加權指數', v: (k) => pct(st[k].all.ex), cls: (k) => cls(st[k].all.ex) },
      { h: '對基準', v: (k) => k === 'base' ? '—' : `${pct(st[k].all.act)} ${tv(st[k].all.act_t)}`, cls: (k) => k === 'base' ? '' : cls(st[k].all.act) },
      { h: '前半／後半（對基準）', v: (k) => k === 'base' ? '—' : `${pct(st[k].all.act1)}／${pct(st[k].all.act2)}` },
      { h: '贏大盤月份', v: (k) => pct(st[k].all.hit, 0).replace('+', '') },
      { h: '最大回撤', v: (k) => pct(st[k].all.mdd, 1) },
      { h: '月換手', v: (k) => pct(st[k].all.turn, 0).replace('+', '') },
      { h: '上線後（月數・對大盤）', v: (k) => st[k].live ? `${st[k].live.n} 個月・${pct(st[k].live.ex)}` : '<span class="muted small">累積中</span>' },
    ];
    $('enhTbl').innerHTML = table(cols, keys);
    const c0 = st.base.curve, col = { three_d: rpColor(0), mix_d: rpColor(1), three: rpColor(2), lgb: rpColor(3), base: rpColor(4) };
    chart('chEnh').setOption({
      textStyle: b.textStyle, legend: b.legend, tooltip: { ...b.tooltip, valueFormatter: (v) => isNum(v) ? fmt(v, 1) : '—' },
      grid: { left: 8, right: 12, top: 30, bottom: 8, containLabel: true },
      xAxis: xCat(b, c0.d.map(fmtD)), yAxis: yVal(b),
      series: [...keys.map((k) => ({ type: 'line', name: st[k].label, data: st[k].curve.eq, showSymbol: false, lineStyle: { width: k.endsWith('_d') ? 2.5 : 1.5, color: col[k] }, itemStyle: { color: col[k] } })),
        { type: 'line', name: '加權指數', data: c0.tx, showSymbol: false, lineStyle: { width: 1.5, type: 'dashed', color: css('--s-bench') }, itemStyle: { color: css('--s-bench') } }],
    }, true);
    const yrs = Object.keys(st.three.all.years);
    $('enhYears').innerHTML = table([{ h: '年度對加權指數', l: true, v: (k) => esc(st[k].label) }, ...yrs.map((y) => ({ h: y, v: (k) => pct(st[k].all.years[y]?.ex, 1), cls: (k) => cls(st[k].all.years[y]?.ex) }))], keys);
    const imp = (M.lgb_importance || []).slice(0, 5).map((x) => `${x[0]} ${pct(x[1], 0).replace('+', '')}`).join('、');
    $('enhFoot').textContent = `「只照市值配置」本身就贏大盤，主要是名單用今天的大型股往回推（倖存者偏差）。三因子的因子是看過回測才挑的，改成每月滾動挑選時這個優勢幾乎消失，實際上線請預期只有 0～1%。防守版本：調整日加權指數在 200 日線之下就只照市值配置。混合版 = 5 個 LightGBM 平均和三因子各半。LightGBM 目前最重要的特徵：${imp}。`;
    const H2 = E.holdings.slice(0, 60);
    $('enhHoldNote').textContent = `${fmtD(M.rebal)} 調整 · 依市值排序前 60 檔（共 ${E.holdings.length} 檔）`;
    const tilt = (w, c) => isNum(w) && c ? w / c - 1 : null;
    $('enhHold').innerHTML = table([
      { h: '股票', l: true, v: (x) => `<a class="stk" href="#stock/${x.c}">${x.c} ${esc(x.n || nameOf(x.c))}</a>` },
      { h: '產業', l: true, v: (x) => esc(x.ind || '—') },
      { h: '市值比重', v: (x) => pct(x.capw, 2).replace('+', '') },
      { h: '三因子比重', v: (x) => `${pct(x.w3, 2).replace('+', '')} <span class="muted small">${pct(tilt(x.w3, x.capw), 0)}</span>`, cls: (x) => cls(tilt(x.w3, x.capw)) },
      { h: 'LightGBM 比重', v: (x) => `${pct(x.wl, 2).replace('+', '')} <span class="muted small">${pct(tilt(x.wl, x.capw), 0)}</span>`, cls: (x) => cls(tilt(x.wl, x.capw)) },
      { h: '三因子＋防守', v: (x) => isNum(x.wd3) ? `${pct(x.wd3, 2).replace('+', '')} <span class="muted small">${pct(tilt(x.wd3, x.capw), 0)}</span>` : '—', cls: (x) => cls(tilt(x.wd3, x.capw)) },
      { h: '混合＋防守', v: (x) => isNum(x.wmx) ? `${pct(x.wmx, 2).replace('+', '')} <span class="muted small">${pct(tilt(x.wmx, x.capw), 0)}</span>` : '—', cls: (x) => cls(tilt(x.wmx, x.capw)) },
      { h: '動能／營收／法人 百分位', v: (x) => `<span class="mono small">${x.f.mom12_1}／${x.f.rev}／${x.f.flow60}</span>` },
      { h: '本月以來', v: (x) => pct(x.mtd, 1), cls: (x) => cls(x.mtd) },
    ], H2);
  }

  function renderV2Kpis(D) {
    const m = D.models[v2.h], o = D.v1_same_days[v2.h], t = m.top || {}, ot = o.top || {};
    const ad = Object.keys(D.adopt_now[v2.h] || {});
    const k = [
      { k: '預測力 IC（v2／原本）', v: `${m.ic ?? '—'} ／ ${o.ic ?? '—'}`, c: 'sm', s: `v2 t=${m.ic_t} · 前半 ${m.ic1}／後半 ${m.ic2}` },
      { k: `前 20% 對加權指數（${v2.h} 日）`, v: pct(t.avg), c: cls(t.avg), s: `原本模型 ${pct(ot.avg)} · 扣成本` },
      { k: '前半段／後半段', v: `${pct(t.h1, 1)}／${pct(t.h2, 1)}`, c: 'sm', s: `原本 ${pct(ot.h1, 1)}／${pct(ot.h2, 1)}` },
      { k: '前 20% 勝率', v: pct(m.top_win, 0).replace('+', ''), s: `${m.days} 個進場日 · ${fmtD(m.from)} 起` },
      { k: '目前採用的因子', v: ad.length ? ad.map((x) => V2_FAC[x] || x).join('、') : '（歷史不足，等權）', c: 'sm', s: '每天依過去表現自動決定' },
    ];
    $('v2Kpis').innerHTML = k.map((x) => `<div class="kpi"><div class="k">${x.k}</div><div class="v ${x.c || ''}">${x.v}</div><div class="s">${x.s}</div></div>`).join('');
  }
  function renderV2Cmp(D) {
    const b = base();
    const rows = D.meta.hs.map((h) => ({ h, a: D.models[h], o: D.v1_same_days[h] }));
    const line = (x) => { const t = x.top || {}; return `${pct(t.avg)} ${tval(t.t)}`; };
    const cols = [
      { h: '持有', v: (x) => `${x.h} 日`, cls: () => 'mono' },
      { h: 'v2 IC', v: (x) => `${x.a.ic ?? '—'} <span class="muted small">(${x.a.ic1}／${x.a.ic2})</span>` },
      { h: '原本 IC', v: (x) => `${x.o.ic ?? '—'} <span class="muted small">(${x.o.ic1}／${x.o.ic2})</span>` },
      { h: 'v2 前 20% 對大盤', v: (x) => line(x.a), cls: (x) => cls(x.a.top?.avg) },
      { h: '原本 前 20% 對大盤', v: (x) => line(x.o), cls: (x) => cls(x.o.top?.avg) },
      { h: 'v2 前半／後半', v: (x) => `${pct(x.a.top?.h1)}／${pct(x.a.top?.h2)}` },
      { h: 'v2＋大盤濾網', v: (x) => x.a.top_up ? `${pct(x.a.top_up.avg)}` : '—', cls: (x) => cls(x.a.top_up?.avg) },
      { h: '上線後', v: (x) => x.a.live ? `${x.a.live.days} 天・${pct(x.a.live.avg)}` : '<span class="muted small">累積中</span>' },
    ];
    $('v2Cmp').innerHTML = table(cols, rows);
    $('v2CmpNote').textContent = `括號內是前半段／後半段 IC · 從 ${fmtD(D.models[v2.h].from)} 起`;
    const a = D.models[v2.h].curve, o = D.v1_same_days[v2.h].curve;
    if (!a) { chart('chV2Curve').clear(); return; }
    const dates = a.dates, idx = Object.fromEntries(dates.map((d, i) => [d, i]));
    const al = (c, key) => { const out = new Array(dates.length).fill(null); if (c) c.dates.forEach((d, i) => { if (idx[d] !== undefined) out[idx[d]] = c[key][i]; }); return out; };
    chart('chV2Curve').setOption({
      textStyle: b.textStyle, legend: b.legend, tooltip: { ...b.tooltip, valueFormatter: (v) => isNum(v) ? fmt(v, 1) : '—' },
      grid: { left: 8, right: 12, top: 30, bottom: 8, containLabel: true },
      xAxis: xCat(b, dates.map(fmtD)), yAxis: yVal(b),
      series: [
        { type: 'line', name: 'v2 前 20%', data: al(a, 'eq'), showSymbol: false, lineStyle: { width: 2, color: rpColor(0) }, itemStyle: { color: rpColor(0) } },
        { type: 'line', name: '原本模型 前 20%', data: al(o, 'eq'), showSymbol: false, connectNulls: true, lineStyle: { width: 2, color: rpColor(1) }, itemStyle: { color: rpColor(1) } },
        { type: 'line', name: '加權指數', data: al(a, 'bench'), showSymbol: false, lineStyle: { width: 1.5, type: 'dashed', color: css('--s-bench') }, itemStyle: { color: css('--s-bench') } },
      ],
    }, true);
    $('v2CurveNote').textContent = `v2 ${pct(a.ret)}（最大回撤 ${pct(a.mdd)}）；原本模型 ${pct(o?.ret)}（最大回撤 ${pct(o?.mdd)}）；加權指數 ${pct(a.bret)}。每天買進當天分數前 20%，各持有 ${v2.h} 日。`;
  }
  function renderV2Quint(D) {
    const m = D.models[v2.h], b = base(), q = m.quint;
    $('v2QuintNote').textContent = `${v2.h} 日 · 扣成本對加權指數`;
    chart('chV2Quint').setOption({
      textStyle: b.textStyle, tooltip: { ...b.tooltip, trigger: 'item', formatter: (p) => { const x = q[p.dataIndex]; return `第 ${x.q} 組<br>對加權指數 ${pct(x.avg)}<br>前半 ${pct(x.h1)}／後半 ${pct(x.h2)}`; } },
      grid: { left: 8, right: 12, top: 20, bottom: 8, containLabel: true },
      xAxis: xCat(b, q.map((x) => x.q === 1 ? '1 最低' : x.q === 5 ? '5 最高' : String(x.q))),
      yAxis: yVal(b, 0, { scale: false, axisLabel: { color: b.text2, formatter: (v) => (v * 100).toFixed(1) + '%' } }),
      series: [{ type: 'bar', barMaxWidth: 36, data: q.map((x) => ({ value: x.avg, itemStyle: { color: x.avg >= 0 ? css('--sb-up') : css('--sb-down'), borderRadius: x.avg >= 0 ? [4, 4, 0, 0] : [0, 0, 4, 4] } })), label: { show: true, position: 'top', color: b.text, formatter: (p) => pct(p.value) } }],
    }, true);
  }
  function renderV2Adopt(D) {
    const now = D.adopt_now[v2.h] || {}, sh = D.models[v2.h].adopt_share || {};
    const rows = D.factors.map((f) => ({ f, w: now[f.id], s: sh[f.id] }));
    $('v2Adopt').innerHTML = table([
      { h: '因子', l: true, v: (x) => esc(x.f.name) },
      { h: '現在', l: true, v: (x) => x.w === 1 ? '<span class="vd good">採用</span>' : x.w === -1 ? '<span class="vd bad">反向採用</span>' : (x.f.by_h[v2.h].days < D.meta.min_hist ? '<span class="vd meh">資料累積中</span>' : '<span class="muted small">未達門檻</span>') },
      { h: '歷史上被採用的天數比例', v: (x) => isNum(x.s) ? pct(x.s, 0).replace('+', '') : '—' },
    ], rows);
  }
  function renderV2Fac(D) {
    const h = v2.h;
    $('v2FacNote').textContent = `${h} 日 · 每個因子單獨排序`;
    const cols = [
      { h: '因子', l: true, v: (x) => `<b>${esc(x.name)}</b><div class="muted small">${esc(x.desc)}</div>`, cls: () => 'wrap' },
      { h: '資料起點', v: (x) => x.by_h[h].from ? fmtD(x.by_h[h].from) : '—', cls: () => 'mono' },
      { h: '天數', v: (x) => fmt(x.by_h[h].days) },
      { h: 'IC', v: (x) => `${x.by_h[h].ic ?? '—'} ${tval(x.by_h[h].ic_t)}`, cls: (x) => cls(x.by_h[h].ic) },
      { h: '前半／後半 IC', v: (x) => `${x.by_h[h].ic1 ?? '—'}／${x.by_h[h].ic2 ?? '—'}` },
      { h: '前 20% 對大盤', v: (x) => pct(x.by_h[h].top?.avg), cls: (x) => cls(x.by_h[h].top?.avg) },
      { h: '後 20% 對大盤', v: (x) => pct(x.by_h[h].bot?.avg), cls: (x) => cls(x.by_h[h].bot?.avg) },
    ];
    $('v2Fac').innerHTML = table(cols, D.factors);
  }
  function renderV2Today(D) {
    const rows = D.today, h = v2.h, nm = (id) => (D.report_names || {})[id] || id;
    if (!rows.length) { $('v2Today').innerHTML = '<div class="empty">沒有最新名單</div>'; return; }
    const ds = [...new Set(rows.flatMap((x) => x.reports.map((r) => r.d)))].sort();
    $('v2TodayNote').textContent = `報告日 ${ds.map(fmtDs).join('、')} · 共 ${rows.length} 檔 · ${h} 日分數`;
    const sorted = rows.slice().sort((a, c) => (c.score[h] ?? -1) - (a.score[h] ?? -1));
    const fp = (x, k) => isNum(x.fp?.[k]) ? x.fp[k] : '—';
    const cols = [
      { h: '分數', l: true, v: (x) => `<span class="scorebar"><i style="width:${Math.max(2, (x.score[h] ?? 0) * 0.6)}px"></i><b>${x.score[h] ?? '—'}</b></span>` },
      { h: '股票', l: true, v: (x) => `<a class="stk" href="#stock/${x.c}">${x.c} ${esc(x.n || nameOf(x.c))}</a>` },
      { h: '產業', l: true, v: (x) => esc(x.ind || '—') },
      { h: '被哪些報告點名', l: true, cls: () => 'wrap', v: (x) => x.reports.map((r) => `<span class="rtag" title="${fmtD(r.d)} 第 ${r.rk} 名">${esc(nm(r.r))}・${esc(r.sub)}</span>`).join('') },
      { h: '市值（億）', v: (x) => fmt(x.cap) },
      { h: '營收年增（3 月平均）', v: (x) => isNum(x.rev) ? x.rev.toFixed(1) + '%' : '—', cls: (x) => cls(x.rev) },
      { h: '5 日融資變化', v: (x) => isNum(x.marg) ? x.marg.toFixed(2) + '%' : '—' },
      { h: '5 日外資持股變化', v: (x) => isNum(x.fpct) ? (x.fpct > 0 ? '+' : '') + x.fpct.toFixed(2) : '—' },
      { h: '本益比', v: (x) => isNum(x.pe) ? x.pe.toFixed(1) : '—' },
      { h: '戰績／規模／市值／營收 百分位', v: (x) => `<span class="mono small">${fp(x, 'track')}／${fp(x, 'liq')}／${fp(x, 'cap')}／${fp(x, 'rev')}</span>` },
    ];
    $('v2Today').innerHTML = table(cols, sorted);
    $('v2TodayFoot').innerHTML = `分數 = 目前採用因子在這一期名單裡百分位的平均，再換成名單內百分位（100 = 最看好）。目前大盤${D.meta.mkt_up_now ? '在 20 日均線之上' : '<b class="down">在 20 日均線之下</b>'}。報告分組含「偏空」「反轉候選（風險）」等，請一併看標籤。<b>不是買賣訊號</b>。`;
  }

  // ================================================================ 大盤燈號與個股籌碼標籤
  // 進場與否只看 20 日均線（和精選名單同一條規則）；趨勢分沿用電腦版「大盤策略」的算法
  function renderLight() {
    const j = S.lastPx, b = S.bench, el = $('mktLight');
    const ma = (n, k) => { let t = 0; for (let q = k - n + 1; q <= k; q++) t += b[q]; return t / n; };
    if (j < 65 || !isNum(ma(60, j - 5))) return;
    const m20 = ma(20, j), m60 = ma(60, j), ok = b[j] > m20;
    const T = (ok ? 1 : -1) + (b[j] > m60 ? 1 : -1) + (m20 > ma(20, j - 5) ? 1 : -1);
    const state = T >= 2 ? '多頭' : T <= -2 ? '空頭' : '盤整／轉折';
    const vs = (m, n) => `${n} 日線 ${fmt(m)} 之${b[j] > m ? '上' : '下'}`;
    el.className = 'mkt-light ' + (ok ? 'go' : 'stop');
    el.innerHTML = `<b class="lamp">${ok ? '可以進場' : '先不進場'}</b><span>趨勢判斷：<b>${state}</b></span>`
      + `<span class="muted">${fmtD(S.dates[j])} ${S.benchName} ${fmt(b[j])}，在 ${vs(m20, 20)}、${vs(m60, 60)}</span>`;
    el.hidden = false;
  }
  // 讀不到就當作沒有標籤，不影響原本的頁面
  const loadLabels = () => S.lab || (S.lab = getJSON('labels.json').catch(() => null));
  const LABELS = {
    clean: { n: '融資減＋法人買', t: (v) => `近 5 日融資 ${v[0]}%，外資＋投信買超 ${v[1]} 億` },
    follow: { n: '跟單分點買超', t: (v) => `過去跟單有賺的 ${v[1]} 個分點，當天合計買超約 ${v[0]} 億` },
    fcost: { n: '低於外資成本', t: (v) => `外資推估成本 ${v[0]}，現價低 ${Math.abs(v[1])}%，近 20 日仍買超` },
    tcost: { n: '低於投信成本', t: (v) => `投信推估成本 ${v[0]}，現價低 ${Math.abs(v[1])}%，近 20 日仍買超` },
  };
  const labelTags = (lab, c) => Object.entries(LABELS).filter(([k]) => lab?.s[c]?.[k])
    .map(([k, L]) => `<span class="rtag" title="${esc(L.t(lab.s[c][k]))}">${L.n}</span>`).join('');
  // 標籤的資料日和名單不同時要說明，避免把舊資料當成當天的
  const labelLate = (lab, d) => Object.entries(LABELS).filter(([k]) => lab.meta.asof[k] !== d)
    .map(([k, L]) => `${L.n}（${lab.meta.asof[k] ? `資料到 ${fmtD(lab.meta.asof[k])}` : '還沒有資料'}）`).join('、');

  // ================================================================ 精選名單（獨立資料 select.json）
  async function renderSelect() {
    if (!S.sel) {
      try { S.sel = await getJSON('select.json'); }
      catch (e) { $('seBody').hidden = true; $('sePending').hidden = false; $('sePending').innerHTML = '<div class="empty">精選名單還沒產生（select.json）。排程跑過一次後就會出現。</div>'; return; }
    }
    const D = S.sel, M = D.meta, lab = await loadLabels();
    $('seAsof').textContent = `資料至 ${fmtD(M.last)}`;
    $('seMkt').className = 'note' + (M.mkt_up ? '' : ' warn');
    $('seMkt').innerHTML = `加權指數 ${fmt(M.tx)}，20 日均線 ${fmt(M.tx_ma)}：` + (M.mkt_up ? '<b>大盤在均線之上</b>，下面是精選名單。' : '<b>⚠️ 大盤在均線之下，今天沒有精選</b>。下面只是觀察名單，不建議進場。');
    const today = D.signals.filter((x) => x.d === M.last);
    $('seTodayTitle').textContent = M.mkt_up ? '最新精選' : '最新觀察名單';
    $('seTodayNote').textContent = `${fmtD(M.last)} 收盤後 · 從 ${M.n_all} 檔點名中選出 ${today.length} 檔` + (M.missing.length ? ` · 還沒收到：${M.missing.map((r) => M.reports[r]).join('、')}，名單可能再變` : '');
    const tags = (x) => x.by.map(([r, sub]) => `<span class="rtag">${esc(M.reports[r] || r)}・${esc(sub)}</span>`).join('');
    const cols = [
      { h: '名次', v: (x) => x.rk },
      { h: '股票', l: true, v: (x) => stkLink(x.c) },
      { h: '產業', l: true, v: (x) => esc(indOf(x.c) || '—') },
      { h: '分數', v: (x) => x.score },
      { h: '收盤', v: (x) => fmt(x.p, 2) },
      { h: '近 20 日漲幅', v: (x) => pct(x.r20, 1), cls: (x) => cls(x.r20) },
      { h: '日均成交', v: (x) => isNum(x.turn) ? `${fmt(x.turn, 1)} 億` : '—' },
      { h: '營收年增', v: (x) => isNum(x.rev) ? `${x.rev > 0 ? '+' : ''}${fmt(x.rev, 0)}%${x.rev >= 300 ? ' 以上' : ''}` : '—', cls: (x) => cls(x.rev) },
      ...(lab ? [{ h: '籌碼標籤', l: true, cls: () => 'wrap', v: (x) => labelTags(lab, x.c) || '—' }] : []),
      { h: '當天報告點名', l: true, cls: () => 'wrap', v: tags },
    ];
    const late = lab && labelLate(lab, M.last);
    $('seLab').innerHTML = lab ? `<b>籌碼標籤只供參考，不影響名單與排名。</b>回測裡拿它們再篩一次，沒有比較好。${late ? `日期不同的標籤：${late}。` : ''}` : '';
    $('seToday').innerHTML = table(cols, today, { empty: '這一天沒有股票通過全部條件' });
    $('seDisp').innerHTML = seDisposed(M);
    $('seLiveNote').textContent = `${fmtD(M.start)} 起的名單`;
    $('seLive').innerHTML = seCompare(D.live) || '<div class="empty">上線後的名單最快要 5 個交易日才有成績，累積中</div>';
    $('seBtNote').textContent = `${fmtD(M.bt_from)}～${fmtD(M.start)} 之前`;
    $('seBt').innerHTML = seCompare(D.backtest) || '<div class="empty">沒有資料</div>';
    if (D.exits) {
      $('seExLive').innerHTML = seExits(D.exits.live, M) || `<p class="muted small">上線後：名單要滿 ${M.hold} 個交易日才算成績，累積中。</p>`;
      $('seExBt').innerHTML = seExits(D.exits.backtest, M) || '<div class="empty">沒有資料</div>';
    }
    $('seExCard').hidden = !D.exits;
    boHist('se', D.signals, M.start, [cols[1], cols[3], cols[8]], D.exits ? [
      { h: '停損價', v: (x) => x.stop ? fmt(x.stop.p, 2) : '—' },
      { h: `停損 ${Math.round(M.stop * 100)}% 結果`, v: (x) => seStop(x, M), cls: (x) => cls(x.stop?.net) },
    ] : []);
  }
  // 單筆的停損狀態：抱著／觸發待賣／已停損／抱滿
  function seStop(x, M) {
    const s = x.stop, sub = (t) => ` <span class="muted small">${t}</span>`;
    if (!s) return '—';
    if (s.hit && !s.out) return `<b class="down">已觸發</b>${sub(`${fmtD(s.hit)} 跌破，下個交易日賣`)}`;
    if (s.out) return pct(s.net, 1) + sub(s.hit ? `${fmtD(s.out)} 停損` : `抱滿 ${M.hold} 日`);
    return '<span class="muted small">未觸發</span>';
  }
  // 同一批股票：抱滿 vs 停損並排；完全沒有成績時回傳空字串
  function seExits(R, M) {
    const p = (x) => `${Math.round(x * 100)}%`, names = { hold: `抱滿 ${M.hold} 日`, stop: `<b>停損 ${p(M.stop)}（採用）</b>`, alt: `停損 ${p(M.stop_alt)}（比較用）` };
    const rows = ['up', 'down'].filter((u) => R[u].hold.days).flatMap((u) => ['hold', 'stop', 'alt'].map((k) => ({ u, k, r: R[u][k] })));
    if (!rows.length) return '';
    return table([
      { h: '大盤', l: true, v: (x) => x.u === 'up' ? '均線上（精選）' : '均線下（觀察）' },
      { h: '出場方式', l: true, v: (x) => names[x.k] },
      { h: '平均報酬', v: (x) => pct(x.r.net, 1), cls: (x) => cls(x.r.net) },
      { h: '勝率', v: (x) => `${(x.r.win * 100).toFixed(0)}%` },
      { h: '對大盤', v: (x) => pct(x.r.tx, 1), cls: (x) => cls(x.r.tx) },
      { h: '最慘 5% 平均', v: (x) => pct(x.r.worst, 1), cls: (x) => cls(x.r.worst) },
      { h: '虧超過 20%', v: (x) => `${(x.r.big * 100).toFixed(1)}%` },
      { h: '平均持有', v: (x) => `${x.r.held.toFixed(1)} 日` },
      { h: '樣本', v: (x) => `${x.r.n} 筆・${x.r.days} 天` },
    ], rows);
  }
  // 當天點名中因處置而排除的股票；當天傍晚的公告還沒抓到時要說明，避免誤以為已經排除乾淨
  const dispLateMk = (ck, d) => ['TWSE', 'TPEx'].filter((k) => !ck[k] || ck[k] < `${fmtD(d)} 18:00`);
  function dispLate(ck = {}, d) {
    const name = { TWSE: '上市', TPEx: '上櫃' }, late = dispLateMk(ck, d);
    return late.length ? ` <b>⚠️ ${late.map((k) => `${name[k]}處置公告${ck[k] ? `只更新到 ${ck[k]}` : '還沒有資料'}`).join('、')}</b>，名單可能還有剛被處置的股票，買進前請自行確認。` : '';
  }
  function seDisposed(M) {
    const late = dispLateMk(M.disp_checked || {}, M.last);
    const list = (M.disposed || []).map(([c, end]) => `${stkLink(c)}（處置到 ${fmtD(end)}）`).join('、');
    return (list ? `<b>處置中，已排除</b>：${list}。` : late.length ? '' : '這一天的點名中沒有處置股。')
      + dispLate(M.disp_checked, M.last);
  }
  // 精選／綜合推薦／綜合推薦主攻並排，大盤在均線上、下分開；完全沒有成績時回傳空字串
  function seCompare(R) {
    const names = { up: { sel: '精選名單', reco: '綜合推薦（全部）', main: '綜合推薦（只看主攻）' }, down: { sel: '觀察名單', reco: '綜合推薦（全部）', main: '綜合推薦（只看主攻）' } };
    const rows = ['up', 'down'].filter((u) => R[u].sel['5'].days).flatMap((u) => ['sel', 'reco', 'main'].map((k) => ({ u, k, r: R[u][k] })));
    if (!rows.length) return '';
    return table([
      { h: '大盤', l: true, v: (x) => x.u === 'up' ? '均線上' : '均線下' },
      { h: '名單', l: true, v: (x) => x.k === 'sel' ? `<b>${names[x.u][x.k]}</b>` : names[x.u][x.k] },
      ...['5', '10', '20'].flatMap((h) => [
        { h: `${h} 日報酬`, v: (x) => x.r[h].days ? `${pct(x.r[h].net, 1)} <span class="muted small">勝率 ${(x.r[h].win * 100).toFixed(0)}%・${x.r[h].days} 天</span>` : '<span class="muted small">累積中</span>', cls: (x) => cls(x.r[h].net) },
        { h: `${h} 日對大盤`, v: (x) => pct(x.r[h].tx, 1), cls: (x) => cls(x.r[h].tx) },
      ]),
    ], rows);
  }

  // ================================================================ 起漲訊號（獨立資料 breakout.json）
  async function renderBreakout() {
    if (!S.bo) {
      try { S.bo = await getJSON('breakout.json'); }
      catch (e) { $('boBody').hidden = true; $('boPending').hidden = false; $('boPending').innerHTML = '<div class="empty">起漲訊號還沒產生（breakout.json）。排程跑過一次後就會出現。</div>'; return; }
    }
    const D = S.bo, M = D.meta;
    $('boAsof').textContent = `個股資料至 ${fmtD(M.last)}`;
    $('boMkt').className = 'note' + (M.mkt_up ? '' : ' warn');
    $('boMkt').innerHTML = `加權指數 ${fmt(M.tx)}，60 日均線 ${fmt(M.tx_ma)}：` + (M.mkt_up ? '<b>大盤在均線之上</b>，符合回測中突破較有效的環境。' : '<b>⚠️ 大盤在均線之下</b>，過去在這種環境突破，之後跌 10% 的機率明顯較高，名單請保守看待。');
    const tags = (x) => x.by.length ? x.by.map(([r, sub]) => `<span class="rtag">${esc(r)}・${esc(sub)}</span>`).join('') : '<span class="muted small">沒有</span>';
    const cols = [
      { h: '股票', l: true, v: (x) => stkLink(x.c) },
      { h: '產業', l: true, v: (x) => esc(indOf(x.c) || '—') },
      { h: '收盤', v: (x) => fmt(x.p, 2) },
      { h: '當日漲幅', v: (x) => pct(x.r1, 1), cls: (x) => cls(x.r1) },
      { h: '量能（倍）', v: (x) => fmt(x.vr, 1) },
      { h: '近 20 日漲幅', v: (x) => pct(x.r20, 1), cls: (x) => cls(x.r20) },
      { h: '近 5 日報告點名', l: true, cls: () => 'wrap', v: tags },
    ];
    const today = D.signals.filter((x) => x.d === M.last);
    $('boTodayNote').textContent = `${fmtD(M.last)} 收盤後 · ${today.length} 檔`;
    $('boToday').innerHTML = table(cols, today, { empty: '這一天沒有股票同時符合全部條件' });

    boLive('bo', D.live, M.start, { all: '全部', picked: '有報告點名', other: '沒有報告點名' });
    boHist('bo', D.signals, M.start, [cols[0], cols[4], cols[6]]);

    const RB = D.rebound;
    if (!RB) { $('rbToday').innerHTML = '<div class="empty">跌深反彈還沒產生。排程跑過一次後就會出現。</div>'; return; }
    const vol = { h: '量能（倍）', v: (x) => `${x.vr >= RB.vol ? '<span class="rtag">爆量</span> ' : ''}${fmt(x.vr, 1)}` };
    const dd = { h: '60 日高低點跌幅', v: (x) => pct(x.dd, 0), cls: (x) => cls(x.dd) };
    const rbToday = RB.signals.filter((x) => x.d === M.last);
    $('rbTodayNote').textContent = `${fmtD(M.last)} 收盤後 · ${rbToday.length} 檔${rbToday.length > 50 ? '，只列量能最大的 50 檔' : ''}`;
    $('rbToday').innerHTML = table([cols[0], cols[1], cols[2], cols[3], dd,
      { h: '離低點已漲', v: (x) => pct(x.up_low, 0), cls: (x) => cls(x.up_low) }, vol, cols[6]], rbToday.slice(0, 50), { empty: '這一天沒有股票符合條件' });
    boLive('rb', RB.live, RB.start, { all: '全部', big: '爆量（3 倍以上）', other: '沒有爆量' });
    boHist('rb', RB.signals, RB.start, [cols[0], dd, vol, cols[6]]);
  }
  // 上線後成績表（盤整突破 bo、跌深反彈 rb 共用）
  function boLive(id, L, start, names) {
    const g = (k, h) => L[k].by_h[h];
    $(id + 'LiveNote').textContent = `${fmtD(start)} 起的訊號`;
    const cell = (h, f) => (k) => g(k, h).n ? `${pct(g(k, h)[f])}` : '—';
    $(id + 'Live').innerHTML = L.all.n ? table([
      { h: '訊號', l: true, v: (k) => `<b>${names[k]}</b>` },
      { h: '訊號數', v: (k) => L[k].n },
      ...['5', '10', '20'].flatMap((h) => [
        { h: `${h} 日實際報酬`, v: (k) => g(k, h).n ? `${pct(g(k, h).net)} <span class="muted small">勝率 ${(g(k, h).win * 100).toFixed(0)}%・${g(k, h).n} 筆</span>` : '<span class="muted small">累積中</span>', cls: (k) => cls(g(k, h).net) },
        { h: `${h} 日對同池平均`, v: cell(h, 'pool'), cls: (k) => cls(g(k, h).pool) },
        { h: `${h} 日對加權指數`, v: cell(h, 'tx'), cls: (k) => cls(g(k, h).tx) },
      ]),
    ], Object.keys(names)) : '<div class="empty">上線後還沒有訊號，累積中</div>';
  }
  // 近期訊號與後續表現
  function boHist(id, signals, start, mid, extra = []) {
    const hist = signals.slice(0, 100), pf = (h) => ({ h: `${h} 日`, v: (x) => pct(x.perf[h]?.net, 1), cls: (x) => cls(x.perf[h]?.net) });
    $(id + 'HistNote').textContent = `最近 ${hist.length} 筆 · 報酬已扣成本`;
    $(id + 'Hist').innerHTML = table([
      { h: '訊號日', l: true, v: (x) => fmtD(x.d) + (x.d < start ? ' <span class="muted small">上線前</span>' : '') },
      ...mid,
      { h: '大盤', v: (x) => x.up ? '均線上' : '均線下' },
      { h: '進場價', v: (x) => x.ep ? fmt(x.ep, 2) : '<span class="muted small">待進場</span>' },
      pf('5'), pf('10'), pf('20'),
      { h: '目前（未扣成本）', v: (x) => x.now ? `${pct(x.now.ret, 1)} <span class="muted small">第 ${x.now.n} 日</span>` : '—', cls: (x) => cls(x.now?.ret) },
      { h: '期間最高', v: (x) => x.now ? pct(x.now.max, 1) : '—' },
      ...extra,
    ], hist, { empty: '還沒有訊號' });
  }

  // ================================================================ 路由與事件
  let current = null;
  // ================================================================ 產業鏈（台美股）
  const ind = { n: 20, chain: null, sel: null, sortK: null, sortDir: -1 };
  const SEG_CLS = ['s-up', 's-mid', 's-down'];
  const mkTag = (m) => `<span class="mk ${m}">${m === 'tw' ? '台' : '美'}</span>`;
  const fmtPx = (x) => isNum(x) ? x.toLocaleString('en-US', { minimumFractionDigits: x >= 1000 ? 0 : 2, maximumFractionDigits: x >= 1000 ? 0 : 2 }) : '—';

  function inLast(px) { let j = px.length - 1; while (j >= 0 && !(px[j] > 0)) j--; return j; }
  // 最近一個有價格的日子，往前 n 個交易日的漲跌
  function inRet(c, n) {
    const o = S.ind.stocks[c]; if (!o || !o.px.length) return NaN;
    const px = o.px, j = inLast(px); if (j < 0) return NaN;
    let k = j - n; while (k >= 0 && !(px[k] > 0)) k--;
    return k >= 0 && j - k <= n + 5 ? px[j] / px[k] - 1 : NaN;
  }
  function inOffHigh(c) {
    const o = S.ind.stocks[c]; if (!o || !o.px.length) return NaN;
    const j = inLast(o.px); const hi = Math.max(...o.px.filter((x) => x > 0));
    return j >= 0 && hi > 0 ? o.px[j] / hi - 1 : NaN;
  }
  function chainCodes(ch) {
    const seen = new Map();
    ch.segs.forEach((sg, si) => sg.nodes.forEach((nd) => nd.items.forEach((it) => {
      if (!seen.has(it.c)) seen.set(it.c, { c: it.c, si, seg: sg.name, node: nd.name, note: it.note || '' });
    })));
    return [...seen.values()];
  }
  function basketRet(codes, m, n) {
    const r = codes.filter((c) => S.ind.stocks[c]?.m === m).map((c) => inRet(c, n)).filter(isNum);
    return { v: r.length ? mean(r) : NaN, k: r.length };
  }
  // 等權指數：每天把鏈內個股的日報酬平均後累乘
  function basketIndex(codes, m) {
    const D = S.ind[m], T = D.dates.length, list = codes.map((c) => S.ind.stocks[c]).filter((o) => o && o.m === m && o.px.length);
    if (!list.length) return null;
    const out = new Array(T).fill(null); let lv = 100, started = false;
    for (let t = 1; t < T; t++) {
      const rs = []; for (const o of list) { const a = o.px[t - 1], b = o.px[t]; if (a > 0 && b > 0) rs.push(b / a - 1); }
      if (rs.length) { if (!started) { out[t - 1] = 100; started = true; } lv *= 1 + mean(rs); out[t] = lv; }
    }
    return out;
  }
  function inTwFlows(c) {
    const o = S.st && S.st[c]; if (!o) return null;
    let j = S.N - 1; while (j > 0 && !isNum(o.f[j])) j--;
    if (!isNum(o.f[j])) return null;
    return { f5: win(o.f, j, 5), f20: win(o.f, j, 20), i5: win(o.i, j, 5), i20: win(o.i, j, 20), d: S.dates[j] };
  }

  async function renderIndustry() {
    if (!S.ind) {
      try { S.ind = await getJSON('industry.json'); }
      catch (e) { $('inBody').hidden = true; $('inPending').hidden = false; $('inPending').innerHTML = '<div class="empty">產業鏈資料還沒產生（industry.json）。排程跑過一次後就會出現。</div>'; return; }
      const all = Object.entries(S.ind.stocks).sort((a, b) => (a[1].m === b[1].m ? a[0].localeCompare(b[0]) : a[1].m === 'tw' ? -1 : 1));
      $('inList').innerHTML = all.map(([c, o]) => `<option value="${esc(c)}">${esc(o.n)}（${o.m === 'tw' ? '台股' : '美股'}）</option>`).join('');
    }
    const D = S.ind;
    const [, chId, code] = location.hash.replace(/^#/, '').split('/');
    if (chId && D.chains.some((c) => c.id === chId)) ind.chain = chId;
    if (!ind.chain) ind.chain = D.chains[0].id;
    if (code && D.stocks[decodeURIComponent(code)]) ind.sel = decodeURIComponent(code);
    const tw = D.tw.dates, us = D.us.dates;
    $('inAsof').textContent = `台股至 ${fmtD(tw[tw.length - 1])}・美股至 ${us.length ? fmtD(us[us.length - 1]) : '—'}`;
    renderInChains(); renderInChain();
  }

  function inSetHash() {
    const h = `#industry/${ind.chain}` + (ind.sel ? `/${encodeURIComponent(ind.sel)}` : '');
    if (location.hash !== h) history.replaceState(null, '', h);
  }

  function renderInChains() {
    $('inChains').innerHTML = S.ind.chains.map((ch) => {
      const cs = chainCodes(ch).map((x) => x.c), t = basketRet(cs, 'tw', ind.n), u = basketRet(cs, 'us', ind.n);
      const ntw = cs.filter((c) => S.ind.stocks[c]?.m === 'tw').length;
      return `<button class="in-chain ${ch.id === ind.chain ? 'on' : ''}" data-id="${ch.id}">
        <div class="nm"><span class="ic">${ch.icon}</span>${esc(ch.name)}</div>
        <div class="rt"><span>${mkTag('tw')}<b class="${cls(t.v)}">${pct(t.v, 1)}</b></span><span>${mkTag('us')}<b class="${cls(u.v)}">${pct(u.v, 1)}</b></span></div>
        <div class="muted small">台股 ${ntw} 檔・美股 ${cs.length - ntw} 檔</div>
      </button>`;
    }).join('');
  }

  function chip(it, si) {
    const o = S.ind.stocks[it.c]; if (!o) return '';
    const r = inRet(it.c, ind.n);
    return `<button class="chip ${it.c === ind.sel ? 'on' : ''}" data-c="${esc(it.c)}" title="${esc(o.n)}${it.note ? '：' + esc(it.note) : ''}">
      ${mkTag(o.m)}<span class="cd">${esc(it.c)}</span><span class="nm">${esc(o.n.replace(/ [A-Za-z].*$/, ''))}</span><span class="r ${cls(r)}">${o.px.length ? pct(r, 1) : '—'}</span>
      ${it.note ? `<span class="nt">${esc(it.note)}</span>` : ''}</button>`;
  }

  function renderInChain() {
    const ch = S.ind.chains.find((c) => c.id === ind.chain);
    const codes = chainCodes(ch);
    if (!ind.sel || !codes.some((x) => x.c === ind.sel)) ind.sel = codes[0].c;
    $('inTitle').innerHTML = `${ch.icon} ${esc(ch.name)}`;
    $('inDesc').textContent = ch.desc;
    // 個股多的環節給比較寬的欄位，並在桌機上分兩欄排
    const nItems = ch.segs.map((sg) => sg.nodes.reduce((a, nd) => a + nd.items.length, 0));
    const multi = ch.segs.map((sg, si) => sg.nodes.length > 3 && nItems[si] > 12);
    $('inFlow').style.setProperty('--in-cols', ch.segs.map((sg, si) => `minmax(0, ${multi[si] ? 1.8 : 1}fr)`).join(' 26px '));
    $('inFlow').innerHTML = ch.segs.map((sg, si) => `
      ${si ? '<div class="in-arrow" aria-hidden="true"></div>' : ''}
      <div class="in-seg ${SEG_CLS[si] || ''}">
        <div class="in-seg-h"><b>${esc(sg.name)}</b><span>${esc(sg.sub)}</span></div>
        <div class="in-nodes ${multi[si] ? 'multi' : ''}">
        ${sg.nodes.map((nd) => `<div class="in-node"><div class="in-node-h">${esc(nd.name)}</div><div class="chips">${nd.items.map((it) => chip(it, si)).join('')}</div></div>`).join('')}
        </div>
      </div>`).join('');
    safe('inStock', renderInStock);
    safe('chInChain', () => renderInChart(ch, codes));
    safe('inTable', () => renderInTable(ch, codes));
    inSetHash();
  }

  function inSelect(c) {
    ind.sel = c;
    document.querySelectorAll('#inFlow .chip').forEach((b) => b.classList.toggle('on', b.dataset.c === c));
    safe('inStock', renderInStock);
    inSetHash();
    if (window.innerWidth <= 860) $('inStockCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function renderInStock() {
    const c = ind.sel, o = S.ind.stocks[c], D = S.ind;
    if (!o) { $('inStock').innerHTML = '<div class="empty">點上方個股看介紹</div>'; return; }
    // 出現在哪些產業鏈
    const where = [];
    D.chains.forEach((ch) => ch.segs.forEach((sg) => sg.nodes.forEach((nd) => nd.items.forEach((it) => {
      if (it.c === c) where.push({ ch, sg, nd, note: it.note });
    }))));
    // 同一個次產業裡的另一市場個股（台美對照）
    const peers = new Map();
    where.filter((w) => w.ch.id === ind.chain).forEach((w) => w.nd.items.forEach((it) => {
      const p = D.stocks[it.c]; if (p && p.m !== o.m && !peers.has(it.c)) peers.set(it.c, it);
    }));
    const k = (lab, v, cl = '') => `<div class="kpi"><div class="k">${lab}</div><div class="v sm ${cl}">${v}</div></div>`;
    const j = o.px.length ? inLast(o.px) : -1;
    const r1 = inRet(c, 1), r5 = inRet(c, 5), r20 = inRet(c, 20), r60 = inRet(c, 60), oh = inOffHigh(c);
    let flows = '';
    if (o.m === 'tw') {
      const f = inTwFlows(c);
      if (f) flows = `<div class="in-flows small"><b>三大法人</b>（張，至 ${fmtDs(f.d)}）
        外資 5 日 <span class="${cls(f.f5)}">${sgn(f.f5)}</span>・20 日 <span class="${cls(f.f20)}">${sgn(f.f20)}</span>　
        投信 5 日 <span class="${cls(f.i5)}">${sgn(f.i5)}</span>・20 日 <span class="${cls(f.i20)}">${sgn(f.i20)}</span></div>`;
    }
    if (charts.chInStock) { charts.chInStock.dispose(); delete charts.chInStock; }  // 容器會重建，舊實例要丟掉
    const link = o.m === 'tw'
      ? `<a class="btn small" href="#stock/${c}">個股分析 →</a>`
      : `<a class="btn small" href="https://finance.yahoo.com/quote/${encodeURIComponent(c.replace('.', '-'))}" target="_blank" rel="noopener">Yahoo Finance ↗</a>`;
    $('inStock').innerHTML = `
      <div class="card-head in-stock-h">
        <h2>${mkTag(o.m)} <span class="mono">${esc(c)}</span> ${esc(o.n)}</h2>${link}
      </div>
      <div class="muted small">${o.m === 'tw' ? esc([o.mk, o.ind].filter(Boolean).join('・')) : '美股'}</div>
      <p class="in-intro">${esc(o.d)}</p>
      <div class="kpis tight in-kpis">
        ${k('收盤', j >= 0 ? fmtPx(o.px[j]) : '—')}${k('1 日', pct(r1), cls(r1))}${k('5 日', pct(r5), cls(r5))}${k('20 日', pct(r20), cls(r20))}${k('60 日', pct(r60), cls(r60))}${k('距一年高點', pct(oh, 1), cls(oh))}
      </div>
      ${flows}
      ${o.px.length ? '<div id="chInStock" class="chart in-mini"></div>' : '<div class="empty small">還沒有這檔的收盤價（下次排程會補抓）</div>'}
      <div class="in-where small"><b>在產業鏈中的位置</b>
        ${where.map((w) => `<a href="#" class="in-go ${w.ch.id === ind.chain ? 'cur' : ''}" data-id="${w.ch.id}">${w.ch.icon} ${esc(w.ch.name)} › ${esc(w.sg.name)} › ${esc(w.nd.name)}${w.note ? `（${esc(w.note)}）` : ''}</a>`).join('')}
      </div>
      ${peers.size ? `<div class="in-where small"><b>同環節的${o.m === 'tw' ? '美股' : '台股'}</b><div class="chips">${[...peers.values()].map((it) => chip(it)).join('')}</div></div>` : ''}`;
    if (o.px.length) safe('chInStock', () => renderInMini(o));
  }

  function renderInMini(o) {
    const D = S.ind[o.m], b = base(), N = 120;
    const s0 = Math.max(0, D.dates.length - N), dates = D.dates.slice(s0).map(fmtDs), px = o.px.slice(s0).map((x) => x || null);
    const p0 = px.find((x) => x), b0 = D.bench.slice(s0).find((x) => x);
    const bench = D.bench.slice(s0).map((x) => (x && p0 && b0 ? +(x / b0 * p0).toPrecision(5) : null));
    const ch = chart('chInStock');
    ch.setOption({
      textStyle: b.textStyle, animation: false,
      tooltip: Object.assign({}, b.tooltip, { valueFormatter: (v) => fmtPx(v) }),
      legend: Object.assign({}, b.legend, { data: ['收盤價', `${D.bench_name}（同起點）`] }),
      grid: { left: 8, right: 12, top: 30, bottom: 4, containLabel: true },
      xAxis: xCat(b, dates), yAxis: yVal(b),
      series: [
        { name: '收盤價', type: 'line', data: px, showSymbol: false, connectNulls: true, lineStyle: { width: 2, color: css('--sb-accent') }, itemStyle: { color: css('--sb-accent') },
          areaStyle: { color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [{ offset: 0, color: css('--sb-accent') + '33' }, { offset: 1, color: css('--sb-accent') + '00' }]) } },
        { name: `${D.bench_name}（同起點）`, type: 'line', data: bench, showSymbol: false, connectNulls: true, lineStyle: { width: 1.2, type: 'dashed', color: css('--s-bench') }, itemStyle: { color: css('--s-bench') } },
      ],
    }, true);
  }

  function renderInChart(ch, codes) {
    const D = S.ind, b = base(), cs = codes.map((x) => x.c);
    const toPts = (dates, arr) => dates.map((d, k) => [`${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`, arr[k] == null ? null : +arr[k].toFixed(2)]);
    const norm = (arr) => { const a0 = arr.find((x) => x > 0); return arr.map((x) => (x > 0 && a0 ? x / a0 * 100 : null)); };
    const twI = basketIndex(cs, 'tw'), usI = basketIndex(cs, 'us');
    const cTw = css('--sb-up'), cUs = css('--sb-accent');
    // 大盤用同色系但淡一點，圖例才分得出來
    const mix = (hex) => { const h = hex.replace('#', ''); if (h.length !== 6) return hex; const bg = css('--sb-surface').replace('#', ''); const ch = (s, i) => parseInt(s.slice(i, i + 2), 16); return '#' + [0, 2, 4].map((i) => Math.round(ch(h, i) * 0.5 + (bg.length === 6 ? ch(bg, i) : 255) * 0.5).toString(16).padStart(2, '0')).join(''); };
    const series = [];
    if (twI) series.push({ name: `台股 ${ch.name}`, data: toPts(D.tw.dates, twI), color: cTw, w: 2.2 });
    if (usI) series.push({ name: `美股 ${ch.name}`, data: toPts(D.us.dates, usI), color: cUs, w: 2.2 });
    series.push({ name: D.tw.bench_name, data: toPts(D.tw.dates, norm(D.tw.bench)), color: mix(cTw), w: 1.2, dash: true });
    if (D.us.dates.length) series.push({ name: 'S&P 500', data: toPts(D.us.dates, norm(D.us.bench)), color: mix(cUs), w: 1.2, dash: true });
    const c = chart('chInChain');
    c.setOption({
      textStyle: b.textStyle, animation: false,
      tooltip: Object.assign({}, b.tooltip, { valueFormatter: (v) => (v == null ? '—' : v.toFixed(1)) }),
      legend: Object.assign({}, b.legend, { type: 'scroll' }),
      grid: { left: 8, right: 14, top: 34, bottom: 8, containLabel: true },
      xAxis: { type: 'time', axisLine: b.axisLine, axisLabel: { color: b.text2, hideOverlap: true, formatter: '{MM}/{dd}' }, splitLine: { show: false } },
      yAxis: yVal(b),
      series: series.map((s) => ({ name: s.name, type: 'line', data: s.data, showSymbol: false, connectNulls: true, color: s.color, lineStyle: { width: s.w, type: s.dash ? 'dashed' : 'solid' } })),
    }, true);
    const last = (a) => { if (!a) return NaN; for (let k = a.length - 1; k >= 0; k--) if (a[k] != null) return a[k] / 100 - 1; return NaN; };
    $('inChainNote').innerHTML = `近一年：台股鏈 <b class="${cls(last(twI))}">${pct(last(twI), 1)}</b>、美股鏈 <b class="${cls(last(usI))}">${pct(last(usI), 1)}</b>（虛線為${esc(D.tw.bench_name)}與 S&amp;P 500）`;
  }

  function renderInTable(ch, codes) {
    const D = S.ind;
    const rows = codes.map((x) => {
      const o = D.stocks[x.c], j = o.px.length ? inLast(o.px) : -1;
      return Object.assign({}, x, { o, px: j >= 0 ? o.px[j] : NaN, r5: inRet(x.c, 5), r20: inRet(x.c, 20), r60: inRet(x.c, 60), oh: inOffHigh(x.c) });
    });
    const cols = [
      { h: '環節', l: 1, v: (r) => `<span class="in-sg ${SEG_CLS[r.si]}">${esc(r.seg)}</span> ${esc(r.node)}`, s: (r) => r.si * 100 },
      { h: '個股', l: 1, v: (r) => `${mkTag(r.o.m)} <a href="#" class="in-pick stk" data-c="${esc(r.c)}">${esc(r.c)} ${esc(r.o.n)}</a>`, s: (r) => r.c },
      { h: '收盤', v: (r) => fmtPx(r.px), s: (r) => r.px },
      { h: '5 日', v: (r) => pct(r.r5, 1), cls: (r) => cls(r.r5), s: (r) => r.r5 },
      { h: '20 日', v: (r) => pct(r.r20, 1), cls: (r) => cls(r.r20), s: (r) => r.r20 },
      { h: '60 日', v: (r) => pct(r.r60, 1), cls: (r) => cls(r.r60), s: (r) => r.r60 },
      { h: '距一年高點', v: (r) => pct(r.oh, 1), cls: (r) => cls(r.oh), s: (r) => r.oh },
      { h: '介紹', l: 1, v: (r) => esc(r.note ? `【${r.note}】${r.o.d}` : r.o.d), cls: () => 'wrap in-d' },
    ];
    if (ind.sortK != null && cols[ind.sortK]?.s) {
      const f = cols[ind.sortK].s, d = ind.sortDir;
      rows.sort((a, b) => { const x = f(a), y = f(b); const nx = typeof x === 'number' && !isNum(x), ny = typeof y === 'number' && !isNum(y); if (nx || ny) return nx - ny; return (x > y ? 1 : x < y ? -1 : 0) * d; });
    }
    $('inTable').innerHTML = table(cols, rows, { sortable: true });
    if (ind.sortK != null) { const th = $('inTable').querySelector(`th[data-k="${ind.sortK}"]`); if (th) th.innerHTML += ind.sortDir > 0 ? ' ▲' : ' ▼'; }
  }

  function bindIndustry() {
    seg('inRange', (d) => { if (!d.n) return; ind.n = +d.n; if (S.ind) { renderInChains(); renderInChain(); } });
    $('inChains').addEventListener('click', (e) => {
      const b = e.target.closest('.in-chain'); if (!b) return;
      ind.chain = b.dataset.id; ind.sortK = null;
      document.querySelectorAll('#inChains .in-chain').forEach((x) => x.classList.toggle('on', x === b));
      renderInChain();
    });
    const pick = (e) => {
      const b = e.target.closest('.chip, .in-pick'); if (b) { e.preventDefault(); inSelect(b.dataset.c); return true; }
      const g = e.target.closest('.in-go'); if (g) { e.preventDefault(); if (g.dataset.id !== ind.chain) { ind.chain = g.dataset.id; ind.sortK = null; renderInChains(); renderInChain(); $('inTitle').scrollIntoView({ behavior: 'smooth', block: 'center' }); } return true; }
      return false;
    };
    $('inFlow').addEventListener('click', pick);
    $('inStock').addEventListener('click', (e) => {
      const b = e.target.closest('.chip');
      if (b) { e.preventDefault(); inSelect(b.dataset.c); return; }
      pick(e);
    });
    $('inTable').addEventListener('click', (e) => {
      if (pick(e)) { $('inStockCard').scrollIntoView({ behavior: 'smooth', block: 'start' }); return; }
      const th = e.target.closest('th.sortable'); if (!th) return;
      const k = +th.dataset.k;
      if (ind.sortK === k) ind.sortDir = -ind.sortDir; else { ind.sortK = k; ind.sortDir = k <= 1 ? 1 : -1; }
      const ch = S.ind.chains.find((c) => c.id === ind.chain);
      renderInTable(ch, chainCodes(ch));
    });
    const go = () => {
      if (!S.ind) return;
      const q = $('inInput').value.trim(); if (!q) return;
      const st = S.ind.stocks, Q = q.toUpperCase();
      let c = st[Q] ? Q : Object.keys(st).find((x) => st[x].n === q) || Object.keys(st).find((x) => st[x].n.toUpperCase().includes(Q));
      if (!c) { $('inInput').setCustomValidity('產業鏈裡沒有這檔'); $('inInput').reportValidity(); return; }
      $('inInput').setCustomValidity('');
      const has = (ch) => chainCodes(ch).some((x) => x.c === c);
      const cur = S.ind.chains.find((x) => x.id === ind.chain);
      if (!has(cur)) { ind.chain = S.ind.chains.find(has).id; ind.sortK = null; }
      ind.sel = c; renderInChains(); renderInChain();
      $('inInput').value = ''; $('inStockCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
    };
    $('inInput').addEventListener('change', go);
    $('inInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
  }

  // ================================================================ 產業輪動（rotation.json，build/build_rotation.py）
  const rot = { mk: 'tw', sel: { tw: null, us: null }, sortK: 2, sortDir: -1 };
  const ST_CLS = ['st0', 'st1', 'st2', 'st3', 'st4', 'st5'];
  const stTag = (k) => `<span class="rot-st ${ST_CLS[k]}">${esc(S.rot.states[k])}</span>`;
  const rotG = (n) => S.rot[rot.mk].groups.find((g) => g.n === n);
  const pt = (x) => isNum(x) ? (x > 0 ? '+' : '') + x : '—';
  const warm = () => css('--sb-up'), cool = () => css('--sb-accent');

  async function renderRotation(name) {
    if (!S.rot) {
      try { S.rot = await getJSON('rotation.json'); }
      catch (e) { $('rotBody').hidden = true; $('rotPending').hidden = false; $('rotPending').innerHTML = '<div class="empty">產業輪動資料還沒產生（rotation.json）。排程跑過一次後就會出現。</div>'; return; }
      if (!S.rot.us) $('rotMk').hidden = true;
    }
    if (name) {
      const m = ['tw', 'us'].find((k) => S.rot[k] && S.rot[k].groups.some((g) => g.n === name));
      if (m) { rot.mk = m; rot.sel[m] = name; }
    }
    $('rotMk').querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.k === rot.mk));
    const D = S.rot[rot.mk], tw = rot.mk === 'tw';
    D.groups.sort((a, b) => b.q - a.q);
    if (!rot.sel[rot.mk]) rot.sel[rot.mk] = D.groups[0].n;
    const late = tw && D.flow_asof !== D.asof ? `，法人至 ${fmtDs(D.flow_asof)}` : '';
    $('inAsof').textContent = `資料至 ${fmtD(D.asof)}${late}`;
    $('rotUsNote').hidden = tw;
    safe('rotCards', renderRotCards);
    safe('chRotMap', renderRotMap);
    safe('rotDetail', renderRotDetail);
    safe('chRotHeat', renderRotHeat);
    safe('rotTable', renderRotTable);
    safe('rotBt', renderRotBt);
  }

  function renderRotCards() {
    const G = S.rot[rot.mk].groups, by = (f, d) => [...G].sort((a, b) => (f(b) - f(a)) * d);
    const li = (g, v, c) => `<button class="rot-li" data-g="${esc(g.n)}"><span>${esc(g.n)}</span><b class="${c}">${v}</b></button>`;
    const box = (t, sub, rows) => `<div class="card rot-card"><h2>${t}</h2><p class="muted small">${sub}</p>${rows.join('') || '<div class="muted small">目前沒有</div>'}</div>`;
    const chg = (g) => `${pt(g.dq)}`;
    $('rotCards').innerHTML =
      box('目前最強', '強度分 0～100', G.slice(0, 5).map((g) => li(g, g.q, ''))) +
      box('正在轉強', '強度分在前段，且 20 日內升最多', by((g) => g.dq, 1).filter((g) => g.st === 1).slice(0, 5).map((g) => li(g, chg(g), 'up'))) +
      box('正在轉弱', '20 日內強度分掉最多', by((g) => g.dq, -1).filter((g) => g.dq < -10).slice(0, 5).map((g) => li(g, chg(g), 'down'))) +
      box('低檔反彈', rot.mk === 'tw' ? '分數回升但仍在後段，過去多半續弱' : '分數回升但仍在後段', by((g) => g.dq, 1).filter((g) => g.st === 4).slice(0, 5).map((g) => li(g, chg(g), 'up')));
  }

  function renderRotMap() {
    const b = base(), D = S.rot[rot.mk], sel = rotG(rot.sel[rot.mk]), phone = window.innerWidth <= 860;
    const col = (g) => (g.st <= 2 ? warm() : g.st === 3 ? css('--s-bench') : cool());
    const mark = (axis, v) => ({ [axis]: v, lineStyle: { color: b.text2, type: 'dashed', width: 1, opacity: .55 }, label: { show: false } });
    const c = chart('chRotMap');
    c.setOption({
      textStyle: b.textStyle, animation: false,
      tooltip: Object.assign({}, b.tooltip, { trigger: 'item', formatter: (p) => { const g = rotG(p.data.g); return g ? `<b>${esc(g.n)}</b>　${esc(S.rot.states[g.st])}<br>強度分 ${g.q}・20 日變化 ${pt(g.dq)}<br>20 日漲跌 ${pct(g.r[20], 1)}・60 日 ${pct(g.r[60], 1)}` : ''; } }),
      grid: { left: 44, right: 16, top: 26, bottom: 42 },
      xAxis: { type: 'value', min: 0, max: 104, interval: 20, name: '強度分（越右越強）', nameLocation: 'middle', nameGap: 26, nameTextStyle: { color: b.text2 }, axisLine: b.axisLine, axisLabel: { color: b.text2, formatter: (v) => (v > 100 ? '' : v) }, splitLine: { show: false } },
      yAxis: Object.assign(yVal(b, 0, { scale: false }), { name: '20 日變化（越上升越快）' }),
      series: [
        { type: 'line', data: sel.trail.map((x) => ({ value: x, g: sel.n })), symbol: 'circle', symbolSize: 5, lineStyle: { width: 2, color: b.text }, itemStyle: { color: b.text }, z: 3 },
        { type: 'scatter', z: 4, symbolSize: (v, p) => (p.data.g === sel.n ? 17 : 11),
          data: D.groups.map((g) => ({ value: [g.q, g.dq], g: g.n, itemStyle: { color: col(g), borderColor: css('--sb-surface'), borderWidth: 2 }, label: { show: g.n === sel.n || (phone ? g.q > 85 || Math.abs(g.dq) > 45 : rot.mk === 'us' || g.st !== 3 && (g.q > 60 || g.st === 4 || Math.abs(g.dq) >= 20)), fontWeight: g.n === sel.n ? 700 : 400 } })),
          label: { show: true, position: 'top', color: b.text, fontSize: 11, formatter: (p) => p.data.g },
          labelLayout: { hideOverlap: true },
          markLine: { silent: true, symbol: 'none', data: [mark('xAxis', 60), mark('xAxis', 40), mark('yAxis', 0)] } },
      ],
    }, true);
    c.off('click'); c.on('click', (p) => { if (p.data && p.data.g) rotSelect(p.data.g); });
  }

  function renderRotDetail() {
    const D = S.rot[rot.mk], g = rotG(rot.sel[rot.mk]), tw = rot.mk === 'tw';
    const bar = (lab, v, note) => `<div class="rot-bar"><span>${lab}</span><i><u style="width:${v || 0}%"></u></i><b>${isNum(v) ? v : '—'}</b><em>${note}</em></div>`;
    if (charts.chRotLine) { charts.chRotLine.dispose(); delete charts.chRotLine; }
    $('rotDetail').innerHTML = `
      <div class="card-head"><h2>${esc(g.n)} ${stTag(g.st)}</h2><span class="muted small">${g.since >= 130 ? '超過半年' : `連續 ${g.since} 個交易日`}</span></div>
      <p class="rot-sum">強度分 <b>${g.q}</b>，5 日變化 <b class="${cls(g.dq5)}">${pt(g.dq5)}</b>、20 日變化 <b class="${cls(g.dq)}">${pt(g.dq)}</b></p>
      ${tw ? bar('趨勢', g.parts.trend, `20 日 ${pct(g.r[20], 1)}、60 日 ${pct(g.r[60], 1)}`) + bar('法人', g.parts.flow, `20 日 ${sgn(g.f20, 1)} 億`) + bar('營收', g.parts.rev, `年增中位數 ${sgn(g.rev, 1)}%`)
      : bar('趨勢', g.parts.trend, `20 日 ${pct(g.r[20], 1)}、60 日 ${pct(g.r[60], 1)}`)}
      <div id="chRotLine" class="chart rot-line"></div>
      <div id="rotMem" class="tbl-wrap rot-mem"></div>`;
    const cols = [
      { h: '個股', l: 1, v: (r) => tw ? stkLink(r[0]) : `<b>${esc(r[0])}</b>` },
      { h: '5 日', v: (r) => pct(r[2], 1), cls: (r) => cls(r[2]) }, { h: '20 日', v: (r) => pct(r[3], 1), cls: (r) => cls(r[3]) }, { h: '60 日', v: (r) => pct(r[4], 1), cls: (r) => cls(r[4]) },
    ];
    if (tw) cols.push({ h: '法人 20 日（億）', v: (r) => sgn(r[5], 1), cls: (r) => cls(r[5]) }, { h: '營收年增', v: (r) => isNum(r[6]) ? sgn(r[6], 0) + '%' : '—', cls: (r) => cls(r[6]) });
    $('rotMem').innerHTML = table(cols, g.mem);
    safe('chRotLine', () => {
      const b = base();
      chart('chRotLine').setOption({
        textStyle: b.textStyle, animation: false,
        tooltip: Object.assign({}, b.tooltip, { valueFormatter: (v) => fmt(v, 1) }),
        title: { text: '相對全部族群平均的走勢（半年前 = 100，往上代表跑贏）', textStyle: { fontSize: 12, fontWeight: 500, color: b.text2, fontFamily: css('--sb-font') }, left: 0, top: 0 },
        grid: { left: 4, right: 10, top: 28, bottom: 2, containLabel: true },
        xAxis: xCat(b, D.dates.map(fmtDs)), yAxis: yVal(b),
        series: [{ name: g.n, type: 'line', data: g.line, showSymbol: false, lineStyle: { width: 2, color: cool() }, itemStyle: { color: cool() },
          markLine: { silent: true, symbol: 'none', label: { show: false }, lineStyle: { color: b.text2, type: 'dashed', opacity: .6 }, data: [{ yAxis: 100 }] } }],
      }, true);
    });
  }

  function renderRotHeat() {
    const b = base(), D = S.rot[rot.mk], G = [...D.groups].reverse(), phone = window.innerWidth <= 860;
    const from = phone ? D.weeks.length - 13 : 0, wk = D.weeks.slice(from), data = [];
    G.forEach((g, y) => g.h.slice(from).forEach((v, x) => { if (isNum(v)) data.push([x, y, v]); }));
    $('chRotHeat').style.height = `${G.length * 19 + 74}px`;
    const c = chart('chRotHeat'); c.resize();
    c.setOption({
      textStyle: b.textStyle, animation: false,
      tooltip: Object.assign({}, b.tooltip, { trigger: 'item', formatter: (p) => `<b>${esc(G[p.data[1]].n)}</b><br>${fmtD(wk[p.data[0]])}　強度分 ${p.data[2]}` }),
      grid: { left: phone ? 122 : 160, right: 8, top: 24, bottom: 42 },
      xAxis: { type: 'category', data: wk.map(fmtDs), position: 'top', axisLine: { show: false }, axisTick: { show: false }, axisLabel: { color: b.text2, fontSize: 11, hideOverlap: true } },
      yAxis: { type: 'category', data: G.map((g) => g.n), axisLine: { show: false }, axisTick: { show: false }, axisLabel: { color: b.text, fontSize: phone ? 10.5 : 12, interval: 0 }, triggerEvent: true },
      visualMap: { min: 0, max: 100, orient: 'horizontal', left: 'center', bottom: 0, itemWidth: 12, itemHeight: 120, text: ['強', '弱'], textStyle: { color: b.text2 }, inRange: { color: [cool(), css('--sb-surface-2'), warm()] }, calculable: false },
      series: [{ type: 'heatmap', data, itemStyle: { borderColor: css('--sb-surface'), borderWidth: 1.5, borderRadius: 3 }, emphasis: { itemStyle: { borderColor: b.text, borderWidth: 1.5 } } }],
    }, true);
    c.off('click'); c.on('click', (p) => rotSelect(p.componentType === 'yAxis' ? p.value : G[p.data[1]].n, true));
  }

  function renderRotTable() {
    const G = [...S.rot[rot.mk].groups], tw = rot.mk === 'tw';
    const n = (h, f, v, c) => ({ h, v, s: f, cls: c ? (g) => cls(f(g)) : undefined });
    const cols = [
      { h: '族群', l: 1, v: (g) => `<a href="#" class="stk rot-pick" data-g="${esc(g.n)}">${esc(g.n)}</a>`, s: (g) => g.n },
      { h: '狀態', l: 1, v: (g) => stTag(g.st), s: (g) => -g.st },
      n('強度分', (g) => g.q, (g) => `<b>${g.q}</b>`), n('20 日變化', (g) => g.dq, (g) => pt(g.dq), 1),
    ];
    if (tw) cols.push(n('趨勢', (g) => g.parts.trend, (g) => g.parts.trend), n('法人', (g) => g.parts.flow, (g) => g.parts.flow), n('營收', (g) => g.parts.rev, (g) => g.parts.rev));
    for (const k of [5, 20, 60]) cols.push(n(`${k} 日漲跌`, (g) => g.r[k], (g) => pct(g.r[k], 1), 1));
    if (tw) cols.push(
      n('站上季線', (g) => g.br, (g) => isNum(g.br) ? Math.round(g.br * 100) + '%' : '—'),
      n('法人 20 日（億）', (g) => g.f20, (g) => sgn(g.f20, 0), 1),
      { h: '成交比重 5 日／60 日', v: (g) => `${(g.sh5 * 100).toFixed(1)}%／${(g.sh60 * 100).toFixed(1)}%`, s: (g) => g.sh5 / g.sh60, cls: (g) => cls(g.sh5 / g.sh60 - 1) },
      n('營收年增', (g) => g.rev, (g) => isNum(g.rev) ? sgn(g.rev, 0) + '%' : '—', 1));
    if (!cols[rot.sortK]) rot.sortK = 2;
    const f = cols[rot.sortK].s;
    G.sort((a, b) => { const x = f(a), y = f(b); if (!isNum(x) || !isNum(y)) return isNum(y) - isNum(x); return (x > y ? 1 : x < y ? -1 : 0) * rot.sortDir; });
    $('rotTable').innerHTML = table(cols, G, { sortable: true });
    $('rotTable').querySelector(`th[data-k="${rot.sortK}"]`).innerHTML += rot.sortDir > 0 ? ' ▲' : ' ▼';
  }

  function renderRotBt() {
    const B = S.rot.bt; $('rotBtCard').hidden = !B; if (!B) return;
    const hit = (x) => `${Math.round(x * 100)}%`;
    $('rotBtNote').textContent = `${fmtD(B.from)}～${fmtD(B.to)}，${B.n_groups} 個族群、${B.n_stocks} 檔，每 5 個交易日看一次，隔日收盤起算`;
    $('rotBtSt').innerHTML = table([
      { h: '當時狀態', l: 1, v: (r) => stTag(r.k) },
      { h: '之後 20 日', v: (r) => pct(r.a.avg, 1), cls: (r) => cls(r.a.avg) }, { h: '贏平均機率', v: (r) => hit(r.a.win) },
      { h: '之後 60 日', v: (r) => pct(r.b.avg, 1), cls: (r) => cls(r.b.avg) }, { h: '贏平均機率', v: (r) => hit(r.b.win) },
    ], S.rot.states.map((_, k) => ({ k, a: B.states[20][k], b: B.states[60][k] })));
    $('rotBtYr').innerHTML = table([
      { h: '年', l: 1, v: (r) => r[0] }, { h: '最強 8 族群', v: (r) => pct(r[1], 0), cls: (r) => cls(r[1]) }, { h: '最弱 8 族群', v: (r) => pct(r[2], 0), cls: (r) => cls(r[2]) },
      { h: '全部族群平均', v: (r) => pct(r[3], 0), cls: (r) => cls(r[3]) }, { h: '加權指數', v: (r) => pct(r[4], 0), cls: (r) => cls(r[4]) },
    ], B.port.years);
    const P = B.parts[20], e = B.entry20;
    $('rotBtTxt').innerHTML = `
      <li><b>強者續強有用，但不是每次都對</b>：「強勢」族群之後 20 日平均贏 ${pct(B.states[20][0].avg, 1)}，贏平均的機率只有 ${hit(B.states[20][0].win)}，好成績來自少數漲很多的族群。</li>
      <li><b>低檔反彈多半是陷阱</b>：之後 20 日平均 ${pct(B.states[20][4].avg, 1)}，只有 ${hit(B.states[20][4].win)} 贏平均。</li>
      <li><b>剛擠進前 8 名的優勢比較小</b>：之後 20 日平均 ${pct(e.new.avg, 1)}，已經待在前 8 名一段時間的是 ${pct(e.old.avg, 1)}。輪動的第一天抓不準，等站穩比較可靠。</li>
      <li><b>輪動速度</b>：今天的前 8 名，20 個交易日後約 ${hit(B.stay[20])} 還在，60 日後約 ${hit(B.stay[60])}。</li>
      <li><b>和之後 20 日表現的相關（1 為完全相關）</b>：強度分 ${B.ic[20].ic}、趨勢 ${P.trend.ic}、營收 ${P.rev.ic}、法人 ${P.flow.ic}；只看近 20 日漲幅 ${P.r20.ic}、只看強度分變化 ${P.chg.ic}，後兩者不夠穩定。</li>`;
  }

  function rotSelect(n, scroll) {
    if (!rotG(n)) return;
    rot.sel[rot.mk] = n;
    safe('chRotMap', renderRotMap); safe('rotDetail', renderRotDetail);
    history.replaceState(null, '', `#industry/rotation/${encodeURIComponent(n)}`);
    if (scroll || window.innerWidth <= 860) $('rotDetail').scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  // 產業分頁：輪動（預設）與產業鏈地圖兩個畫面
  function renderIndTab() {
    const [, v, name] = location.hash.replace(/^#/, '').split('/');
    const chain = !!v && v !== 'rotation';
    $('rotView').hidden = chain; $('chainView').hidden = !chain; $('chainCtrls').hidden = !chain; $('rotCtrls').hidden = chain;
    $('inView').querySelectorAll('a').forEach((a) => a.classList.toggle('on', (a.dataset.v === 'chain') === chain));
    return chain ? renderIndustry() : renderRotation(name && decodeURIComponent(name));
  }

  function bindRotation() {
    seg('rotMk', (d) => { rot.mk = d.k; rot.sortK = 2; rot.sortDir = -1; history.replaceState(null, '', '#industry/rotation'); renderRotation(); });
    $('rotCards').addEventListener('click', (e) => { const b = e.target.closest('.rot-li'); if (b) rotSelect(b.dataset.g, true); });
    $('rotTable').addEventListener('click', (e) => {
      const a = e.target.closest('.rot-pick'); if (a) { e.preventDefault(); rotSelect(a.dataset.g, true); return; }
      const th = e.target.closest('th.sortable'); if (!th) return;
      const k = +th.dataset.k;
      if (rot.sortK === k) rot.sortDir = -rot.sortDir; else { rot.sortK = k; rot.sortDir = k === 0 ? 1 : -1; }
      renderRotTable();
    });
  }

  // ================================================================ 五階段因子選股（strategies.json，build/build_strategies.py）
  const sg = { id: 'core', all: false, top: 20 };
  const SG_FAC = ['品質', '成長', '動能', '價值', '低波', '股利'];
  function loadStrategies() {
    if (!S.sg) S.sg = getJSON('strategies.json').then((D) => {
      D.strategies.forEach((s) => { s.rows = s.rows.map((r) => Object.fromEntries(D.cols.map((c, i) => [c, r[i]]))); });
      return D;
    }).catch(() => { S.sg = null; return null; });
    return S.sg;
  }
  const sgStk = (c, n) => `<a class="stk" href="#stock/${c}">${c} ${esc(n)}</a>`;
  const sgPct = (v) => isNum(v) ? `${fmt(v, 1)}%` : '—';
  const SG_HEAT = { 過熱: 'hot', 偏高: 'warm', 健康: 'ok', 月線下: 'off' };

  async function renderStrategy() {
    const D = await loadStrategies();
    $('sgBody').hidden = !D; $('sgPending').hidden = !!D;
    if (!D) { $('sgPending').innerHTML = '<div class="empty">名單還沒產生（strategies.json）。排程跑過一次後就會出現。</div>'; return; }
    const A = D.audit, R = D.regime, all = R.tiers[0], big = R.tiers[1], picks = D.strategies.filter((s) => s.id !== 'large');
    $('sgAsof').textContent = `資料至 ${fmtD(D.date)}`;

    const uniq = {}; picks.forEach((s) => s.rows.forEach((r) => (uniq[r.股票代號] = r)));
    const U = Object.values(uniq), safeN = picks.map((s) => s.funnel[3][1]), cnt = (f) => U.filter(f).length;
    $('sgSteps').innerHTML = [
      ['sgAudit', '1 資料健檢', `${fmt(A.n)} 檔`, `${A.ncol} 欄，本益比缺值 ${sgPct(A.per_na)}`],
      ['sgRegime', '2 市場體制', R.state, `${sgPct(all.lines[1])} 的股票站上季線`],
      ['sgLists', '3 防雷濾網', `剩 ${Math.min(...safeN)}～${Math.max(...safeN)} 檔`, '各策略門檻不同'],
      ['sgLists', '4 風格計分', `${U.length} 檔入選`, `${picks.length} 份名單，不重複計算`],
      ['sgLists', '5 風險檢核', `${cnt((r) => r.乖離 === '過熱')} 檔過熱`, `${cnt((r) => r.循環風險 === '循環陷阱')} 檔循環陷阱，${cnt((r) => r.處置到)} 檔處置中`],
    ].map(([to, k, v, s]) => `<button class="kpi" data-to="${to}"><div class="k">${k}</div><div class="v sm">${v}</div><div class="s">${s}</div></button>`).join('');

    $('sgPick').innerHTML = D.strategies.map((s) => `<button data-v="${s.id}" class="${s.id === sg.id ? 'on' : ''}">${s.name} ${s.rows.length}</button>`).join('');
    renderSgList(D);

    $('sgTiers').innerHTML = table([
      { h: '市值分層', l: true, v: (t) => `<b>${t.name}</b>` }, { h: '檔數', v: (t) => fmt(t.n) },
      ...['站上月線', '站上季線', '站上年線'].map((h, i) => ({ h, v: (t) => sgPct(t.lines[i]) })), { h: '三線都站上', v: (t) => sgPct(t.three) },
      ...R.factors.map((h, i) => ({ h, v: (t) => faHeat(t.fac[i]) })),
    ], R.tiers);
    const best = R.factors.slice(0, 6).map((f, i) => [f, big.fac[i]]).sort((a, b) => b[1] - a[1]);
    $('sgRead').innerHTML = `<b>目前判讀：${R.state}</b>。全市場 ${sgPct(all.lines[0])} 站上月線、${sgPct(all.lines[1])} 站上季線，三線都站上的只有 ${sgPct(all.three)}。`
      + `大型股 ${sgPct(big.lines[0])} 站上月線；平均分數最高的是${best[0][0]}（${Math.round(best[0][1])}）和${best[1][0]}（${Math.round(best[1][1])}），最低的是${best[5][0]}（${Math.round(best[5][1])}）。`;

    $('sgCorr').innerHTML = table([{ h: '', l: true, v: (r) => `<b>${r.f}</b>` },
      ...R.factors.map((h, j) => ({ h, v: (r) => { const v = r.c[j]; return r.i === j ? '<span class="muted">—</span>' : `<span class="fa-p ${v < 0 ? 'neg' : ''}" style="--p:${Math.round(Math.abs(v) * 80)}%">${v.toFixed(2)}</span>`; } }))],
    R.factors.map((f, i) => ({ f, i, c: R.corr[i] })));
    const pair = (p) => `${p[0]}×${p[1]}（${p[2].toFixed(2)}）`;
    $('sgPairs').innerHTML = `<b>重疊較多（0.5 以上）</b>：${R.high.map(pair).join('、') || '沒有'}。同時加重這些因子，等於重複押同一件事。<br><b>互相背離（−0.1 以下）</b>：${R.neg.map(pair).join('、') || '沒有'}。`;

    $('sgKinds').textContent = Object.entries(A.kinds).map(([k, n]) => `${k} ${n} 欄`).join('、');
    const miss = A.missing.filter((m) => !/百分位$/.test(m[0]) && m[1] >= 3);
    $('sgNotes').innerHTML = `股票代號重複 ${A.dup} 檔。本益比缺值 <b>${sgPct(A.per_na)}</b>，幾乎都是虧損股，資料裡是空白，不是 −999，篩選時一律當作不通過。沒有配息的占 <b>${sgPct(A.no_div)}</b>。`
      + `<br>缺值 3% 以上的欄位：${miss.map((m) => `${esc(m[0].replace('_', ' '))} ${sgPct(m[1])}`).join('、')}。`;
    $('sgRaw').innerHTML = table([{ h: '指標', l: true, v: (r) => esc(r[0].replace('_', ' ')) }, { h: '缺值', v: (r) => sgPct(r[1]) },
      ...['P10', 'P50', 'P90', 'P99', '最小', '最大'].map((h, i) => ({ h, v: (r) => fmt(r[i + 2], 1) })), { h: '離群檔數', v: (r) => fmt(r[8]) }], A.raw);
    $('sgAssumed').innerHTML = D.assumed.map((x) => `<li>${esc(x)}</li>`).join('');
  }
  function renderSgList(D) {
    const s = D.strategies.find((x) => x.id === sg.id), pull = s.id === 'pullback';
    const fresh = s.rows.filter((r) => r.連續天數 === 1), days = S.dates.filter((d) => d >= D.first && d <= D.date).length;
    const names = (a) => a.map(([c, n]) => sgStk(c, n)).join('、') || '沒有';
    $('sgInfo').innerHTML = `<p><b>${s.fit}</b>。計分：${Object.entries(s.weights).map(([k, w]) => `${k} ${fmt(w, w % 1 ? 1 : 0)}%`).join('、')}。</p>`
      + `<div class="sg-funnel"><span>全市場 <b>${fmt(D.audit.n)}</b></span>${s.funnel.map(([t, n]) => `<span>${esc(t)} <b>${fmt(n)}</b></span>`).join('')}</div>`
      + (s.out ? `<p class="small">和 ${fmtD(D.prev)} 相比，<b>新進</b>：${names(fresh.map((r) => [r.股票代號, r.股票代號名]))}。<b>剔除</b>：${names(s.out)}。</p>` : '')
      + (pull ? '<div class="note warn small">這份名單都在季線下。先等量縮止穩或站回月線再考慮進場，「右側確認」欄標出目前的狀態。</div>' : '');
    const rows = s.rows.map((r, i) => ({ ...r, k: i + 1 })).filter((r) => (!$('sgHealthy').checked || r.乖離 === '健康') && (!$('sgNoCycle').checked || !r.循環風險));
    const show = sg.all ? rows : rows.slice(0, sg.top);
    $('sgCount').textContent = `${rows.length} 檔`;
    $('sgTable').innerHTML = table([
      { h: '股票', l: true, v: (r) => `<span class="muted sg-k">${r.k}</span>${sgStk(r.股票代號, r.股票代號名)}` },
      { h: '總分', v: (r) => `<b class="mono">${fmt(r.score, 1)}</b>` },
      { h: '月線乖離', v: (r) => `${isNum(r.動能_BIAS20) ? sgn(r.動能_BIAS20, 1) + '%' : '—'} ${r.乖離 ? `<span class="sg-t ${SG_HEAT[r.乖離]}">${r.乖離}</span>` : ''}` },
      { h: '風險', l: true, v: (r) => [r.循環風險 && `<span class="sg-t ${r.循環風險 === '循環陷阱' ? 'warm' : 'off'}">${r.循環風險}</span>`, r.處置到 && `<span class="sg-t hot">處置到 ${fmtDs(r.處置到)}</span>`].filter(Boolean).join(' ') || '<span class="muted">—</span>' },
      ...(pull ? [{ h: '右側確認', l: true, v: (r) => `<span class="sg-t ${r.右側確認 === '等待止穩' ? 'off' : 'ok'}">${r.右側確認}</span>` }] : []),
      ...SG_FAC.map((h) => ({ h, v: (r) => isNum(r[h]) ? faHeat(r[h]) : '—' })),
      { h: '本益比', v: (r) => fmt(r.價值_PER, 1) }, { h: 'ROE', v: (r) => sgPct(r.品質_ROE) }, { h: '殖利率', v: (r) => sgPct(r.股利_殖利率) },
      { h: '市值（億）', v: (r) => fmt(r.市值_億) }, { h: '族群', l: true, v: (r) => esc(r.族群) },
      { h: '連續入選', v: (r) => `${r.連續天數}${r.連續天數 >= days ? '+' : ''} 天` },
    ], show, { empty: '沒有符合條件的股票' });
    $('sgMore').hidden = rows.length <= sg.top;
    $('sgMore').textContent = sg.all ? `只看前 ${sg.top} 名` : `顯示全部 ${rows.length} 檔`;
    $('sgDisp').innerHTML = '循環陷阱：景氣循環股在獲利高點時，本益比會很低、ROE 會很高，要搭配產業週期判讀。' + dispLate(D.disp_checked, D.date);
  }
  function bindStrategy() {
    const again = async () => { const D = await loadStrategies(); if (D) renderSgList(D); };
    seg('sgPick', (d) => { sg.id = d.v; sg.all = false; again(); });
    ['sgHealthy', 'sgNoCycle'].forEach((id) => $(id).addEventListener('change', again));
    $('sgMore').addEventListener('click', () => { sg.all = !sg.all; again(); });
    $('sgSteps').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) $(b.dataset.to).scrollIntoView({ behavior: 'smooth' }); });
    $('sgCsv').addEventListener('click', async () => {
      const D = await loadStrategies(); if (!D) return;
      saveCsv(`因子選股_${D.date}.csv`, [['策略', '排名', ...D.cols.map((c) => c === 'score' ? '綜合分數' : c)],
        ...D.strategies.flatMap((s) => s.rows.map((r, i) => [s.name, i + 1, ...D.cols.map((c) => r[c])]))]);
    });
  }

  // ================================================================ 因子分數（factors.json，build/build_factors.py）
  const FA_VIEWS = {
    總覽: ['市值分類', '市值_億', '收盤價', '綜合動能百分位', '綜合低波百分位', '綜合價值百分位', '綜合品質百分位', '股利百分位', '綜合成長百分位', '市值百分位'],
    動能: ['收盤價', '月線上下', '季線上下', '年線上下', 'MA20', 'MA60', 'MA240', 'MTM20', 'MTM60', '綜合動能百分位', /^動能_/],
    低波: ['收盤價', '綜合低波百分位', /^低波_/],
    價值: ['收盤價', '綜合價值百分位', /^價值_/],
    品質: ['綜合品質百分位', /^品質_/],
    股利: ['收盤價', '股利_殖利率', '股利百分位'],
    成長: ['綜合成長百分位', /^成長_/],
    市值與量: ['市值分類', '市值_億', '市值百分位', '近20日均成交張數', '收盤價'],
    全部: [/^(?!日期|股票代號|資料修改時間)/],
  };
  const FA_MAIN = { 總覽: '市值_億', 股利: '股利百分位', 市值與量: '市值_億', 全部: '市值_億' };
  const FA_KEYS = [['動能', '綜合動能百分位'], ['低波', '綜合低波百分位'], ['價值', '綜合價值百分位'], ['品質', '綜合品質百分位'], ['股利', '股利百分位'], ['成長', '綜合成長百分位'], ['市值', '市值百分位']];
  const FA_PCT = /^(動能_BIAS20|動能_MTM60\/MA60|品質_(ROE|ROIC|營業現金流量比率|負債權益比)|股利_殖利率|成長_.*(成長率|IGR))$/;
  const fa = { view: '總覽', sort: '市值_億', dir: -1, page: 0, size: 50 };

  function loadFactors() {
    if (!S.fac) S.fac = getJSON('factors.json').then((D) => {
      D.i = Object.fromEntries(D.cols.map((c, i) => [c, i]));
      D.by = Object.fromEntries(D.rows.map((r) => [r[D.i['股票代號']], r]));
      return D;
    }).catch(() => { S.fac = null; return null; });
    return S.fac;
  }
  // 百分位底色：越高越深，文字顏色不變以維持可讀性
  const faHeat = (v) => `<span class="fa-p" style="--p:${Math.round(Math.max(0, v - 50) * .9)}%">${Math.round(v)}</span>`;
  function faCell(c, v) {
    if (v == null) return '<span class="muted">—</span>';
    if (/百分位$/.test(c)) return faHeat(v);
    if (/線上下$/.test(c)) return `<span class="${v === '上' ? 'up' : v === '下' ? 'down' : ''}">${v}</span>`;
    if (typeof v === 'string') return esc(v);
    if (FA_PCT.test(c)) return `${fmt(v, 1)}%`;
    return fmt(v, c === '市值_億' ? 1 : c === '近20日均成交張數' ? 0 : 2);
  }
  const faHead = (c) => c === '股利百分位' || c === '市值百分位' ? c : c.replace(/^(動能|低波|價值|品質|成長|股利)_/, '');
  const faCols = (D) => FA_VIEWS[fa.view].flatMap((k) => typeof k === 'string' ? [k] : D.cols.filter((c) => k.test(c)));

  function faRows(D) {
    const I = D.i, q = $('faQ').value.trim(), size = $('faSize').value, ind = $('faInd').value, vol = +$('faVol').value, k = I[fa.sort];
    return D.rows.filter((r) => (!q || r[I['股票代號']].startsWith(q) || r[I['股票代號名']].includes(q)) && (!size || r[I['市值分類']] === size)
      && (!ind || indOf(r[I['股票代號']]) === ind) && (!vol || r[I['近20日均成交張數']] >= vol))
      .sort((a, b) => (a[k] == null) - (b[k] == null) || (a[k] > b[k] ? 1 : a[k] < b[k] ? -1 : 0) * fa.dir);
  }
  async function renderFactors() {
    const D = await loadFactors();
    $('faBody').hidden = !D; $('faPending').hidden = !!D;
    if (!D) { $('faPending').innerHTML = '<div class="empty">因子分數還沒產生（factors.json）。排程跑過一次後就會出現。</div>'; return; }
    const I = D.i;
    $('faAsof').textContent = `資料至 ${fmtD(D.date)} · 財報 ${D.quarter}`;
    if (!$('faView').children.length) {
      $('faView').innerHTML = Object.keys(FA_VIEWS).map((v) => `<button data-v="${v}" class="${v === fa.view ? 'on' : ''}">${v}</button>`).join('');
      const inds = [...new Set(D.rows.map((r) => indOf(r[I['股票代號']])).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'zh-Hant'));
      $('faInd').innerHTML = '<option value="">全部產業</option>' + inds.map((x) => `<option>${esc(x)}</option>`).join('');
      $('faFormula').innerHTML = '<b>各欄公式</b>：<ul>' + Object.entries(D.formula).map(([k, v]) => `<li><b>${esc(k.replace('_', ' '))}</b>：${esc(v)}</li>`).join('') + '</ul>';
    }
    const cols = faCols(D), rows = faRows(D), pages = Math.max(1, Math.ceil(rows.length / fa.size));
    fa.page = Math.min(fa.page, pages - 1);
    const arrow = (c) => c === fa.sort ? (fa.dir < 0 ? ' ▼' : ' ▲') : '';
    $('faCount').textContent = `${fmt(rows.length)} 檔`;
    $('faTable').innerHTML = rows.length ? `<table><thead><tr>${['股票代號', ...cols].map((c) => `<th class="sortable ${c === '股票代號' ? 'l' : ''}" data-c="${esc(c)}">${c === '股票代號' ? '股票' : esc(faHead(c))}${arrow(c)}</th>`).join('')}</tr></thead><tbody>`
      + rows.slice(fa.page * fa.size, (fa.page + 1) * fa.size).map((r) => `<tr><td class="l"><a class="stk" href="#stock/${r[I['股票代號']]}">${r[I['股票代號']]} ${esc(r[I['股票代號名']])}</a></td>${cols.map((c) => `<td>${faCell(c, r[I[c]])}</td>`).join('')}</tr>`).join('') + '</tbody></table>'
      : '<div class="empty">沒有符合條件的股票</div>';
    $('faPager').innerHTML = pages > 1 ? `<button class="btn small" data-p="-1" ${fa.page ? '' : 'disabled'}>上一頁</button><span class="muted small">${fa.page + 1}／${pages}</span><button class="btn small" data-p="1" ${fa.page < pages - 1 ? '' : 'disabled'}>下一頁</button>` : '';
  }
  async function renderStockFactors(c) {
    const D = await loadFactors();
    if (stS.code !== c) return;
    const r = D && D.by[c];
    $('stFacNote').innerHTML = r ? `資料日 ${fmtD(D.date)} · <a href="#factors">看全部股票</a>` : '';
    $('stFac').innerHTML = r ? FA_KEYS.map(([n, k]) => { const v = r[D.i[k]]; return `<div class="rot-bar fa-bar"><span>${n}</span><i><u style="width:${v ?? 0}%"></u></i><b>${v == null ? '—' : Math.round(v)}</b></div>`; }).join('')
      + '<p class="muted small">全市場百分位，越高越好。</p>' : '<div class="empty">沒有這檔的因子分數</div>';
  }
  function bindFactors() {
    const again = () => { fa.page = 0; renderFactors(); };
    seg('faView', (d) => { fa.view = d.v; fa.sort = FA_MAIN[d.v] || `綜合${d.v}百分位`; fa.dir = -1; again(); });
    ['faSize', 'faInd', 'faVol'].forEach((id) => $(id).addEventListener('change', again));
    $('faQ').addEventListener('input', again);
    $('faTable').addEventListener('click', (e) => {
      const th = e.target.closest('th.sortable'); if (!th) return;
      const c = th.dataset.c;
      if (fa.sort === c) fa.dir = -fa.dir; else { fa.sort = c; fa.dir = c === '股票代號' ? 1 : -1; }
      again();
    });
    $('faPager').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) { fa.page += +b.dataset.p; renderFactors(); } });
    $('faCsv').addEventListener('click', async () => {
      const D = await loadFactors(); if (!D) return;
      saveCsv(`個股因子分數_${D.date}.csv`, [D.cols, ...faRows(D)]);
    });
  }

  function saveCsv(name, rows) {
    const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const blob = new Blob(['\ufeff' + rows.map((r) => r.map(q).join(',')).join('\r\n')], { type: 'text/csv' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click();
  }

  function route() {
    const h = location.hash.replace(/^#/, '') || 'overview';
    const [tab, arg] = h.split('/');
    const t = ['overview', 'select', 'stock', 'backtest', 'reports', 'v2', 'breakout', 'industry', 'strategy', 'factors'].includes(tab) ? tab : 'overview';
    document.querySelectorAll('.tab').forEach((s) => (s.hidden = s.id !== 'tab-' + t));
    document.querySelectorAll('.tabs a').forEach((a) => a.classList.toggle('on', a.dataset.tab === t));
    if (t === 'overview' && current !== 'overview') renderOverview();
    if (t === 'stock') renderStock(arg);
    if (t === 'backtest' && !bt.ran) { bt.ran = true; runBacktest(); }
    if (t === 'reports') renderReports().then(() => Object.values(charts).forEach((c) => c.resize()));
    if (t === 'v2') renderV2().then(() => Object.values(charts).forEach((c) => c.resize()));
    if (t === 'select') renderSelect();
    if (t === 'breakout') renderBreakout();
    if (t === 'strategy') renderStrategy();
    if (t === 'factors') renderFactors();
    if (t === 'industry') renderIndTab().then(() => Object.values(charts).forEach((c) => c.resize()));
    current = t;
    setTimeout(() => Object.values(charts).forEach((c) => c.resize()), 0);
    window.scrollTo(0, 0);
  }

  function seg(id, fn) {
    $(id).addEventListener('click', (e) => {
      const b = e.target.closest('button'); if (!b) return;
      $(id).querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
      fn(b.dataset);
    });
  }

  function rerenderAll() {
    if (current === 'overview') renderOverview();
    if (current === 'stock') renderStock();
    if (current === 'backtest' && bt.ran) runBacktest();
    if (current === 'reports') renderReports();
    if (current === 'v2') renderV2();
    if (current === 'select') renderSelect();
    if (current === 'breakout') renderBreakout();
    if (current === 'industry') renderIndTab();
    if (current === 'strategy') renderStrategy();
    if (current === 'factors') renderFactors();
  }

  function bind() {
    seg('ovRange', (d) => { ov.n = +d.n; renderFlowCharts(); });
    seg('sumMk', (d) => { ov.mk = d.k; renderSummary(); });
    seg('indDays', (d) => { ov.indN = +d.n; renderInd(); });
    seg('rankWho', (d) => { ov.who = d.k; renderRank(); });
    seg('rankDays', (d) => { ov.days = +d.n; renderRank(); });
    seg('streakWho', (d) => { ov.streakWho = d.k; renderStreak(); });
    seg('latestWho', (d) => { ov.latestWho = d.k; safe('waveTbl', renderWaveLatest); });
    seg('stRange', (d) => { stS.n = +d.n; renderStock(); });

    // 個股搜尋
    $('stList').innerHTML = S.codes.map((c) => `<option value="${c}">${esc(nameOf(c))}</option>`).join('');
    const go = () => {
      const q = $('stInput').value.trim(); if (!q) return;
      let c = q.match(/^\d{4}/)?.[0];
      if (!c) c = S.codes.find((x) => nameOf(x) === q) || S.codes.find((x) => nameOf(x).includes(q));
      if (c) location.hash = 'stock/' + c;
    };
    $('stGo').addEventListener('click', go);
    $('stInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
    $('stInput').addEventListener('change', go);

    // 回測表單
    const grades = new Set(); Object.values(S.wave.days).forEach((rows) => rows.forEach((r) => r[3] && grades.add(r[3])));
    $('btForm').elements.grade.innerHTML = '<option value="">全部</option>' + [...grades].sort().map((g) => `<option>${esc(g)}</option>`).join('');
    const sigSel = $('btForm').elements.sig;
    const showSig = () => document.querySelectorAll('.bt-form [class*="sig-"]').forEach((el) => (el.hidden = !el.classList.contains('sig-' + sigSel.value)));
    sigSel.addEventListener('change', showSig); showSig();
    $('btForm').elements.rep.addEventListener('change', fillBtSubs);
    fillBtReports();
    $('btForm').elements.from.value = fmtD(S.dates[0]);
    $('btForm').elements.to.value = fmtD(S.dates[S.N - 1]);
    $('btRun').addEventListener('click', runBacktest);
    $('btCsv').addEventListener('click', downloadCsv);

    // 報告回測與預測
    seg('rpMarket', (d) => { rp.mk = d.k; renderReports(); });
    seg('rpH', (d) => { rp.h = d.h; renderReports(); });
    seg('v2H', (d) => { v2.h = d.h; renderV2(); });
    bindIndustry(); bindRotation(); bindStrategy(); bindFactors();
    $('rpCurveSel').addEventListener('change', (e) => { rp.curve = e.target.value; renderRpCurve(S.picks.markets[rp.mk]); });
    $('rpOnlyPass').addEventListener('change', () => renderRpToday(S.picks.markets[rp.mk]));
    $('rpRecentSel').addEventListener('change', (e) => { rp.recentR = e.target.value; rp.page = 0; renderRpRecent(S.picks.markets[rp.mk]); });

    $('themeBtn').addEventListener('click', () => {
      const t = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', t);
      try { localStorage.setItem('stockbook-theme', t); } catch (e) {}
      $('themeBtn').textContent = t === 'dark' ? '☀️' : '🌙';
      rerenderAll();
    });
    $('themeBtn').textContent = document.documentElement.getAttribute('data-theme') === 'dark' ? '☀️' : '🌙';
    window.addEventListener('hashchange', route);
    window.addEventListener('resize', () => Object.values(charts).forEach((c) => c.resize()));
  }

  load().then(() => {
    const u = new Date(S.meta.updated);
    $('updated').textContent = `個股資料至 ${fmtD(S.dates[S.N - 1])} · 更新 ${u.toLocaleString('zh-TW', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}`;
    $('loading').hidden = true; $('main').hidden = false;
    renderLight(); bind(); route();
  }).catch((e) => {
    console.error(e);
    $('loadingText').textContent = '資料載入失敗：' + e.message;
    document.querySelector('.spinner').hidden = true;
  });
})();
