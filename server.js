const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const PORT = process.env.PORT || 3777;
const ROOT = __dirname;

const CATEGORIES = ['ИИ и данные', 'Веб и фронтенд', 'Мобильная разработка', 'DevOps и инструменты', 'Языки и код', 'Индустрия'];

function buildSources(year) {
  const y = parseInt(year, 10) || new Date().getFullYear();
  const after = `${y}-01-01`;
  const before = `${y}-12-31`;
  const q = encodeURIComponent(`программирование after:${after} before:${before}`);
  const q2 = encodeURIComponent(`software development программирование after:${after} before:${before}`);
  return [
    { id: 'gnews', name: 'Google Новости', url: `https://news.google.com/rss/search?q=${q}&hl=ru&gl=RU&ceid=RU:ru`, color: '#4285f4' },
    { id: 'gnews2', name: 'Google Новости (EN/RU)', url: `https://news.google.com/rss/search?q=${q2}&hl=ru&gl=RU&ceid=RU:ru`, color: '#7aa2ff' },
    { id: 'habr', name: 'Хабр', url: 'https://habr.com/ru/rss/articles/?fl=ru', color: '#78a8b8' },
    { id: 'habrnews', name: 'Хабр Новости', url: 'https://habr.com/ru/rss/news/?fl=ru', color: '#5f95a8' },
  ];
}

// --- Tiny feedforward neural network for topic classification ---
class TinyNN {
  constructor() {
    this.vocab = {};
    this.vocabSize = 0;
    this.hiddenSize = 16;
    this.categories = CATEGORIES;
    this.W1 = null; this.b1 = null; this.W2 = null; this.b2 = null;
    this.trained = false;
  }

  tokenize(text) {
    return (text || '')
      .toLowerCase()
      .replace(/ё/g, 'е')
      .replace(/<[^>]+>/g, ' ')
      .replace(/[^a-zа-я0-9+#\s]/gi, ' ')
      .split(/\s+/)
      .filter(w => w.length > 1);
  }

  buildVocab(samples) {
    const df = {};
    for (const s of samples) {
      const seen = new Set(this.tokenize(s.text));
      for (const t of seen) df[t] = (df[t] || 0) + 1;
    }
    const entries = Object.entries(df).sort((a,b) => b[1]-a[1]).slice(0, 350);
    this.vocab = {};
    entries.forEach(([w,i]) => { this.vocab[w] = i; });
    this.vocabSize = entries.length;
  }

  vectorize(text) {
    const v = new Float32Array(this.vocabSize);
    const tokens = this.tokenize(text);
    for (const t of tokens) {
      if (this.vocab[t] !== undefined) v[this.vocab[t]] += 1;
    }
    let norm = 0; for (let i=0;i<v.length;i++) norm += v[i]*v[i];
    norm = Math.sqrt(norm) || 1;
    for (let i=0;i<v.length;i++) v[i] /= norm;
    return v;
  }

  relu(x) { return x > 0 ? x : 0; }
  softmax(arr) {
    const max = Math.max(...arr);
    const exps = arr.map(x => Math.exp(x - max));
    const s = exps.reduce((a,b)=>a+b,0) || 1;
    return exps.map(x => x/s);
  }

  initWeights() {
    const inSize = this.vocabSize;
    const h = this.hiddenSize;
    const out = this.categories.length;
    const rand = (n) => {
      const a = new Float32Array(n);
      for (let i=0;i<n;i++) a[i] = (Math.random() - 0.5) * 0.5;
      return a;
    };
    this.W1 = rand(inSize * h); this.b1 = new Float32Array(h);
    this.W2 = rand(h * out); this.b2 = new Float32Array(out);
  }

  forward(x) {
    const h = this.hiddenSize;
    const out = this.categories.length;
    const hidden = new Float32Array(h);
    for (let j=0;j<h;j++) {
      let sum = this.b1[j];
      for (let i=0;i<this.vocabSize;i++) sum += x[i] * this.W1[i*h + j];
      hidden[j] = this.relu(sum);
    }
    const logits = new Array(out).fill(0);
    for (let k=0;k<out;k++) {
      let sum = this.b2[k];
      for (let j=0;j<h;j++) sum += hidden[j] * this.W2[j*out + k];
      logits[k] = sum;
    }
    const probs = this.softmax(logits);
    return { hidden, probs };
  }

  train(samples, epochs = 260, lr = 0.09) {
    this.buildVocab(samples);
    if (this.vocabSize === 0) return;
    this.initWeights();
    const h = this.hiddenSize;
    const out = this.categories.length;
    for (let ep=0; ep<epochs; ep++) {
      for (let i = samples.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i+1));
        [samples[i], samples[j]] = [samples[j], samples[i]];
      }
      for (const s of samples) {
        const x = this.vectorize(s.text);
        const y = this.categories.indexOf(s.label);
        if (y < 0) continue;
        const { hidden, probs } = this.forward(x);
        const dlogits = probs.slice();
        dlogits[y] -= 1;
        const dHidden = new Float32Array(h);
        for (let k=0;k<out;k++) {
          const g = dlogits[k];
          this.b2[k] -= lr * g;
          for (let j=0;j<h;j++) {
            dHidden[j] += g * this.W2[j*out + k];
            this.W2[j*out + k] -= lr * g * hidden[j];
          }
        }
        for (let j=0;j<h;j++) {
          const dh = hidden[j] > 0 ? dHidden[j] : 0;
          this.b1[j] -= lr * dh;
          for (let i=0;i<this.vocabSize;i++) {
            this.W1[i*h + j] -= lr * dh * x[i];
          }
        }
      }
      if (ep % 80 === 0 && ep > 0) lr *= 0.7;
    }
    this.trained = true;
  }

