'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  CATEGORIES,
  buildSources,
  TinyNN,
  trainingData,
  parseFeed,
  parseDate,
  decodeEntities,
  summarize,
  start,
} = require('../server.js');

test('parseFeed reads RSS items and decodes entities', () => {
  const source = { id: 'test', name: 'Test', color: '#fff' };
  const xml = `<?xml version="1.0"?>
    <rss><channel>
      <item>
        <title>Новая &amp; быстрая версия</title>
        <link>https://example.com/news/1</link>
        <description><![CDATA[<p>Текст новости про JavaScript.</p>]]></description>
        <pubDate>Wed, 17 Dec 2026 10:00:00 GMT</pubDate>
      </item>
      <item>
        <title>Второй материал</title>
        <link href="https://example.com/news/2" />
        <description>Описание</description>
        <pubDate>Thu, 18 Dec 2026 10:00:00 GMT</pubDate>
      </item>
    </channel></rss>`;

  const items = parseFeed(xml, source);
  assert.equal(items.length, 2);
  assert.equal(items[0].title, 'Новая & быстрая версия');
  assert.equal(items[0].link, 'https://example.com/news/1');
  assert.equal(items[0].description, 'Текст новости про JavaScript.');
  assert.equal(items[0].source, 'test');
  assert.equal(items[1].link, 'https://example.com/news/2');
});

test('parseFeed supports Atom entries', () => {
  const source = { id: 'atom', name: 'Atom', color: '#000' };
  const xml = `<feed>
    <entry>
      <title>Atom новость</title>
      <link rel="alternate" href="https://example.com/atom/1" />
      <summary>Краткое описание</summary>
      <updated>2026-12-17T12:00:00Z</updated>
    </entry>
  </feed>`;

  const items = parseFeed(xml, source);
  assert.equal(items.length, 1);
  assert.equal(items[0].title, 'Atom новость');
  assert.equal(items[0].pubDate, Date.parse('2026-12-17T12:00:00Z'));
});

test('decodeEntities, parseDate and summarize behave predictably', () => {
  assert.equal(decodeEntities('&lt;tag&gt; &amp; &#39;text&#39;'), "<tag> & 'text'");
  const fallback = Date.now();
  assert.ok(Math.abs(parseDate('not-a-date') - fallback) < 1000);

  const text = 'Первое предложение про разработку и код. Второе предложение тоже важное и длинное. Третье предложение добавляет контекст.';
  const summary = summarize(text, 2);
  assert.ok(summary.length > 0);
  assert.ok(summary.length <= text.length);
  assert.ok(summary.split(/(?<=[.!?])\s+/).length <= 2);
});

test('TinyNN trains and classifies into known categories', () => {
  const nn = new TinyNN();
  assert.equal(nn.trained, false);
  assert.equal(nn.predict('любой текст').category, 'Индустрия');

  nn.train(trainingData(), 120, 0.09);
  assert.equal(nn.trained, true);
  assert.ok(nn.vocabSize > 50);

  const prediction = nn.predict('React TypeScript фронтенд браузер веб разработка');
  assert.ok(CATEGORIES.includes(prediction.category));
  assert.ok(prediction.confidence >= 0 && prediction.confidence <= 1);
  assert.equal(Object.keys(prediction.scores).length, CATEGORIES.length);
});

test('buildSources returns RSS sources for the requested year', () => {
  const sources = buildSources(2026);
  assert.ok(sources.length >= 3);
  for (const source of sources) {
    assert.ok(source.id);
    assert.ok(source.name);
    assert.match(source.url, /^https:\/\//);
  }
  assert.ok(sources[0].url.includes('2026-01-01'));
});

test('static files are present and local', () => {
  const root = path.join(__dirname, '..');
  for (const file of ['index.html', 'styles.css', 'app.js', 'liquidGL.js', 'sw.js', 'manifest.webmanifest']) {
    assert.ok(fs.existsSync(path.join(root, file)), `${file} should exist`);
  }
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  assert.match(html, /<script src="(?:\.\/|\/)?liquidGL\.js"><\/script>/, 'liquidGL should be loaded locally');
  assert.ok(!/https?:\/\/(cdn|unpkg|cdnjs|fonts\.googleapis)/i.test(html), 'UI should not use CDN assets');
});

test('HTTP API serves health, meta, analyze and static UI without network access', async () => {
  const server = start(0, { warmup: false });
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const health = await fetch(`${base}/api/health`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.name, 'Сводка');
    assert.equal(health.nn.trained, true);
    assert.deepEqual(health.nn.categories, CATEGORIES);

    const meta = await fetch(`${base}/api/meta`).then((r) => r.json());
    assert.equal(meta.ok, true);
    assert.ok(meta.years.includes(meta.defaultYear));
    assert.deepEqual(meta.categories, CATEGORIES);

    const analyze = await fetch(`${base}/api/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Новая версия Python и компилятора для языка программирования' }),
    }).then((r) => r.json());
    assert.equal(analyze.ok, true);
    assert.ok(CATEGORIES.includes(analyze.prediction.category));
    assert.ok(typeof analyze.summary === 'string');

    const home = await fetch(`${base}/`);
    assert.equal(home.status, 200);
    assert.match(await home.text(), /Сводка/);

    const js = await fetch(`${base}/app.js`);
    assert.equal(js.status, 200);
    assert.match(js.headers.get('content-type'), /javascript/);

    const missing = await fetch(`${base}/not-found.txt`);
    assert.equal(missing.status, 404);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
