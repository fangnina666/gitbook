/* StockBook docsify plugin — 只做畫面美化，不改報告內容 */
(function () {
  'use strict';

  // ---------- 報告類型（依檔名辨識） ----------
  var KINDS = [
    { re: /^result_combined_reco_/, icon: '📌', name: '選股摘要' },
    { re: /^result_美股_/, icon: '🇺🇸', name: '美股輿情' },
    { re: /^result_法人進出_/, icon: '🏦', name: '法人進出' },
    { re: /^result_法人偷偷買_/, icon: '🕵️', name: '法人偷偷買' },
    { re: /^result_台股券商分點_/, icon: '🧭', name: '券商分點' },
    { re: /^result_us_osint_gemini_/, icon: '🛰️', name: '美股 OSINT' },
    { re: /^osint_stealth_gemini_/, icon: '🛰️', name: '美股 Stealth (Gemini)' },
    { re: /^osint_stealth_openai_/, icon: '🛰️', name: '美股 Stealth (OpenAI)' },
    { re: /^result_wave_score_/, icon: '🌊', name: 'WaveScore' },
    { re: /^result_(TW|tw)_report_/, icon: '🇹🇼', name: '台股報告' }
  ];

  function stemOf(href) {
    if (!href) return '';
    var s = decodeURIComponent(href.split('?')[0]);
    s = s.substring(s.lastIndexOf('/') + 1);
    return s.replace(/\.md$/, '');
  }
  function kindOf(stem) {
    for (var i = 0; i < KINDS.length; i++) if (KINDS[i].re.test(stem)) return KINDS[i];
    return null;
  }
  function dateOf(stem) {
    var m = stem.match(/(20\d{2})(\d{2})(\d{2})/);
    return m ? { y: m[1], m: m[2], d: m[3] } : null;
  }

  // ---------- 深色模式 ----------
  var THEME_KEY = 'stockbook-theme';
  function setTheme(t) {
    document.documentElement.setAttribute('data-theme', t);
    try { localStorage.setItem(THEME_KEY, t); } catch (e) {}
    var btn = document.getElementById('sb-theme-toggle');
    if (btn) {
      btn.textContent = t === 'dark' ? '☀️' : '🌙';
      btn.title = t === 'dark' ? '切換為淺色模式' : '切換為深色模式';
    }
  }

  function ensureButtons() {
    if (document.getElementById('sb-theme-toggle')) return;
    var themeBtn = document.createElement('button');
    themeBtn.id = 'sb-theme-toggle';
    themeBtn.className = 'sb-fab';
    themeBtn.type = 'button';
    themeBtn.setAttribute('aria-label', '切換深色模式');
    themeBtn.onclick = function () {
      setTheme(document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark');
    };
    document.body.appendChild(themeBtn);
    setTheme(document.documentElement.getAttribute('data-theme') || 'light');

    var topBtn = document.createElement('button');
    topBtn.id = 'sb-to-top';
    topBtn.className = 'sb-fab';
    topBtn.type = 'button';
    topBtn.textContent = '↑';
    topBtn.title = '回到頂端';
    topBtn.setAttribute('aria-label', '回到頂端');
    topBtn.onclick = function () { window.scrollTo({ top: 0, behavior: 'smooth' }); };
    document.body.appendChild(topBtn);
    window.addEventListener('scroll', function () {
      topBtn.classList.toggle('show', window.scrollY > 600);
    }, { passive: true });
  }

  // ---------- 側邊欄：檔名改成易讀名稱 ----------
  function prettifySidebar() {
    var links = document.querySelectorAll('.sidebar-nav a');
    for (var i = 0; i < links.length; i++) {
      var a = links[i];
      if (a.dataset.sbDone) continue;
      a.dataset.sbDone = '1';
      var stem = stemOf(a.getAttribute('href'));
      var text = a.textContent.trim();
      a.dataset.sbStem = stem;
      if (text !== stem) continue; // 已有自訂標題（例如 📌 選股摘要）就不動
      var k = kindOf(stem);
      if (k) {
        a.textContent = k.icon + ' ' + k.name;
        a.title = stem;
      }
    }
  }

  // ---------- 快速選擇下拉選單 ----------
  function syncSelect() {
    var select = document.getElementById('md-select');
    if (!select) return;
    var cur = decodeURIComponent(location.hash.split('?')[0]);
    for (var j = 0; j < select.options.length; j++) {
      if (select.options[j].value && decodeURIComponent(select.options[j].value) === cur) { select.selectedIndex = j; return; }
    }
  }

  function buildSelect() {
    var sidebar = document.querySelector('.sidebar-nav');
    if (!sidebar || document.getElementById('md-select')) return;

    var box = document.createElement('div');
    box.className = 'sidebar-report-select';
    box.innerHTML = '<label for="md-select">📂 快速選擇報告</label>' +
      '<select id="md-select"><option value="">-- 載入報告中 --</option></select>';
    var searchBox = document.querySelector('.sidebar .search');
    if (searchBox) searchBox.after(box); else sidebar.insertBefore(box, sidebar.firstChild);

    var select = box.querySelector('select');
    select.addEventListener('change', function () { if (select.value) location.href = select.value; });

    setTimeout(function () {
      select.innerHTML = '<option value="">-- 請選擇報告 --</option>';
      var groups = {}, order = [];
      var links = document.querySelectorAll('.sidebar-nav a');
      for (var i = 0; i < links.length; i++) {
        var a = links[i], href = a.getAttribute('href');
        var text = a.textContent.trim();
        if (!href || /README|Uindex/.test(href) || text === '首頁' || text === '報告列表') continue;
        if (href.indexOf('?id=') !== -1) continue; // 頁內標題錨點不列入
        var stem = a.dataset.sbStem || stemOf(href);
        var d = dateOf(stem);
        var g = d ? d.y + ' 年 ' + d.m + ' 月' : '其他報告';
        if (!groups[g]) { groups[g] = []; order.push(g); }
        groups[g].push({ href: href, text: (d ? d.m + '/' + d.d + '  ' : '') + text });
      }
      order.forEach(function (g) {
        var og = document.createElement('optgroup');
        og.label = '📁 ' + g;
        groups[g].forEach(function (it) {
          var o = document.createElement('option');
          o.value = it.href;
          o.textContent = it.text;
          og.appendChild(o);
        });
        select.appendChild(og);
      });

      if (!location.hash || location.hash === '#/') {
        var first = select.querySelector('option[value]:not([value=""])');
        if (first) { select.value = first.value; location.href = first.value; }
      } else {
        syncSelect();
      }
    }, 300);
  }

  // ---------- 內文美化 ----------
  var CALLOUT_TITLES = { TIP: '💡 提示', NOTE: 'ℹ️ 說明', IMPORTANT: '📣 重要', WARNING: '⚠️ 注意', CAUTION: '🚨 警告', DANGER: '🚨 警告' };

  function enhanceCallouts(root) {
    root.querySelectorAll('blockquote').forEach(function (bq) {
      var p = bq.querySelector('p');
      if (!p) return;
      var m = p.innerHTML.match(/^\s*\[!(TIP|NOTE|IMPORTANT|WARNING|CAUTION|DANGER)\]\s*(<br\s*\/?>)?\s*/i);
      if (!m) return;
      var type = m[1].toUpperCase();
      p.innerHTML = p.innerHTML.slice(m[0].length);
      bq.classList.add('sb-callout', type.toLowerCase());
      var t = document.createElement('span');
      t.className = 'sb-callout-title';
      t.textContent = CALLOUT_TITLES[type];
      bq.insertBefore(t, bq.firstChild);
    });
  }

  function enhanceDividers(root) {
    root.querySelectorAll('p').forEach(function (p) {
      if (/^[─━—_\-=]{6,}$/.test(p.textContent.trim())) p.className = 'sb-divider';
    });
  }

  function esc(s) { return String(s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }

  function enhanceStockCards(root) {
    root.querySelectorAll('p').forEach(function (p) {
      var html = p.innerHTML;
      var m = html.match(/^\s*【([^】<]{2,80})】\s*(<br\s*\/?>)?\s*/);
      if (!m) return;
      var parts = m[1].split(/[｜|]/).map(function (s) { return s.trim(); }).filter(Boolean);
      var head = '<span class="sb-stock-head">';
      var first = parts.shift() || '';
      var cm = first.match(/^([0-9A-Z]{2,6}(?:\.[A-Z]+)?)\s+(.+)$/);
      if (cm) {
        head += '<span class="sb-stock-code">' + esc(cm[1]) + '</span><span class="sb-stock-name">' + esc(cm[2]) + '</span>';
      } else {
        head += '<span class="sb-stock-name">' + esc(first) + '</span>';
      }
      parts.forEach(function (c) { head += '<span class="sb-chip">' + esc(c) + '</span>'; });
      head += '</span>';
      p.innerHTML = head + html.slice(m[0].length);
      p.classList.add('sb-stock');
    });
  }

  var NUM_RE = /^[+\-−]?\$?[\d,]+(\.\d+)?\s?(%|倍|張|元|M|B|K)?$/;

  // ---------- 寬表格：緊湊模式＋欄位挑選 ----------
  // 英文或過長的欄名換成中文短名（滑鼠停在表頭可看原名）
  var SHORT = {
    'ticker': '代號', 'name': '名稱', '股票代號': '代號', '股票名稱': '名稱', '股票名稱(標籤)': '名稱',
    '產業名稱': '產業', '最新日': '日期', '最新買超': '最新買超(張)',
    'recent_pos_days': '近期買超天數', 'small_recent_days': '小量天數', 'accel_ratio': '加速比',
    'accel_score': '加速分', 'decay_score': '衰退分', 'z_recent': '近期Z值',
    '資料來源SID': '來源', '來源SID': '來源', '合理價格參考': '合理價', '上漲潛力判斷': '上漲潛力',
    '股價趨勢標籤': '趨勢標籤', '分點連買天數': '分點連買', '分點變化率': '分點Δ',
    'broker_focus_score': '分點集中分', '法人Z分數_norm': '法人Z', '連買天數': '法人連買',
    '法人急買倍數': '急買倍數', '法人Δ變化率_norm': '法人Δ', 'inst_acc_score': '法人累積分',
    'inst_surge_score': '法人爆量分', '最近一日股價': '股價', '近段漲幅(%)': '近段%',
    'wave_score': 'WaveScore', '價格有效天數': '有效天數', '漲幅_5D(%)': '5日%',
    '漲幅_10D(%)': '10日%', '漲幅_20D(%)': '20日%', 'price_trigger': '觸發價差',
    'first_up_5d_ret_pct': '啟動5日%'
  };
  // 預設隱藏的次要欄位（內部計算分數、來源編號），可在「挑選欄位」打開
  var MINOR = [
    'recent_pos_days', 'small_recent_days', 'decay_score', 'z_recent', '資料來源SID', '來源SID',
    '分點佔比', '分點連買天數', '分點變化率', 'broker_focus_score', '法人Z分數_norm', '法人佔比',
    '連買天數', '法人急買倍數', '法人Δ變化率_norm', 'inst_acc_score', 'inst_surge_score',
    'price_trigger', '成交量'
  ];
  var EMPTY = { '': 1, 'nan': 1, 'NaN': 1, 'None': 1, '暫無資訊': 1, '資料不足': 1, '—': 1, '-': 1, 'N/A': 1 };
  var COMPACT_MIN_COLS = 6;
  var COLS_KEY = 'stockbook-cols:';

  // 只改顯示：長小數取兩位、大數字改「萬」、8 碼日期改 MM/DD
  function fmtCell(v, h) {
    if (/^\d{8}$/.test(v) && /^20\d{2}[01]\d[0-3]\d$/.test(v)) return v.slice(4, 6) + '/' + v.slice(6);
    var pct = /%|漲幅|ret/i.test(h);
    if (/^-?\d+\.\d+%?$/.test(v)) {
      var x = parseFloat(v);
      if (h === '最新買超') return Math.round(x / 1000).toLocaleString('zh-TW');
      if (Math.abs(x) >= 100000) return (x / 10000).toLocaleString('zh-TW', { maximumFractionDigits: 1 }) + '萬';
      if (pct) return (x > 0 ? '+' : '') + x.toFixed(1) + '%';
      if (/\.\d{3,}$/.test(v)) return x.toFixed(Math.abs(x) >= 100 ? 0 : 2);
    }
    if (pct && /^-?\d+$/.test(v) && /\(%\)|%$/.test(h)) return (+v > 0 ? '+' : '') + v + '%';
    if (EMPTY[v] && v !== '') return '—';
    return v;
  }

  function colKey(heads) {
    return COLS_KEY + heads.join('|');
  }
  function loadCols(heads) {
    try {
      var v = JSON.parse(localStorage.getItem(colKey(heads)) || 'null');
      return Array.isArray(v) ? v : null;
    } catch (e) { return null; }
  }
  function saveCols(heads, visible) {
    try { localStorage.setItem(colKey(heads), JSON.stringify(visible)); } catch (e) {}
  }
  function clearCols(heads) {
    try { localStorage.removeItem(colKey(heads)); } catch (e) {}
  }

  function applyCols(table, info, visible) {
    var shown = 0;
    info.forEach(function (c) {
      var on = visible.indexOf(c.h) !== -1;
      if (on) shown++;
      c.cells.forEach(function (td) { td.classList.toggle('sb-hide', !on); });
    });
    var box = table.closest('.sb-table-box');
    if (!box) return;
    var count = box.querySelector('.sb-cols-count');
    if (count) count.textContent = '欄位 ' + shown + '／' + info.length;
    box.querySelectorAll('.sb-chip-col').forEach(function (b) {
      b.setAttribute('aria-pressed', visible.indexOf(b.dataset.col) !== -1 ? 'true' : 'false');
    });
  }

  function buildColumnPicker(table, wrap, info, heads) {
    var defaults = info.filter(function (c) { return !c.why; }).map(function (c) { return c.h; });
    var visible = loadCols(heads) || defaults.slice();

    var box = document.createElement('div');
    box.className = 'sb-table-box';
    wrap.parentNode.insertBefore(box, wrap);

    var consts = info.filter(function (c) { return c.why === '全部相同' && c.vals[0]; });
    var pick = document.createElement('details');
    pick.className = 'sb-cols';
    pick.innerHTML = '<summary><span class="sb-cols-count"></span><span class="sb-cols-toggle">挑選欄位</span></summary>' +
      '<div class="sb-cols-chips">' +
      info.map(function (c) {
        return '<button type="button" class="sb-chip-col" data-col="' + esc(c.h) + '"' +
          (c.why ? ' data-why="' + esc(c.why) + '"' : '') + ' title="' + esc(c.h) + '">' + esc(SHORT[c.h] || c.h) + '</button>';
      }).join('') +
      '<button type="button" class="sb-chip-reset">還原建議</button></div>';
    box.appendChild(pick);

    if (consts.length) {
      var note = document.createElement('p');
      note.className = 'sb-cols-note';
      note.innerHTML = consts.map(function (c) {
        return '<span>' + esc(SHORT[c.h] || c.h) + '：<b>' + esc(fmtCell(c.vals[0], c.h)) + '</b></span>';
      }).join('');
      box.appendChild(note);
    }
    box.appendChild(wrap);

    pick.addEventListener('click', function (e) {
      var b = e.target.closest('button');
      if (!b) return;
      if (b.classList.contains('sb-chip-reset')) {
        visible = defaults.slice();
        clearCols(heads);
      } else {
        var h = b.dataset.col, i = visible.indexOf(h);
        if (i === -1) visible.push(h); else visible.splice(i, 1);
        saveCols(heads, visible);
      }
      applyCols(table, info, visible);
    });
    applyCols(table, info, visible);
  }

  function enhanceTables(root) {
    root.querySelectorAll('table').forEach(function (table) {
      if (table.dataset.sbDone) return;
      table.dataset.sbDone = '1';
      var parent = table.parentElement;
      var scrollable = parent && parent.tagName === 'DIV' && /overflow/.test(parent.getAttribute('style') || '');
      var wrap = parent;
      if (!scrollable && !(parent && parent.classList.contains('sb-table-wrap'))) {
        wrap = document.createElement('div');
        wrap.className = 'sb-table-wrap';
        parent.insertBefore(wrap, table);
        wrap.appendChild(table);
      }

      var headEls = Array.prototype.slice.call(table.querySelectorAll('thead th'));
      var heads = headEls.map(function (th) { return th.textContent.trim(); });
      var rows = Array.prototype.slice.call(table.querySelectorAll('tbody tr'));
      var compact = heads.length >= COMPACT_MIN_COLS;

      var info = heads.map(function (h, i) {
        return { h: h, i: i, th: headEls[i], cells: [headEls[i]], vals: [], empty: 0, num: 0, maxLen: 0, why: '' };
      });
      rows.forEach(function (tr) {
        Array.prototype.forEach.call(tr.children, function (td, i) {
          var c = info[i];
          var t = td.textContent.trim();
          if (c) {
            c.cells.push(td);
            c.vals.push(t);
            if (EMPTY[t]) c.empty++;
            if (t.length > c.maxLen) c.maxLen = t.length;
          }
          var h = c ? c.h : '';

          if (compact && !td.children.length && c) {
            var f = fmtCell(t, h);
            if (f !== t) { td.title = t; td.textContent = f; t = f; }
          }
          if (t.length > 36 || (compact && t.length > 24)) td.classList.add('sb-wrap');
          if (/^(代號|代碼|股票代號|Ticker|ticker|Symbol)$/.test(h.trim()) || (i === 0 && /^\d{4,6}[A-Z]?$/.test(t) && /代/.test(h))) {
            td.classList.add('sb-code');
            return;
          }
          if (NUM_RE.test(t)) {
            if (c) c.num++;
            td.classList.add('sb-num');
            if (/^\+/.test(t)) td.classList.add('sb-up');
            else if (/^[\-−]/.test(t) && /[1-9]/.test(t)) td.classList.add('sb-down');
          }
        });
      });
      info.forEach(function (c) {
        var filled = c.vals.length - c.empty;
        if (filled && c.num / filled >= 0.6) c.th.classList.add('sb-num');
      });

      if (!compact) return;
      table.classList.add('sb-compact');

      // 中文短欄名
      info.forEach(function (c) {
        var s = SHORT[c.h];
        if (s && s !== c.h) c.th.innerHTML = '<abbr title="' + esc(c.h) + '">' + esc(s) + '</abbr>';
      });

      // 預設隱藏：幾乎全空、整欄相同、次要欄位（前兩欄永遠顯示）
      info.forEach(function (c) {
        if (c.i < 2 || !c.vals.length) return;
        var uniq = c.vals.filter(function (v, k, a) { return a.indexOf(v) === k; });
        if (c.empty / c.vals.length >= 0.7) c.why = '幾乎全空';
        else if (uniq.length === 1 && c.vals.length > 2) c.why = '全部相同';
        else if (MINOR.indexOf(c.h) !== -1) c.why = '次要欄位';
      });

      buildColumnPicker(table, wrap, info, heads);
    });
  }

  function addReportHead(root, vm) {
    var path = (vm && vm.route && vm.route.path) || '';
    var stem = stemOf(path);
    if (!/reports_his/.test(path) || !stem) return;
    var k = kindOf(stem), d = dateOf(stem);
    if (!k && !d) return;
    var el = document.createElement('div');
    el.className = 'sb-report-head';
    el.innerHTML = (k ? '<span class="sb-report-kind">' + k.icon + ' ' + esc(k.name) + '</span>' : '') +
      (d ? '<span>📅 ' + d.y + '-' + d.m + '-' + d.d + '</span>' : '');
    root.insertBefore(el, root.firstChild);
  }

  window.StockBookPlugin = function (hook, vm) {
    hook.doneEach(function () {
      ensureButtons();
      prettifySidebar();
      buildSelect();
      syncSelect();
      var root = document.querySelector('.markdown-section');
      if (!root) return;
      enhanceCallouts(root);
      enhanceDividers(root);
      enhanceStockCards(root);
      enhanceTables(root);
      addReportHead(root, vm);
    });
  };
})();
