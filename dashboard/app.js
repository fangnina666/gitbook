/* StockBook Dashboard
 * 資料：data/meta.json、market.json、wave.json、m/YYYYMM.json（由 build/build_data.py 產生）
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
    const [meta, market, wave] = await Promise.all([getJSON('meta.json'), getJSON('market.json'), getJSON('wave.json')]);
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
  function chart(id) {
    if (!charts[id]) {
      charts[id] = echarts.init($(id), null, { renderer: 'canvas' });
    }
    return charts[id];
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
  const ov = { n: 66, indN: 5, who: 'f', days: 1, streakWho: 'i' };

  function renderOverview() {
    const m = S.market, j = S.lastPx, d = S.dates[j];
    $('ovDate').textContent = fmtD(d);
    const tx = m.taiex[j], txp = m.taiex[j - 1];
    const k = [
      { k: '外資買賣超', v: sgn(m.f[j], 1) + ' 億', c: cls(m.f[j]), s: `5 日 ${sgn(win(m.f, j, 5), 1)} 億` },
      { k: '投信買賣超', v: sgn(m.i[j], 1) + ' 億', c: cls(m.i[j]), s: `5 日 ${sgn(win(m.i, j, 5), 1)} 億` },
      { k: '自營商買賣超', v: sgn(m.d[j], 1) + ' 億', c: cls(m.d[j]), s: `5 日 ${sgn(win(m.d, j, 5), 1)} 億` },
      { k: '三大法人合計', v: sgn(m.f[j] + m.i[j] + m.d[j], 1) + ' 億', c: cls(m.f[j] + m.i[j] + m.d[j]), s: `20 日 ${sgn(win(m.f, j, 20) + win(m.i, j, 20) + win(m.d, j, 20), 0)} 億` },
    ];
    if (isNum(tx)) k.unshift({ k: '加權指數', v: fmt(tx, 2), c: cls(tx - txp), s: isNum(txp) ? `${sgn(tx - txp, 2)}（${pct(tx / txp - 1)}）` : '' });
    if (isNum(m.adv[j])) k.push({ k: '上漲／下跌家數', v: `<span class="up">${m.adv[j]}</span><span class="muted">/</span><span class="down">${m.dec[j]}</span>`, c: '', s: '上市＋上櫃' });
    $('ovKpis').innerHTML = k.map((x) => `<div class="kpi"><div class="k">${x.k}</div><div class="v ${x.c}">${x.v}</div><div class="s">${x.s}</div></div>`).join('');
    renderMarketChart(); renderCum(); renderInd(); renderRank(); renderStreak(); renderWaveLatest();
  }

  function renderMarketChart() {
    const b = base(), m = S.market, N = S.lastPx + 1;
    const x = S.dates.slice(0, N).map(fmtD);
    const hasTx = m.taiex.some(isNum);
    const idxData = (hasTx ? m.taiex : m.etf0050).slice(0, N);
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
      yAxis: [yVal(b, 0, { name: hasTx ? '加權指數' : '0050', splitNumber: 3 }), yVal(b, 1, { scale: false, name: '億元' })],
      dataZoom: [{ type: 'inside', xAxisIndex: [0, 1], start: rangeStart(ov.n, N), end: 100 },
                 { type: 'slider', xAxisIndex: [0, 1], start: rangeStart(ov.n, N), end: 100, height: 18, bottom: 8, borderColor: b.border, textStyle: { color: b.text2 } }],
      series: [
        { name: hasTx ? '加權指數' : '0050', type: 'line', data: idxData, showSymbol: false, lineStyle: { width: 2, color: b.text }, itemStyle: { color: b.text }, connectNulls: true },
        bar('f', '外資'), bar('i', '投信'), bar('d', '自營'),
      ],
    }, true);
  }

  function renderCum() {
    const b = base(), m = S.market, N = S.lastPx + 1;
    const s = ov.n ? Math.max(0, N - ov.n) : 0;
    const cum = (a) => { let t = 0; return a.slice(s, N).map((v) => (t += isNum(v) ? v : 0, +t.toFixed(2))); };
    const line = (k, name) => ({ name, type: 'line', data: cum(m[k]), showSymbol: false, lineStyle: { width: 2, color: seriesColor[k]() }, itemStyle: { color: seriesColor[k]() },
      endLabel: { show: true, formatter: '{a}', color: b.text, fontSize: 12 } });
    chart('chCum').setOption({
      textStyle: b.textStyle, tooltip: Object.assign(b.tooltip, { valueFormatter: (v) => fmt(v, 1) + ' 億' }),
      legend: b.legend, grid: { left: 56, right: 48, top: 30, bottom: 28 },
      xAxis: xCat(b, S.dates.slice(s, N).map(fmtD)),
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

  function renderWaveLatest() {
    const keys = Object.keys(S.waveByIdx).map(Number).sort((a, b) => a - b);
    const j = keys[keys.length - 1];
    if (j === undefined) { $('waveTbl').innerHTML = '<div class="empty">沒有 WaveScore 資料</div>'; return; }
    const ds = Object.keys(S.wave.days).sort(); $('waveDate').textContent = '資料日 ' + fmtD(ds[ds.length - 1]);
    const rows = S.waveByIdx[j].slice(0, 15);
    $('waveTbl').innerHTML = table([
      { h: '#', v: (r) => r[1] },
      { h: '股票', l: true, v: (r) => stkLink(r[0]) },
      { h: 'WaveScore', v: (r) => fmt(r[2], 3) },
      { h: '評級', l: true, v: (r) => r[3] ? `<span class="tag">${esc(r[3])}</span>` : '' },
      { h: '連買', v: (r) => r[7] || '' },
      { h: '趨勢', l: true, v: (r) => esc(r[8] || '') },
    ], rows);
  }

  // ================================================================ 個股
  const stS = { code: '2330', n: 132 };

  function renderStock(code) {
    if (code) stS.code = code;
    const c = stS.code, o = S.st[c];
    $('stInput').value = c;
    if (!o) { $('stTitle').textContent = `找不到 ${c}`; $('stKpis').innerHTML = ''; return; }
    $('stTitle').innerHTML = `${c} ${esc(nameOf(c))} <span class="muted">${esc(indOf(c))} · ${esc((S.meta.names[c] || [])[2] || '')}</span>`;
    let j = S.N - 1; while (j > 0 && !isNum(o.c[j])) j--;
    const waveDays = Object.entries(S.waveByIdx).filter(([, rows]) => rows.some((r) => r[0] === c)).map(([k, rows]) => [Number(k), rows.find((r) => r[0] === c)]).sort((a, b) => a[0] - b[0]);
    const kp = [
      { k: `收盤 ${fmtDs(S.dates[j])}`, v: fmt(o.c[j], 2), c: cls(ret(o, j, 1)), s: `${pct(ret(o, j, 1))}` },
      { k: '5 日／20 日漲跌', v: pct(ret(o, j, 5), 1), c: cls(ret(o, j, 5)), s: `20 日 ${pct(ret(o, j, 20), 1)}` },
      { k: '60 日漲跌', v: pct(ret(o, j, 60), 1), c: cls(ret(o, j, 60)), s: '' },
      { k: '外資 5 日（張）', v: sgn(win(o.f, j, 5)), c: cls(win(o.f, j, 5)), s: `20 日 ${sgn(win(o.f, j, 20))}；連買 ${streakAt(o.f, j)} 天` },
      { k: '投信 5 日（張）', v: sgn(win(o.i, j, 5)), c: cls(win(o.i, j, 5)), s: `20 日 ${sgn(win(o.i, j, 20))}；連買 ${streakAt(o.i, j)} 天` },
      { k: 'WaveScore 入選', v: `${waveDays.length} 次`, c: '', s: waveDays.length ? `最近 ${fmtD(S.dates[waveDays[waveDays.length - 1][0]])}` : '期間內未入選' },
    ];
    $('stKpis').innerHTML = kp.map((x) => `<div class="kpi"><div class="k">${x.k}</div><div class="v ${x.c}">${x.v}</div><div class="s">${x.s}</div></div>`).join('');

    // 圖
    const b = base(), x = S.dates.map(fmtD);
    const close = Array.from(o.c, (v) => isNum(v) ? v : null);
    const ma = (n) => close.map((_, k) => { if (k < n - 1) return null; let s = 0, m = 0; for (let q = k - n + 1; q <= k; q++) if (close[q] != null) { s += close[q]; m++; } return m ? +(s / m).toFixed(2) : null; });
    const cum = (a) => { let t = 0; return Array.from(a, (v) => (t += isNum(v) ? v : 0)); };
    const bar = (k, name) => ({ name, type: 'bar', stack: 'f', xAxisIndex: 1, yAxisIndex: 1, data: Array.from(o[k], (v) => isNum(v) ? v : null), itemStyle: { color: seriesColor[k]() }, barMaxWidth: 10 });
    const line = (k, name) => ({ name, type: 'line', xAxisIndex: 2, yAxisIndex: 2, data: cum(o[k]), showSymbol: false, lineStyle: { width: 2, color: seriesColor[k]() }, itemStyle: { color: seriesColor[k]() } });
    const marks = waveDays.map(([k, r]) => ({ value: [x[k], close[k]], rank: r[1], score: r[2], grade: r[3] }));
    chart('chStock').setOption({
      textStyle: b.textStyle,
      tooltip: Object.assign(b.tooltip, { valueFormatter: (v) => isNum(v) ? fmt(v, Math.abs(v) < 1000 ? 2 : 0) : '—' }),
      axisPointer: { link: [{ xAxisIndex: 'all' }] },
      legend: Object.assign(b.legend, { data: ['收盤', 'MA20', 'MA60', '外資', '投信', '自營', 'WaveScore 入選'] }),
      grid: [{ left: 60, right: 16, top: 34, height: '38%' }, { left: 60, right: 16, top: '52%', height: '19%' }, { left: 60, right: 16, top: '76%', bottom: 46 }],
      xAxis: [xCat(b, x, 0, false), xCat(b, x, 1, false), xCat(b, x, 2)],
      yAxis: [yVal(b, 0, { name: '股價' }), yVal(b, 1, { scale: false, name: '每日（張）', splitNumber: 2, axisLabel: { color: b.text2, formatter: compact } }), yVal(b, 2, { scale: false, name: '累積（張）', splitNumber: 2, axisLabel: { color: b.text2, formatter: compact } })],
      dataZoom: [{ type: 'inside', xAxisIndex: [0, 1, 2], start: rangeStart(stS.n, S.N), end: 100 },
                 { type: 'slider', xAxisIndex: [0, 1, 2], start: rangeStart(stS.n, S.N), end: 100, height: 16, bottom: 6, borderColor: b.border, textStyle: { color: b.text2 } }],
      series: [
        { name: '收盤', type: 'line', data: close, showSymbol: false, connectNulls: true, lineStyle: { width: 2, color: b.text }, itemStyle: { color: b.text } },
        { name: 'MA20', type: 'line', data: ma(20), showSymbol: false, lineStyle: { width: 1.5, color: css('--s-foreign'), type: 'dashed' }, itemStyle: { color: css('--s-foreign') } },
        { name: 'MA60', type: 'line', data: ma(60), showSymbol: false, lineStyle: { width: 1.5, color: css('--s-it'), type: 'dotted' }, itemStyle: { color: css('--s-it') } },
        { name: 'WaveScore 入選', type: 'scatter', data: marks, symbol: 'triangle', symbolSize: 13, z: 5, itemStyle: { color: css('--sb-up'), borderColor: css('--sb-surface'), borderWidth: 2 },
          tooltip: { trigger: 'item', formatter: (p) => `${p.value[0]}<br/>WaveScore 第 ${p.data.rank} 名（${fmt(p.data.score, 3)}）<br/>${esc(p.data.grade)}` } },
        bar('f', '外資'), bar('i', '投信'), bar('d', '自營'),
        line('f', '外資'), line('i', '投信'), line('d', '自營'),
      ],
    }, true);

    // WaveScore 紀錄（含之後 5/20 日報酬）
    const wrows = waveDays.slice().reverse().map(([k, r]) => ({ k, r, r5: fwd(o, k, 5), r20: fwd(o, k, 20) }));
    $('stWave').innerHTML = table([
      { h: '日期', l: true, v: (w) => fmtD(S.dates[w.k]) },
      { h: '名次', v: (w) => w.r[1] },
      { h: 'WaveScore', v: (w) => fmt(w.r[2], 3) },
      { h: '評級', l: true, v: (w) => esc(w.r[3]) },
      { h: '隔日起 5 日', v: (w) => pct(w.r5, 1), cls: (w) => cls(w.r5) },
      { h: '隔日起 20 日', v: (w) => pct(w.r20, 1), cls: (w) => cls(w.r20) },
    ], wrows, { empty: '期間內沒有入選 WaveScore 前 30 名' });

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
      sig: g('sig').value, topN: +g('topN').value || 10, grade: g('grade').value, minScore: +g('minScore').value || 0,
      who: g('who').value, streakK: +g('streakK').value || 3, flipK: +g('flipK').value || 5, rankN: +g('rankN').value || 10,
      minAmt: +g('minAmt').value || 0, hold: Math.max(1, +g('hold').value || 5), entry: +g('entry').value, cost: (+g('cost').value || 0) / 100,
      minPx: +g('minPx').value || 0, from: (g('from').value || '').replace(/-/g, ''), to: (g('to').value || '').replace(/-/g, ''), noOverlap: g('noOverlap').checked,
    };
  }

  // 產生訊號：[{j, c, meta}]
  function signals(p) {
    const out = [], N = S.N;
    const inRange = (j) => (!p.from || S.dates[j] >= p.from) && (!p.to || S.dates[j] <= p.to);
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
      if (p.noOverlap && busyUntil[s.c] !== undefined && e <= busyUntil[s.c]) continue;
      busyUntil[s.c] = x;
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

  function runBacktest() {
    const p = readForm();
    const sig = signals(p);
    const tr = trades(sig.slice(), p, p.hold);
    $('btOut').hidden = false;
    const notes = [`共 ${sig.length} 個訊號、${tr.length} 筆交易`, `大盤基準：${S.benchName}`];
    if (S.meta.coverage.price_days < S.meta.coverage.days) notes.push(`有 ${S.meta.coverage.days - S.meta.coverage.price_days} 天沒有收盤價（多為休市日），當天訊號略過`);
    if (p.sig !== 'wave' && S.meta.coverage.otc_days < S.meta.coverage.price_days) notes.push('上櫃股的法人資料從較晚日期開始');
    $('btNote').textContent = notes.join('　·　');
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
    chart('chEquity').setOption({
      textStyle: b.textStyle, tooltip: Object.assign(b.tooltip, { valueFormatter: (v) => fmt(v, 1) }), legend: b.legend,
      grid: { left: 52, right: 72, top: 30, bottom: 50 },
      xAxis: xCat(b, eqr.dates), yAxis: yVal(b),
      dataZoom: [{ type: 'inside' }, { type: 'slider', height: 16, bottom: 6, borderColor: b.border, textStyle: { color: b.text2 } }],
      series: [
        { name: '策略', type: 'line', data: eqr.eq, showSymbol: false, lineStyle: { width: 2, color: css('--sb-accent') }, itemStyle: { color: css('--sb-accent') }, endLabel: { show: true, formatter: '策略', color: b.text } },
        { name: S.benchName, type: 'line', data: eqr.bm, showSymbol: false, lineStyle: { width: 2, color: css('--s-bench') }, itemStyle: { color: css('--s-bench') }, endLabel: { show: true, formatter: '{a}', color: b.text } },
      ],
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
    hBar('chHoldRet', hs.map((q) => +(q.avg * 100).toFixed(2)), (v) => (v > 0 ? '+' : '') + (+v).toFixed(1) + '%', (v) => v >= 0 ? css('--sb-up') : css('--sb-down'), '平均報酬');
    hBar('chHoldWin', hs.map((q) => +(q.win * 100).toFixed(1)), (v) => (+v).toFixed(0) + '%', (v, i) => hs[i].h === p.hold ? css('--sb-accent') : css('--s-bench'), '勝率');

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
    { h: '訊號', l: true, k: 'm', v: (t) => esc(t.m) },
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

  // ================================================================ 路由與事件
  let current = null;
  function route() {
    const h = location.hash.replace(/^#/, '') || 'overview';
    const [tab, arg] = h.split('/');
    const t = ['overview', 'stock', 'backtest'].includes(tab) ? tab : 'overview';
    document.querySelectorAll('.tab').forEach((s) => (s.hidden = s.id !== 'tab-' + t));
    document.querySelectorAll('.tabs a').forEach((a) => a.classList.toggle('on', a.dataset.tab === t));
    if (t === 'overview' && current !== 'overview') renderOverview();
    if (t === 'stock') renderStock(arg);
    if (t === 'backtest' && !bt.ran) { bt.ran = true; runBacktest(); }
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
  }

  function bind() {
    seg('ovRange', (d) => { ov.n = +d.n; renderMarketChart(); renderCum(); });
    seg('indDays', (d) => { ov.indN = +d.n; renderInd(); });
    seg('rankWho', (d) => { ov.who = d.k; renderRank(); });
    seg('rankDays', (d) => { ov.days = +d.n; renderRank(); });
    seg('streakWho', (d) => { ov.streakWho = d.k; renderStreak(); });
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
    $('btForm').elements.from.value = fmtD(S.dates[0]);
    $('btForm').elements.to.value = fmtD(S.dates[S.N - 1]);
    $('btRun').addEventListener('click', runBacktest);
    $('btCsv').addEventListener('click', downloadCsv);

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
    $('updated').textContent = `資料至 ${fmtD(S.dates[S.N - 1])} · 更新 ${u.toLocaleString('zh-TW', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}`;
    $('loading').hidden = true; $('main').hidden = false;
    bind(); route();
  }).catch((e) => {
    console.error(e);
    $('loadingText').textContent = '資料載入失敗：' + e.message;
    document.querySelector('.spinner').hidden = true;
  });
})();