  predict(text) {
    if (!this.trained || this.vocabSize === 0) {
      return { category: 'Индустрия', confidence: 0.2, scores: {} };
    }
    const x = this.vectorize(text);
    const { probs } = this.forward(x);
    let best = 0;
    for (let i=1;i<probs.length;i++) if (probs[i] > probs[best]) best = i;
    const scores = {};
    this.categories.forEach((c,i)=> scores[c] = +probs[i].toFixed(4));
    return { category: this.categories[best], confidence: +probs[best].toFixed(4), scores };
  }
}

function trainingData() {
  const data = [
    // ИИ и данные
    ['нейросеть модель машинное обучение обучение данных', 'ИИ и данные'],
    ['OpenAI выпустила новую модель GPT для разработчиков', 'ИИ и данные'],
    ['LLM большая языковая модель генерация текста', 'ИИ и данные'],
    ['ИИ агент автоматизация кода Copilot', 'ИИ и данные'],
    ['машинное обучение датасет тренировка нейросети', 'ИИ и данные'],
    ['компьютерное зрение распознавание изображений модель', 'ИИ и данные'],
    ['Python библиотека PyTorch TensorFlow обучение модели', 'ИИ и данные'],
    ['векторная база данных embeddings RAG поиск', 'ИИ и данные'],
    ['fine tuning дообучение модели параметры', 'ИИ и данные'],
    ['генеративный ИИ создание изображений видео', 'ИИ и данные'],
    ['data science аналитика данных pandas', 'ИИ и данные'],
    ['нейронная сеть классификация прогнозирование', 'ИИ и данные'],
    // Веб и фронтенд
    ['React выпустил новую версию фреймворк фронтенд', 'Веб и фронтенд'],
    ['JavaScript TypeScript веб разработка браузер', 'Веб и фронтенд'],
    ['CSS HTML верстка интерфейс сайта', 'Веб и фронтенд'],
    ['Vue Angular frontend компонент UI', 'Веб и фронтенд'],
    ['Next.js SSR веб приложение рендеринг', 'Веб и фронтенд'],
    ['браузер Chrome API WebAssembly производительность', 'Веб и фронтенд'],
    ['веб сайт accessibility доступность интерфейс', 'Веб и фронтенд'],
    ['Node.js backend API REST GraphQL сервер', 'Веб и фронтенд'],
    ['npm пакет зависимость сборка webpack vite', 'Веб и фронтенд'],
    ['fullstack разработка веб сервис клиент сервер', 'Веб и фронтенд'],
    ['HTTP запрос форма авторизация cookie', 'Веб и фронтенд'],
    ['дизайн система компонентов фронтенд разработчик', 'Веб и фронтенд'],
    // Мобильная разработка
    ['Android приложение Kotlin Jetpack Compose', 'Мобильная разработка'],
    ['iOS Swift разработка мобильного приложения', 'Мобильная разработка'],
    ['Flutter кроссплатформенная мобильная разработка', 'Мобильная разработка'],
    ['React Native мобильное приложение JavaScript', 'Мобильная разработка'],
    ['Google Play App Store публикация приложения', 'Мобильная разработка'],
    ['мобильный интерфейс UX смартфон планшет', 'Мобильная разработка'],
    ['push уведомления мобильное SDK', 'Мобильная разработка'],
    ['Android Studio Xcode сборка APK IPA', 'Мобильная разработка'],
    ['Kotlin Multiplatform общая кодовая база', 'Мобильная разработка'],
    ['мобильная игра Unity разработка', 'Мобильная разработка'],
    ['обновление Android API разрешения', 'Мобильная разработка'],
    ['виджет мобильное приложение iPhone', 'Мобильная разработка'],
    // DevOps и инструменты
    ['Docker контейнер Kubernetes кластер деплой', 'DevOps и инструменты'],
    ['CI CD пайплайн GitHub Actions автоматизация', 'DevOps и инструменты'],
    ['Linux сервер администрирование облако инфраструктура', 'DevOps и инструменты'],
    ['DevOps мониторинг логирование Prometheus', 'DevOps и инструменты'],
    ['Git версия контроль репозиторий merge', 'DevOps и инструменты'],
    ['AWS облачный сервис деплой масштабирование', 'DevOps и инструменты'],
    ['Terraform инфраструктура как код', 'DevOps и инструменты'],
    ['тестирование QA автотесты покрытие', 'DevOps и инструменты'],
    ['безопасность уязвимость CVE патч обновление', 'DevOps и инструменты'],
    ['релиз сборка версия пакет менеджер', 'DevOps и инструменты'],
    ['IDE редактор кода VS Code инструменты разработчика', 'DevOps и инструменты'],
    ['база данных SQL PostgreSQL миграция', 'DevOps и инструменты'],
    // Языки и код
    ['Python новая версия язык программирования', 'Языки и код'],
    ['Rust язык памяти безопасность компилятор', 'Языки и код'],
    ['Java обновление JDK виртуальная машина', 'Языки и код'],
    ['C++ стандарт компилятор производительность', 'Языки и код'],
    ['Go язык горутины concurrency', 'Языки и код'],
    ['TypeScript типы компилятор JavaScript', 'Языки и код'],
    ['PHP Laravel фреймворк бэкенд', 'Языки и код'],
    ['алгоритм структура данных код рефакторинг', 'Языки и код'],
    ['функциональное программирование паттерны архитектура', 'Языки и код'],
    ['компилятор интерпретатор синтаксис языка', 'Языки и код'],
    ['Kotlin Java JVM библиотека', 'Языки и код'],
    ['C# .NET платформа разработка', 'Языки и код'],
    // Индустрия
    ['IT компания рынок разработчиков зарплаты', 'Индустрия'],
    ['стартап инвестиции продукт запуск', 'Индустрия'],
    ['open source сообщество проект лицензия', 'Индустрия'],
    ['разработчики вакансии найм собеседование', 'Индустрия'],
    ['Big Tech компания Microsoft Google Apple', 'Индустрия'],
    ['программирование образование курсы обучение', 'Индустрия'],
    ['релиз продукта пользователи рост бизнеса', 'Индустрия'],
    ['конференция разработчиков доклад мероприятие', 'Индустрия'],
    ['технологический рынок тренды индустрия', 'Индустрия'],
    ['карьера программиста удаленная работа', 'Индустрия'],
    ['санкции регулирование IT отрасль', 'Индустрия'],
    ['приобретение компании сделка слияние IT', 'Индустрия'],
  ];
  return data.map(([text, label]) => ({ text, label }));
}

