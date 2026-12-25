/* 電腦版分析：獨立頁面，只讀 data/desktop/latest.json（電腦版的 publish_web.py 每天早上上傳） */
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const fmt = (x, n = 0) => isNum(x) ? x.toLocaleString('zh-TW', { minimumFractionDigits: n, maximumFractionDigits: n }) : '—';
  const sgn = (x, n = 0, u = '') => isNum(x) ? (x > 0 ? '+' : '') + fmt(x, n) + u : '—';
  const cls = (x) => !isNum(x) || x === 0 ? '' : x > 0 ? 'up' : 'down';
  const col = (x, n = 0, u = '') => `<span class="${cls(x)}">${sgn(x, n, u)}</span>`;
  const day = (d) => { const s = String(d ?? '').replace(/-/g, ''); return s.length === 8 ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6)}` : '—'; };
  const stk = (r) => `<a class="stk" href="./#stock/${esc(r.code)}">${esc(r.code)} ${esc(r.name)}</a>`;

  // cols: [標題, 取值函式, 是否靠左, 額外 class]
  function table(cols, rows) {
    if (!rows || !rows.length) return '<div class="empty">沒有資料</div>';
    const c = (x) => [x[2] ? 'l' : '', x[3] || ''].join(' ').trim();
    return `<div class="tbl-wrap"><table><thead><tr>${cols.map((x) => `<th class="${x[2] ? 'l' : ''}">${x[0]}</th>`).join('')}</tr></thead><tbody>${
      rows.map((r, i) => `<tr>${cols.map((x) => `<td class="${c(x)}">${x[1](r, i)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
  }
  const kpis = (a) => `<div class="kpis">${a.map(([k, v, s, c]) => `<div class="kpi"><div class="k">${k}</div><div class="v ${c || ''}">${v}</div><div class="s">${s || ''}</div></div>`).join('')}</div>`;
  const card = (id, title, note, html) => `<section class="card" id="${id}" style="scroll-margin-top:110px"><div class="card-head"><h2>${title}</h2><span class="muted small">${note || ''}</span></div>${html}</section>`;
  const missing = '<div class="empty">這次上傳沒有這項資料</div>';

  function regime(g) {
    if (!g) return card('regime', '大盤多空', '', missing);
    const L = g.last, d = g.defs[L.regime] || {}, name = (k) => esc((g.defs[k] || {}).label || k);
    const st = Object.keys(g.defs).filter((k) => g.stats[k]).map((k) => ({ k, ...g.stats[k] }));
    const s = (r, h) => r[h] && r[h].n ? `${col(r[h].avg, 1, '%')} <span class="muted small">${fmt(r[h].win)}%</span>` : '—';
    return card('regime', '大盤多空', `資料日 ${day(L.date)}`,
      kpis([
        ['目前狀態', name(L.regime), `趨勢分 ${sgn(L.T)}，籌碼分 ${sgn(L.W)}`, 'sm'],
        ['參考持股水位', esc(d.pos), esc(d.action), 'sm'],
        ['加權指數', fmt(L.close), `20 日線 ${fmt(L.ma20)}・60 日線 ${fmt(L.ma60)}`],
        ['外資近 5 日', sgn(L.f5, 0, ' 億'), `近 20 日 ${sgn(L.f20, 0, ' 億')}`, cls(L.f5)],
        ['融資維持率（估計）', fmt(L.maint, 1) + '%', `低於 130% 的個股占 ${fmt(L.p130, 1)}%`],
        ['融資餘額', fmt(L.mg_amt) + ' 億', `近 20 日 ${sgn(L.mg20, 1, '%')}`],
      ]) +
      `<ul class="tips">${(d.tips || []).map((t) => `<li>${esc(t)}</li>`).join('')}</ul>` +
      `<div class="grid2"><div><h3>進場條件（達成 ${g.checks.filter((c) => c.ok).length}／${g.checks.length}）</h3><ul class="checks">${
        g.checks.map((c) => `<li><span class="st">${c.ok ? '✓ 達成' : '✗ 未達'}</span><span>${esc(c.label)}<br><span class="muted small">${esc(c.detail)}</span></span></li>`).join('')}</ul></div>` +
      `<div><h3>最近的狀態變化</h3>${table([['日期', (r) => day(r.date), 1], ['變化', (r) => `${name(r.from)} → ${name(r.to)}`, 1], ['指數', (r) => fmt(r.close)]], g.changes)}</div></div>` +
      `<h3>各狀態之後，加權指數的平均漲跌（小字是上漲機率）</h3>` +
      table([['狀態', (r) => name(r.k), 1], ['天數', (r) => fmt(r.n)], ['5 日後', (r) => s(r, 5)], ['20 日後', (r) => s(r, 20)], ['60 日後', (r) => s(r, 60)]], st) +
      `<p class="muted small">規則是人為訂的經驗法則，統計從 2025 年初開始，期間大多是多頭；天數少的狀態幾乎沒有參考性。</p>`);
  }

  function follow(f) {
    if (!f) return card('follow', '跟單分點', '', missing);
    const cols = [
      ['股票', stk, 1], ['產業', (r) => esc(r.industry), 1], ['淨買賣（張）', (r) => col(r.net)], ['金額（萬元）', (r) => col(r.amount_wan)],
      ['收盤', (r) => fmt(r.price, 2)], ['當日漲跌', (r) => col(r.change_pct, 2, '%')], ['買／賣分點數', (r) => `${fmt(r.n_buy)}／${fmt(r.n_sell)}`],
      ['主要分點（張）', (r) => r.branches.slice(0, 3).map((b) => `<span class="rtag" title="過去跟單 ${fmt(b.follow_n)} 次，5 日平均超額 ${sgn(b.follow_exc, 2, '%')}，勝率 ${fmt(b.follow_win)}%">${esc(b.branch)} ${sgn(b.net)}</span>`).join(''), 1, 'wrap'],
    ];
    const seen = {};
    [...f.buys, ...f.sells].forEach((r) => r.branches.forEach((b) => { seen[b.branch] = b; }));
    const brs = Object.values(seen).sort((a, b) => b.follow_exc - a.follow_exc);
    return card('follow', '跟單分點', `分點資料日 ${(f.dates || []).map(day).join('、')}`,
      `<p class="muted small">過去「買超後隔天跟進、持有 5 日」平均贏加權指數 1% 以上（至少 50 次）的分點，共 ${fmt(f.n_branches)} 個，已排除 ${fmt(f.n_excluded_flip)} 個隔日沖分點。</p>` +
      `<h3>合計買超</h3>${table(cols, f.buys)}<h3>合計賣超</h3>${table(cols, f.sells)}` +
      `<h3>上表分點的過去跟單成績</h3>${table([['分點', (b) => esc(b.branch), 1], ['次數', (b) => fmt(b.follow_n)], ['5 日平均超額', (b) => col(b.follow_exc, 2, '%')], ['勝率', (b) => fmt(b.follow_win, 1) + '%']], brs)}` +
      `<p class="muted small">分點是看過去成績挑出來的，之後不一定會延續。超額報酬未扣交易成本。</p>`);
  }

  function cost(c) {
    if (!c) return card('cost', '法人成本', '', missing);
    const cols = [
      ['股票', stk, 1], ['收盤', (r) => fmt(r.close, 2)], ['推估成本', (r) => fmt(r.cost, 2)], ['現價比成本', (r) => col(r.gap_pct, 1, '%')],
      ['部位市值（億）', (r) => fmt(r.value_yi)], ['帳上損益（億）', (r) => col(r.pnl_yi, 1)], ['近 20 日買賣（張）', (r) => col(r.net20_lots)], ['這波起點', (r) => day(r.since)],
    ];
    const who = (n, w) => !w ? '' : `<h3>${n}：${fmt(w.n)} 檔合計，現價比成本 ${sgn(w.gap, 1, '%')}，高於成本 ${fmt(w.above)} 檔、低於成本 ${fmt(w.below)} 檔</h3>` +
      `<p class="muted small">跌破成本、近 20 日仍在買</p>${table(cols, w.below_add)}<p class="muted small">現價在成本 ±3% 以內</p>${table(cols, w.near_cost)}`;
    return card('cost', '法人成本', `資料日 ${day(c.asof)}`, who('投信', c.trust) + who('外資', c.foreign) +
      `<p class="muted small">交易所只公布買賣張數，不公布價格。這裡用每天的（最高＋最低＋收盤）÷3 推估，只算近一年這一波買進的部位，不是法人真正的成本。</p>`);
  }

  function reco(r) {
    if (!r) return card('reco', '綜合推薦（電腦版）', '', missing);
    const cols = [
      ['名次', (x, i) => i + 1], ['股票', stk, 1], ['產業', (x) => esc(x.industry), 1], ['訊號', (x) => (x.signals || []).map((t) => `<span class="rtag">${esc(t)}</span>`).join(''), 1],
      ['買超法人', (x) => esc(x.party || '—'), 1], ['原始分數', (x) => fmt(x.composite_score, 3)], ['v2 分數', (x) => fmt(x.score_v2, 1)],
      ['提醒', (x) => (x.risk_tags || []).map(esc).join('、') || '—', 1],
    ];
    const v = r.verify;
    return card('reco', '綜合推薦（電腦版）', '',
      `<p class="muted small">用公式把籌碼共振、法人偷偷買、券商偷偷買合起來計分，和網頁上由 AI 讀報告產生的「綜合推薦」是不同的名單。</p>` +
      (v ? `<div class="note ${v.verdict.level === 'bad' || v.verdict.level === 'warn' ? 'warn' : ''}">${esc(v.verdict.text)}</div>` +
        table([['期間', (p) => esc(p.label), 1], ['日期', (p) => p.days ? `${day(p.from)}～${day(p.to)}` : '—', 1], ['天數', (p) => fmt(p.days)], [`v2 前 ${v.top_k} 名`, (p) => col(p.v2, 2, '%')],
          [`原始前 ${v.top_k} 名`, (p) => col(p.orig, 2, '%')], ['全部候選', (p) => col(p.pool, 2, '%')], ['v2 − 原始', (p) => col(p.diff, 2, '%')], ['t 值', (p) => fmt(p.t, 2)]], v.periods) +
        `<p class="muted small">隔日收盤進場、持有 ${v.horizon} 個交易日、扣成本 ${v.cost}%，和一般股票平均比。t 值絕對值不到 2，代表差距還可能只是運氣。計算於 ${esc(v.generated)}。</p>` : '') +
      `<h3>原始排序</h3>${r.orig ? table(cols, r.orig) : '<div class="empty">這次上傳沒有原始排序的名單</div>'}` +
      `<h3>v2 排序（試行中）</h3>${table(cols, r.v2)}`);
  }

  function render(D) {
    $('asof').textContent = day(D.date);
    const age = (Date.now() - new Date(D.generated.replace(' ', 'T') + ':00+08:00')) / 864e5;
    const warn = [];
    if (age > 2) warn.push(`資料停在 ${esc(D.generated)}，已經 ${Math.floor(age)} 天沒有更新，可能是電腦沒開機。`);
    if (!D.has_broker) warn.push('這份資料產生時，當天的券商分點還沒匯入，跟單分點與綜合推薦可能不完整。');
    $('stale').innerHTML = warn.join('<br>'); $('stale').hidden = !warn.length;
    $('body').innerHTML = regime(D.regime) + follow(D.follow) + cost(D.cost) + reco(D.reco) +
      `<p class="muted small foot">電腦版產生於 ${esc(D.generated)}（台北時間）</p>`;
    if (location.hash) document.getElementById(location.hash.slice(1))?.scrollIntoView();
  }

  const icon = () => { $('themeBtn').textContent = document.documentElement.getAttribute('data-theme') === 'dark' ? '☀️' : '🌙'; };
  icon();
  $('themeBtn').addEventListener('click', () => {
    const t = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', t);
    try { localStorage.setItem('stockbook-theme', t); } catch (e) {}
    icon();
  });

  fetch('data/desktop/latest.json', { cache: 'no-cache' })
    .then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
    .then(render)
    .catch((e) => { console.error(e); $('body').innerHTML = `<div class="empty">資料載入失敗：${esc(e.message)}</div>`; });
})();
