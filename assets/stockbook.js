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

  function esc(s) { return s.replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }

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

  function enhanceTables(root) {
    root.querySelectorAll('table').forEach(function (table) {
      var parent = table.parentElement;
      var scrollable = parent && parent.tagName === 'DIV' && /overflow/.test(parent.getAttribute('style') || '');
      if (!scrollable && !(parent && parent.classList.contains('sb-table-wrap'))) {
        var wrap = document.createElement('div');
        wrap.className = 'sb-table-wrap';
        parent.insertBefore(wrap, table);
        wrap.appendChild(table);
      }

      var heads = table.querySelectorAll('thead th');
      var rows = table.querySelectorAll('tbody tr');
      var numCount = [], total = [];
      rows.forEach(function (tr) {
        Array.prototype.forEach.call(tr.children, function (td, i) {
          var t = td.textContent.trim();
          total[i] = (total[i] || 0) + (t ? 1 : 0);
          if (t.length > 36) td.classList.add('sb-wrap');
          var h = heads[i] ? heads[i].textContent : '';
          if (/^(代號|代碼|股票代號|Ticker|ticker|Symbol)$/.test(h.trim()) || (i === 0 && /^\d{4,6}[A-Z]?$/.test(t) && /代/.test(h))) {
            td.classList.add('sb-code');
            return;
          }
          if (NUM_RE.test(t)) {
            numCount[i] = (numCount[i] || 0) + 1;
            td.classList.add('sb-num');
            if (/^\+/.test(t)) td.classList.add('sb-up');
            else if (/^[\-−]/.test(t) && /[1-9]/.test(t)) td.classList.add('sb-down');
          }
        });
      });
      heads.forEach(function (th, i) {
        if (total[i] && numCount[i] / total[i] >= 0.6) th.classList.add('sb-num');
      });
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