const nn = new TinyNN();
nn.train(trainingData(), 280, 0.09);
console.log('[svodka] NN trained. vocab=', nn.vocabSize);

// --- RSS parsing & data collection ---
function decodeEntities(str) {
  return (str || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
    .trim();
}
function stripTags(html) { return decodeEntities((html||'').replace(/<[^>]+>/g, ' ')).replace(/\s+/g,' ').trim(); }
function pick(tag, block) {
  const re = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i');
  const m = block.match(re);
  return m ? decodeEntities(m[1]) : '';
}
function pickLink(block) {
  const m = block.match(/<link[^>]*href="([^"]+)"[^>]*\/?\s*>/i);
  if (m) return decodeEntities(m[1]);
  const m2 = block.match(/<link[^>]*>([\s\S]*?)<\/link>/i);
  if (m2) return decodeEntities(m2[1]);
  return '';
}
function parseDate(s) {
  const t = Date.parse(s);
  return isNaN(t) ? Date.now() : t;
}

function parseFeed(xml, source) {
  const items = [];
  const itemRe = /<item[\s>]([\s\S]*?)<\/item>/gi;
  let m;
  while ((m = itemRe.exec(xml)) !== null) {
    const b = m[1];
    const title = stripTags(pick('title', b));
    const link = pickLink(b);
    const description = stripTags(pick('description', b));
    const pubDate = parseDate(pick('pubDate', b) || pick('dc:date', b));
    if (title && link) items.push({ title, link, description, pubDate, source: source.id, sourceName: source.name, sourceColor: source.color });
  }
  if (items.length === 0) {
    const entryRe = /<entry[\s>]([\s\S]*?)<\/entry>/gi;
    while ((m = entryRe.exec(xml)) !== null) {
      const b = m[1];
      const title = stripTags(pick('title', b));
      const link = pickLink(b);
      const description = stripTags(pick('summary', b) || pick('content', b));
      const pubDate = parseDate(pick('updated', b) || pick('published', b));
      if (title && link) items.push({ title, link, description, pubDate, source: source.id, sourceName: source.name, sourceColor: source.color });
    }
  }
  return items;
}

