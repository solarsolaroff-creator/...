(() => {
  const API_BASE = (location.protocol === 'file:' || location.origin === 'null')
    ? 'http://127.0.0.1:3777'
    : '';

  const CAT_MAP = {
    all: null,
    foryou: '__foryou__',
    ai: 'ИИ и данные',
    web: 'Веб и фронтенд',
    mobile: 'Мобильная разработка',
    devops: 'DevOps и инструменты',
    langs: 'Языки и код',
    industry: 'Индустрия',
  };

  const CAT_CLASS = {
    'ИИ и данные': 'cat-ai',
    'Веб и фронтенд': 'cat-web',
    'Мобильная разработка': 'cat-mobile',
    'DevOps и инструменты': 'cat-devops',
    'Языки и код': 'cat-langs',
    'Индустрия': 'cat-industry',
  };

  const currentYear = new Date().getFullYear();

  function loadYear() {
    try {
      const y = parseInt(localStorage.getItem('svodka_year'), 10);
      if (y >= 2000 && y <= 2100) return y;
    } catch {}
    return currentYear;
  }
  function saveYear() {
    try { localStorage.setItem('svodka_year', String(state.year)); } catch {}
  }
  function loadStyle() {
    try { const v = localStorage.getItem('svodka_style'); if (v === 'liquid' || v === 'm3') return v; } catch {}
    return 'm3';
  }
  function loadPrefs() {
    try { return JSON.parse(localStorage.getItem('svodka_prefs') || '{}') || {}; } catch { return {}; }
  }
  function savePrefs() {
    try { localStorage.setItem('svodka_prefs', JSON.stringify(state.prefs)); } catch {}
  }
  function bumpPref(cat) {
    if (!cat) return;
    state.prefs[cat] = (state.prefs[cat] || 0) + 1;
    savePrefs();
  }
  function prefScore(cat) { return state.prefs[cat] || 0; }

  const state = {
    items: [],
    sources: [],
    activeTab: 'all',
    query: '',
    loading: true,
    error: null,
    updatedAt: null,
    year: loadYear(),
    years: [currentYear, currentYear-1, currentYear-2, currentYear-3, currentYear-4, currentYear-5, currentYear-6],
    prefs: loadPrefs(),
    style: loadStyle(),
    liquidLenses: [],
  };

  // DOM
  const feedEl = document.getElementById('feed');
  const emptyEl = document.getElementById('emptyState');
  const statCountEl = document.getElementById('statCount');
  const statUpdatedEl = document.getElementById('statUpdated');
  const searchInput = document.getElementById('searchInput');
  const btnRefresh = document.getElementById('btnRefresh');
  const btnRefreshTop = document.getElementById('btnRefreshTop');
  const btnRetry = document.getElementById('btnRetry');
  const btnSettings = document.getElementById('btnSettings');
  const settingsOverlay = document.getElementById('settingsOverlay');
  const settingsClose = document.getElementById('settingsClose');
  const tabsEl = document.getElementById('tabs');
  const yearChipsEl = document.getElementById('yearChips');
  const styleChipsEl = document.getElementById('styleChips');
  const appEl = document.getElementById('app');

  const modalOverlay = document.getElementById('modalOverlay');
  const modalClose = document.getElementById('modalClose');
  const modalCat = document.getElementById('modalCat');
  const modalTitle = document.getElementById('modalTitle');
  const modalMeta = document.getElementById('modalMeta');
  const modalSummary = document.getElementById('modalSummary');
  const modalDesc = document.getElementById('modalDesc');
  const modalConf = document.getElementById('modalConf');
  const modalLink = document.getElementById('modalLink');

  function fmtTime(ts) {
    try {
      const d = new Date(ts);
      const now = new Date();
      const sameDay = d.toDateString() === now.toDateString();
      const yesterday = new Date(now - 86400000).toDateString() === d.toDateString();
      const time = d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
      if (sameDay) return `Сегодня, ${time}`;
      if (yesterday) return `Вчера, ${time}`;
      return d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' }) + ', ' + time;
    } catch { return ''; }
  }

  function relativeTime(ts) {
    const diff = Date.now() - ts;
    const m = Math.floor(diff / 60000);
    if (m < 1) return 'только что';
    if (m < 60) return `${m} мин назад`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h} ч назад`;
    const d = Math.floor(h / 24);
    if (d < 30) return `${d} дн назад`;
    const mo = Math.floor(d / 30);
    if (mo < 12) return `${mo} мес. назад`;
    return `${Math.floor(mo/12)} г. назад`;
  }

  function esc(s) {
    return (s || '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  }

  function plural(n) {
    const abs = Math.abs(n) % 100;
    const last = abs % 10;
    if (abs > 10 && abs < 20) return 'ей';
    if (last > 1 && last < 5) return 'и';
    if (last === 1) return 'ь';
    return 'ей';
  }

  function renderYearChips() {
    if (!yearChipsEl) return;
    yearChipsEl.innerHTML = state.years.map(y => `
      <button class="chip ${y === state.year ? 'selected' : ''}" data-year="${y}">${y}</button>
    `).join('');
  }

  function renderStyleChips() {
    if (!styleChipsEl) return;
    styleChipsEl.innerHTML = `
      <button class="chip ${state.style === 'm3' ? 'selected' : ''}" data-style="m3">Material 3</button>
      <button class="chip ${state.style === 'liquid' ? 'selected' : ''}" data-style="liquid">Жидкое стекло</button>
    `;
  }

  function getFiltered() {
    let items = state.items.slice();
    const tab = state.activeTab;
    const cat = CAT_MAP[tab];
    const q = state.query.trim().toLowerCase();

    if (cat && cat !== '__foryou__') {
      items = items.filter(it => it.category === cat);
    }
    if (q) {
      items = items.filter(it => {
        const hay = `${it.title} ${it.description} ${it.summary} ${it.sourceName} ${it.category}`.toLowerCase();
        return hay.includes(q);
      });
    }
    if (cat === '__foryou__') {
      const now = Date.now();
      items.sort((a,b) => {
        const sa = prefScore(a.category) * 3 + (a.confidence || 0) * 2 + Math.max(0, 1 - (now - a.pubDate) / (30*24*3600000));
        const sb = prefScore(b.category) * 3 + (b.confidence || 0) * 2 + Math.max(0, 1 - (now - b.pubDate) / (30*24*3600000));
        return sb - sa;
      });
    }
    return items;
  }

  function renderView() {
    const items = getFiltered();
    statCountEl.textContent = `${items.length} новост${plural(items.length)} за ${state.year}`;
    if (state.updatedAt) {
      statUpdatedEl.textContent = `Обновлено: ${relativeTime(state.updatedAt)}`;
    } else {
      statUpdatedEl.textContent = '—';
    }

    if (state.loading) {
      feedEl.innerHTML = `
        <div class="loading-wrap">
          <div class="spinner" aria-hidden="true"></div>
          <span>Загружаем новости за ${state.year} год...</span>
        </div>`;
      emptyEl.style.display = 'none';
      return;
    }

    if (!items.length) {
      feedEl.innerHTML = '';
      emptyEl.style.display = 'block';
      if (state.error && state.items.length === 0) {
        emptyEl.querySelector('.empty-title').textContent = 'Не удалось загрузить новости';
        emptyEl.querySelector('.empty-sub').textContent = state.error;
      } else if (state.query) {
        emptyEl.querySelector('.empty-title').textContent = 'Ничего не найдено';
        emptyEl.querySelector('.empty-sub').textContent = 'Попробуйте другой запрос, категорию или год.';
      } else if (state.activeTab === 'foryou') {
        emptyEl.querySelector('.empty-title').textContent = 'Лента «Для вас» пока учится';
        emptyEl.querySelector('.empty-sub').textContent = 'Открывайте новости — нейросеть запомнит интересы и подстроит ленту.';
      } else {
        emptyEl.querySelector('.empty-title').textContent = 'Нет новостей за этот период';
        emptyEl.querySelector('.empty-sub').textContent = `За ${state.year} год по выбранной категории ничего не найдено. Попробуйте другой год.`;
      }
      return;
    }

    emptyEl.style.display = 'none';
    feedEl.innerHTML = items.map(it => cardHtml(it)).join('');
  }

  function render() {
    renderView();
    if (state.style === 'liquid') scheduleLiquidRefresh();
  }

  function cardHtml(it) {
    const catClass = CAT_CLASS[it.category] || 'cat-industry';
    const conf = Math.round((it.confidence || 0) * 100);
    const summary = esc(it.summary || it.description || '').slice(0, 220);
    return `
      <article class="card" data-id="${esc(it.id)}" tabindex="0" role="button" aria-label="Открыть новость">
        <div class="lg-lens" data-lg-lens aria-hidden="true"></div>
        <div class="card-top">
          <div class="card-source">
            <span class="source-dot" style="background:${esc(it.sourceColor || '#888')}"></span>
            <span class="source-name">${esc(it.sourceName || it.source)}</span>
          </div>
          <div class="card-time">${esc(relativeTime(it.pubDate))}</div>
        </div>
        <h3 class="card-title">${esc(it.title)}</h3>
        <p class="card-summary">${summary || 'Нет описания.'}</p>
        <div class="card-bottom">
          <div class="card-tags">
            <span class="tag ${catClass}"><span class="conf-dot"></span>${esc(it.category)}</span>
            <span class="tag ai-tag">AI ${conf}%</span>
          </div>
          <span class="card-more">Подробнее</span>
        </div>
      </article>`;
  }

  function openModal(id) {
    const it = state.items.find(x => x.id === id);
    if (!it) return;
    bumpPref(it.category);
    modalCat.innerHTML = `<span class="tag ${CAT_CLASS[it.category] || 'cat-industry'}"><span class="conf-dot"></span>${esc(it.category)}</span>
      <span class="tag ai-tag">уверенность ${Math.round((it.confidence||0)*100)}%</span>`;
    modalTitle.textContent = it.title;
    modalMeta.innerHTML = `
      <span style="display:inline-flex;align-items:center;gap:8px"><span class="source-dot" style="background:${esc(it.sourceColor||'#888')}"></span>${esc(it.sourceName)}</span>
      <span class="sep">•</span>
      <span>${esc(fmtTime(it.pubDate))}</span>
    `;
    modalSummary.textContent = it.summary || it.description || 'Недостаточно текста для выжимки.';
    modalDesc.textContent = it.description || 'Описание отсутствует.';
    modalLink.href = it.link || '#';

    const scores = it.scores || {};
    const entries = Object.entries(scores).sort((a,b)=>b[1]-a[1]);
    if (entries.length) {
      modalConf.innerHTML = entries.map(([name, val], idx) => {
        const pct = Math.round(val * 100);
        const top = idx === 0 ? 'top' : '';
        return `
          <div class="conf-row ${top}">
            <div class="conf-label">${esc(name)}</div>
            <div class="conf-track"><div class="conf-fill" style="width:${Math.max(2,pct)}%"></div></div>
            <div class="conf-val">${pct}%</div>
          </div>`;
      }).join('');
    } else {
      modalConf.innerHTML = '<div style="color:#9aa3b2;font-size:14px">Нет данных.</div>';
    }

    modalOverlay.classList.add('open');
    modalOverlay.setAttribute('aria-hidden', 'false');
    document.body.style.overflow = 'hidden';
  }

  function closeModal() {
    modalOverlay.classList.remove('open');
    modalOverlay.setAttribute('aria-hidden', 'true');
    if (!settingsOverlay.classList.contains('open')) document.body.style.overflow = '';
  }

  function openSettings() {
    settingsOverlay.classList.add('open');
    settingsOverlay.setAttribute('aria-hidden', 'false');
    document.body.style.overflow = 'hidden';
  }
  function closeSettings() {
    settingsOverlay.classList.remove('open');
    settingsOverlay.setAttribute('aria-hidden', 'true');
    if (!modalOverlay.classList.contains('open')) document.body.style.overflow = '';
  }

  async function applyStyle(style, {persist=true} = {}) {
    state.style = style;
    if (persist) {
      try { localStorage.setItem('svodka_style', style); } catch {}
    }
    document.body.dataset.style = style;
    renderStyleChips();
    if (style === 'liquid') {
      await enableLiquidGlass();
    } else {
      await disableLiquidGlass();
    }
  }

  // ===== liquidGL (naughtyduk/liquidGL) integration =====
  // Стеклянные панели — это пустые .lg-lens, лежащие под контентом.
  // Снимок (snapshot) содержит только фон .app-bg: весь .app помечен data-liquid-ignore,
  // поэтому стекло преломляет цветные фигуры фона, а текст остаётся чётким сверху.
  let liquidRefreshTimer = null;

  function hasWebGL() {
    try {
      const c = document.createElement('canvas');
      return !!(c.getContext('webgl2') || c.getContext('webgl'));
    } catch {
      return false;
    }
  }

  function destroyLiquidLenses() {
    if (liquidRefreshTimer) {
      clearTimeout(liquidRefreshTimer);
      liquidRefreshTimer = null;
    }
    const list = state.liquidLenses || [];
    state.liquidLenses = [];
    for (const lens of list) {
      try { lens.destroy && lens.destroy(); } catch (e) { console.warn('liquidGL destroy error', e); }
    }
    document.body.classList.remove('liquid-gl');
  }

  function initLiquidGlass() {
    if (liquidRefreshTimer) {
      clearTimeout(liquidRefreshTimer);
      liquidRefreshTimer = null;
    }
    destroyLiquidLenses();
    if (state.style !== 'liquid') return;
    if (typeof window.liquidGL !== 'function' || !hasWebGL()) {
      // Остаётся CSS-фолбэк (обычное полупрозрачное стекло)
      return;
    }
    let raw = null;
    try {
      raw = window.liquidGL({
        target: '.lg-lens',
        snapshot: 'body',
        resolution: 1.5,
        zIndex: 10,
        refraction: 0.055,
        aberration: 0.25,
        bevelDepth: 0.14,
        bevelWidth: 0.25,
        frost: 1,
        shadow: true,
        specular: true,
        reveal: 'fade',
        magnify: 1.03,
        tint: 'rgba(255,255,255,0.07)',
      });
    } catch (e) {
      console.warn('liquidGL init failed, using CSS fallback', e);
      raw = null;
    }
    const list = Array.isArray(raw) ? raw : (raw ? [raw] : []);
    const ok = list.length > 0 && list.every(l => l && l.renderer);
    if (!ok) {
      for (const lens of list) {
        try { lens && lens.destroy && lens.destroy(); } catch {}
      }
      return;
    }
    state.liquidLenses = list;
    document.body.classList.add('liquid-gl');
    // Если GPU-контекст так и не поднялся — возвращаемся к CSS-фолбэку
    setTimeout(() => {
      if (state.style !== 'liquid' || state.liquidLenses !== list) return;
      const active = list.some(l => l._activated || l.renderer?.backend);
      if (!active) destroyLiquidLenses();
    }, 1200);
  }

  function scheduleLiquidRefresh() {
    if (state.style !== 'liquid') return;
    if (liquidRefreshTimer) clearTimeout(liquidRefreshTimer);
    liquidRefreshTimer = setTimeout(() => {
      liquidRefreshTimer = null;
      initLiquidGlass();
    }, 70);
  }

  async function enableLiquidGlass() {
    initLiquidGlass();
  }

  async function disableLiquidGlass() {
    destroyLiquidLenses();
  }

  async function loadMeta() {
    try {
      const res = await fetch(`${API_BASE}/api/meta`);
      if (!res.ok) return;
      const data = await res.json();
      if (data.ok && Array.isArray(data.years) && data.years.length) {
        state.years = data.years;
        if (!state.years.includes(state.year)) state.year = data.defaultYear || state.years[0];
        renderYearChips();
      }
    } catch {}
  }

  async function loadNews(refresh = false) {
    state.loading = true;
    state.error = null;
    if (btnRefresh) btnRefresh.classList.add('spinning');
    if (btnRefreshTop) btnRefreshTop.classList.add('spinning');
    render();
    try {
      const url = `${API_BASE}/api/news?year=${encodeURIComponent(state.year)}${refresh ? '&refresh=1' : ''}`;
      const res = await fetch(url, { headers: { 'Accept': 'application/json' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (!data.ok) throw new Error(data.error || 'Ошибка сервера');
      state.items = data.items || [];
      state.sources = data.sources || [];
      state.updatedAt = data.fetchedAt || data.ts || Date.now();
      state.error = null;
    } catch (e) {
      console.error('loadNews error', e);
      state.error = 'Не удалось связаться с сервером. Запустите: node server.js в папке svodka.';
    } finally {
      state.loading = false;
      if (btnRefresh) btnRefresh.classList.remove('spinning');
      if (btnRefreshTop) btnRefreshTop.classList.remove('spinning');
      render();
    }
  }

  // Events
  tabsEl.addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    const tab = chip.dataset.tab;
    if (!tab) return;
    state.activeTab = tab;
    tabsEl.querySelectorAll('.chip').forEach(c => c.classList.toggle('selected', c.dataset.tab === tab));
    render();
  });

  yearChipsEl.addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    const y = parseInt(chip.dataset.year, 10);
    if (!y || y === state.year) return;
    state.year = y;
    saveYear();
    renderYearChips();
    loadNews(false);
  });

  styleChipsEl.addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    const style = chip.dataset.style;
    if (!style || style === state.style) return;
    applyStyle(style);
  });

  let searchTimer = null;
  searchInput.addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.query = e.target.value || '';
      render();
    }, 180);
  });

  feedEl.addEventListener('click', (e) => {
    const card = e.target.closest('.card');
    if (!card) return;
    openModal(card.dataset.id);
  });
  feedEl.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const card = e.target.closest('.card');
    if (!card) return;
    e.preventDefault();
    openModal(card.dataset.id);
  });

  if (btnRefresh) btnRefresh.addEventListener('click', () => loadNews(true));
  if (btnRefreshTop) btnRefreshTop.addEventListener('click', () => loadNews(true));
  btnRetry.addEventListener('click', () => loadNews(true));
  btnSettings.addEventListener('click', openSettings);
  settingsClose.addEventListener('click', closeSettings);
  settingsOverlay.addEventListener('click', (e) => { if (e.target === settingsOverlay) closeSettings(); });

  modalClose.addEventListener('click', closeModal);
  modalOverlay.addEventListener('click', (e) => { if (e.target === modalOverlay) closeModal(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { closeModal(); closeSettings(); }
  });

  // «Жидкая» волна при нажатии (только в стиле «Жидкое стекло»)
  document.addEventListener('pointerdown', (e) => {
    if (state.style !== 'liquid') return;
    const host = e.target.closest('.card, .chip, .icon-btn, .btn-filled');
    if (!host) return;
    const rect = host.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const size = Math.max(rect.width, rect.height) * 2;
    const wave = document.createElement('span');
    wave.className = 'liquid-ripple';
    wave.style.width = wave.style.height = `${size}px`;
    wave.style.left = `${e.clientX - rect.left - size / 2}px`;
    wave.style.top = `${e.clientY - rect.top - size / 2}px`;
    host.appendChild(wave);
    setTimeout(() => wave.remove(), 680);
  }, { passive: true });

  // Блюр при прокрутке
  let scrollBlurTimer = null;
  window.addEventListener('scroll', () => {
    if (!document.body.classList.contains('is-scrolling')) {
      document.body.classList.add('is-scrolling');
    }
    clearTimeout(scrollBlurTimer);
    scrollBlurTimer = setTimeout(() => {
      document.body.classList.remove('is-scrolling');
    }, 110);
  }, { passive: true });

  // Init
  renderYearChips();
  renderStyleChips();
  applyStyle(state.style, {persist:false});
  loadMeta();
  loadNews(false);
  setInterval(() => loadNews(false), 5 * 60 * 1000);
})();