function hashId(str) {
  let h = 0; for (let i=0;i<str.length;i++) { h = ((h<<5)-h) + str.charCodeAt(i); h |= 0; }
  return 'n' + Math.abs(h).toString(36);
}

function summarize(text, maxSentences = 2) {
  const clean = stripTags(text).replace(/\s+/g,' ').trim();
  if (!clean) return '';
  const sentences = clean.split(/(?<=[.!?])\s+/).filter(s => s.length > 20);
  if (sentences.length <= maxSentences) return clean;
  const words = nn.tokenize(clean);
  const freq = {};
  for (const w of words) freq[w] = (freq[w] || 0) + 1;
  const maxF = Math.max(1, ...Object.values(freq));
  const scores = sentences.map((s, idx) => {
    const toks = nn.tokenize(s);
    let score = 0;
    for (const t of toks) score += (freq[t] || 0) / maxF;
    score = score / (Math.sqrt(toks.length) + 1);
    if (idx === 0) score *= 1.3;
    if (s.length < 40) score *= 0.7;
    return { s, score, idx };
  });
  scores.sort((a,b)=>b.score-a.score);
  const picked = scores.slice(0, maxSentences).sort((a,b)=>a.idx-b.idx).map(x=>x.s);
  return picked.join(' ');
}

const cacheByYear = new Map(); // year -> {ts, items, stats}
const CACHE_TTL = 5 * 60 * 1000;

async function fetchSource(source) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const res = await fetch(source.url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'SvodkaNewsBot/1.0 (+https://localhost)', 'Accept': 'application/rss+xml, application/xml, text/xml, */*' }
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const xml = await res.text();
    const items = parseFeed(xml, source);
    return { ok: true, items, source: source.id };
  } catch (e) {
    return { ok: false, items: [], source: source.id, error: e.message };
  } finally {
    clearTimeout(timer);
  }
}

async function collectNews(year, force = false) {
  const y = parseInt(year, 10) || new Date().getFullYear();
  const now = Date.now();
  const cached = cacheByYear.get(y);
  if (!force && cached && cached.items.length > 0 && (now - cached.ts) < CACHE_TTL) {
    return { ...cached, year: y };
  }
  const sources = buildSources(y);
  const results = await Promise.allSettled(sources.map(s => fetchSource(s)));
  let all = [];
  const stats = { total: 0, bySource: {}, errors: [], year: y };
  for (const r of results) {
    const val = r.status === 'fulfilled' ? r.value : { ok:false, items:[], source:'?', error:'rejected' };
    stats.bySource[val.source] = { ok: val.ok, count: val.items.length, error: val.error || null };
    if (!val.ok) stats.errors.push({ source: val.source, error: val.error });
    all = all.concat(val.items);
  }
  // filter by selected year
  all = all.filter(it => {
    const d = new Date(it.pubDate);
    return d.getFullYear() === y;
  });
  // dedupe
  const seen = new Set();
  all = all.filter(it => {
    const key = (it.link || it.title).toLowerCase().trim();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  // classify + summarize
  all = all.map(it => {
    const text = `${it.title}. ${it.description || ''}`;
    const pred = nn.predict(text);
    const summary = summarize(it.description || it.title, 2);
    return {
      id: hashId(it.link || it.title),
      title: it.title,
      link: it.link,
      description: (it.description || '').slice(0, 600),
      summary,
      pubDate: it.pubDate,
      source: it.source,
      sourceName: it.sourceName,
      sourceColor: it.sourceColor,
      category: pred.category,
      confidence: pred.confidence,
      scores: pred.scores,
    };
  });
  all.sort((a,b) => b.pubDate - a.pubDate);
  stats.total = all.length;
  stats.fetchedAt = now;
  const payload = { ts: now, items: all, stats, year: y };
  cacheByYear.set(y, payload);
  return payload;
}

function json(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function serveStatic(req, res) {
  let urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
  if (urlPath === '/') urlPath = '/index.html';
  const safe = path.normalize(urlPath).replace(/^(\.\.[/\\])+/, '');
  const filePath = path.join(ROOT, safe);
  if (!filePath.startsWith(ROOT)) { res.writeHead(403); res.end('Forbidden'); return; }
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404, {'Content-Type':'text/plain; charset=utf-8'}); res.end('Not found'); return; }
    const ext = path.extname(filePath).toLowerCase();
    const types = {
      '.html':'text/html; charset=utf-8', '.js':'application/javascript; charset=utf-8',
      '.css':'text/css; charset=utf-8', '.json':'application/json; charset=utf-8',
      '.svg':'image/svg+xml', '.png':'image/png', '.webmanifest':'application/manifest+json'
    };
    res.writeHead(200, { 'Content-Type': types[ext] || 'application/octet-stream', 'Access-Control-Allow-Origin': '*' });
    res.end(data);
  });
}

function createServer() {
  return http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://127.0.0.1:${PORT}`);
  try {
    if (req.method === 'GET' && u.pathname === '/api/news') {
      const force = u.searchParams.get('refresh') === '1';
      const year = parseInt(u.searchParams.get('year'), 10) || new Date().getFullYear();
      const data = await collectNews(year, force);
      const sources = buildSources(year);
      return json(res, 200, { ok: true, ...data, sources: sources.map(s=>({id:s.id,name:s.name,color:s.color})) });
    }
    if (req.method === 'GET' && u.pathname === '/api/meta') {
      const currentYear = new Date().getFullYear();
      const years = [];
      for (let y = currentYear; y >= 2020; y--) years.push(y);
      return json(res, 200, { ok: true, years, categories: CATEGORIES, defaultYear: currentYear, topic: 'Программирование' });
    }
    if (req.method === 'POST' && u.pathname === '/api/analyze') {
      let body = '';
      req.on('data', c => { body += c; if (body.length > 200000) req.destroy(); });
      req.on('end', () => {
        try {
          const { text } = JSON.parse(body || '{}');
          if (!text) return json(res, 400, { ok:false, error:'text required' });
          const pred = nn.predict(text);
          const summary = summarize(text, 2);
          return json(res, 200, { ok:true, prediction: pred, summary });
        } catch (e) { return json(res, 400, { ok:false, error:'bad json' }); }
      });
      return;
    }
    if (req.method === 'GET' && u.pathname === '/api/health') {
      return json(res, 200, { ok:true, name:'Сводка', version:'2.0.0', topic:'Программирование', nn:{ vocab: nn.vocabSize, categories: CATEGORIES, trained: nn.trained } });
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Allow-Origin':'*', 'Access-Control-Allow-Methods':'GET,POST,OPTIONS', 'Access-Control-Allow-Headers':'Content-Type' });
      return res.end();
    }
    return serveStatic(req, res);
  } catch (e) {
    console.error(e);
    return json(res, 500, { ok:false, error: e.message });
  }
});
}

function start(port = PORT, { warmup = true } = {}) {
  const server = createServer();
  server.listen(port, '127.0.0.1', () => {
    const actualPort = server.address().port;
    console.log(`[svodka] Сервер запущен: http://127.0.0.1:${actualPort}`);
    if (!warmup) return;
    const y = new Date().getFullYear();
    collectNews(y).then(d => console.log(`[svodka] Загружено новостей (${y}): ${d.items.length}`)).catch(e=>console.error('[svodka] warmup error', e.message));
  });
  return server;
}

if (require.main === module) {
  start();
}

module.exports = {
  PORT,
  ROOT,
  CATEGORIES,
  buildSources,
  TinyNN,
  trainingData,
  nn,
  decodeEntities,
  stripTags,
  pick,
  pickLink,
  parseDate,
  parseFeed,
  hashId,
  summarize,
  collectNews,
  createServer,
  start,
};
