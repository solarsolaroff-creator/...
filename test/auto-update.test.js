'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ENGINE = path.join(__dirname, '..', 'scripts', 'auto-update.mjs');

function sh(cmd, args, cwd, { env = {}, allowFail = false } = {}) {
  const res = spawnSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: 30000,
  });
  if (!allowFail && (res.error || res.status !== 0)) {
    throw new Error(`${cmd} ${args.join(' ')} failed: ${res.error ? res.error.message : `${res.stdout}\n${res.stderr}`}`);
  }
  return res;
}

function git(cwd, ...args) {
  return sh('git', args, cwd).stdout.trim();
}

function gitAllowFail(cwd, ...args) {
  return sh('git', args, cwd, { allowFail: true });
}

function writeConfig(repo, overrides = {}) {
  const config = {
    targetBranch: 'auto-updates',
    remote: 'origin',
    protectedBranches: ['main', 'master'],
    pollIntervalSec: 5,
    scheduleHours: 0,
    cooldownMinutes: 15,
    testCommand: 'node -e "process.exit(0)"',
    testTimeoutSec: 30,
    agentCommand: 'true',
    agentTimeoutSec: 30,
    issueOnFailure: false,
    maxDeletedFiles: 5,
    maxDeletionRatio: 0.25,
    maxChangedFiles: 500,
    stateDir: '.auto-update',
    triggerFile: '.auto-update/trigger',
    logFile: '.auto-update/logs/auto-update.log',
    botName: 'Test AutoUpdate',
    botEmail: 'autoupdate@example.com',
    ...overrides,
  };
  fs.writeFileSync(path.join(repo, '.auto-update.json'), `${JSON.stringify(config, null, 2)}\n`);
}

function createFixture(t, overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'svodka-auto-update-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const repo = path.join(dir, 'repo');
  const remote = path.join(dir, 'remote.git');
  fs.mkdirSync(repo);
  git(dir, 'init', '--bare', remote);
  // В proot link2symlink локальный receive-pack не может записать loose-объекты;
  // alternates позволяют тестовому bare-remote видеть объекты основного repo.
  fs.mkdirSync(path.join(remote, 'objects', 'info'), { recursive: true });
  fs.writeFileSync(path.join(remote, 'objects', 'info', 'alternates'), `${path.join(repo, '.git', 'objects')}\n`);
  git(repo, 'init', '-b', 'auto-updates');
  git(repo, 'config', 'user.name', 'Test User');
  git(repo, 'config', 'user.email', 'test@example.com');

  fs.writeFileSync(path.join(repo, '.gitignore'), '.auto-update/\n');
  writeConfig(repo, overrides);
  fs.writeFileSync(path.join(repo, 'README.md'), '# Test repo\n\nОписание.\n');
  fs.writeFileSync(path.join(repo, 'index.html'), '<h1>Test</h1>\n');
  fs.writeFileSync(path.join(repo, 'sw.js'), "const CACHE = 'svodka-dev-v7';\n");
  fs.writeFileSync(path.join(repo, 'conflict.txt'), 'base\n');
  for (let i = 1; i <= 8; i++) fs.writeFileSync(path.join(repo, `file${i}.txt`), `file ${i}\n`);

  git(repo, 'add', '-A');
  git(repo, 'commit', '-m', 'initial');
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', '-u', 'origin', 'auto-updates');

  return { dir, repo, remote, initialSha: git(repo, 'rev-parse', 'HEAD') };
}

function remoteSha(repo, remote, branch = 'auto-updates') {
  const res = gitAllowFail(repo, 'ls-remote', '--heads', remote, `refs/heads/${branch}`);
  const line = (res.stdout || '').split('\n').find((l) => l.trim());
  return line ? line.split(/\s+/)[0] : null;
}

function runEngine(repo, args = [], env = {}) {
  return spawnSync(process.execPath, [ENGINE, 'once', '--repo', repo, ...args], {
    cwd: repo,
    encoding: 'utf8',
    timeout: 45000,
    env: { ...process.env, ...env },
  });
}

function logText(repo) {
  return fs.readFileSync(path.join(repo, '.auto-update/logs/auto-update.log'), 'utf8');
}

test('автообновление: успешный запуск по триггеру коммитит и пушит только в auto-updates', (t) => {
  const fx = createFixture(t);
  const res = runEngine(fx.repo, ['--trigger', 'добавить запись в журнал']);
  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);

  const newSha = remoteSha(fx.repo, fx.remote);
  assert.ok(newSha);
  assert.notEqual(newSha, fx.initialSha);

  git(fx.repo, 'fetch', 'origin', 'auto-updates');
  const subject = git(fx.repo, 'log', '-1', '--pretty=%s', 'FETCH_HEAD');
  assert.match(subject, /^chore\(auto-update\):/);
  const files = git(fx.repo, 'show', '--name-only', '--pretty=format:', 'FETCH_HEAD').split('\n').filter(Boolean);
  assert.ok(files.includes('CHANGELOG.md'));
  assert.ok(files.includes('README.md'));
  assert.match(git(fx.repo, 'show', 'FETCH_HEAD:CHANGELOG.md'), /добавить запись в журнал/);
  assert.match(git(fx.repo, 'show', 'FETCH_HEAD:README.md'), /## Автообновление/);

  // Никаких main/master в remote.
  assert.equal(remoteSha(fx.repo, fx.remote, 'main'), null);
  assert.equal(remoteSha(fx.repo, fx.remote, 'master'), null);

  // Локальная целевая ветка чистая и синхронизирована fast-forward после успешного push.
  assert.equal(git(fx.repo, 'status', '--porcelain'), '');
  assert.equal(git(fx.repo, 'rev-parse', 'HEAD'), newSha);
  assert.match(fs.readFileSync(path.join(fx.repo, 'CHANGELOG.md'), 'utf8'), /добавить запись в журнал/);
  assert.match(logText(fx.repo), /SUCCESS/);
  assert.match(logText(fx.repo), /fast-forward/);
});

test('автообновление: входящие изменения remote обновляют код и кэш Service Worker', (t) => {
  const fx = createFixture(t);
  assert.equal(runEngine(fx.repo, ['--trigger', 'инициализация']).status, 0);

  // Имитируем входящий коммит в целевую ветку (объекты лежат в основном repo).
  git(fx.repo, 'fetch', 'origin', 'auto-updates');
  git(fx.repo, 'checkout', '-b', 'incoming-update', 'origin/auto-updates');
  git(fx.repo, 'config', 'user.name', 'Other Dev');
  git(fx.repo, 'config', 'user.email', 'dev@example.com');
  fs.writeFileSync(path.join(fx.repo, 'index.html'), '<h1>Updated UI</h1>\n');
  git(fx.repo, 'add', 'index.html');
  git(fx.repo, 'commit', '-m', 'feat: обновлён интерфейс');
  git(fx.repo, 'push', 'origin', 'HEAD:refs/heads/auto-updates');
  const incomingSha = git(fx.repo, 'rev-parse', 'HEAD');

  const res = runEngine(fx.repo);
  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
  const afterSha = remoteSha(fx.repo, fx.remote);
  assert.notEqual(afterSha, incomingSha);

  git(fx.repo, 'fetch', 'origin', 'auto-updates');
  assert.match(git(fx.repo, 'show', 'FETCH_HEAD:sw.js'), /svodka-dev-v8/);
  const subject = git(fx.repo, 'log', '-1', '--pretty=%s', 'FETCH_HEAD');
  assert.match(subject, /входящие изменения/i);
  const changelog = git(fx.repo, 'show', 'FETCH_HEAD:CHANGELOG.md');
  assert.match(changelog, /feat: обновлён интерфейс/);
});

test('автообновление: падение тестов откатывает изменения и не пушит', (t) => {
  const fx = createFixture(t, { testCommand: 'node -e "process.exit(1)"' });
  const res = runEngine(fx.repo, ['--trigger', 'сломанный запуск']);
  assert.notEqual(res.status, 0);

  assert.equal(remoteSha(fx.repo, fx.remote), fx.initialSha);
  assert.equal(git(fx.repo, 'status', '--porcelain'), '');
  const log = logText(fx.repo);
  assert.match(log, /FAIL/);
  assert.match(log, /Проверки не прошли/);
  assert.match(log, /rollback/);
  assert.match(log, /push не выполнялся/);

  // Временных worktree не осталось.
  const worktrees = git(fx.repo, 'worktree', 'list', '--porcelain');
  assert.equal((worktrees.match(/^worktree /gm) || []).length, 1);
});

test('автообновление: секреты из сливаемой ветки блокируются без утечки в лог', (t) => {
  const fx = createFixture(t);
  const fakeToken = `ghp_${'A'.repeat(30)}`;

  git(fx.repo, 'checkout', '-b', 'feature-secret');
  fs.writeFileSync(path.join(fx.repo, '.env'), `GITHUB_TOKEN=${fakeToken}\n`);
  git(fx.repo, 'add', '.env');
  git(fx.repo, 'commit', '-m', 'add secret');
  git(fx.repo, 'push', 'origin', 'feature-secret');
  const featureSha = git(fx.repo, 'rev-parse', 'HEAD');

  const res = runEngine(fx.repo, ['--merge', 'origin/feature-secret', '--trigger', 'слияние с секретом']);
  assert.notEqual(res.status, 0);
  assert.equal(remoteSha(fx.repo, fx.remote), fx.initialSha);
  assert.notEqual(remoteSha(fx.repo, fx.remote), featureSha);

  const log = logText(fx.repo);
  assert.match(log, /секрет/i);
  assert.match(log, /\.env/);
  assert.ok(!log.includes(fakeToken), 'секрет не должен попадать в лог');
  assert.ok(!res.stdout.includes(fakeToken) && !res.stderr.includes(fakeToken), 'секрет не должен попадать в вывод');
});

test('автообновление: массовое удаление файлов блокируется', (t) => {
  const fx = createFixture(t);

  git(fx.repo, 'checkout', '-b', 'feature-wipe');
  const files = [];
  for (let i = 1; i <= 8; i++) files.push(`file${i}.txt`);
  git(fx.repo, 'rm', ...files);
  git(fx.repo, 'commit', '-m', 'wipe files');
  git(fx.repo, 'push', 'origin', 'feature-wipe');

  const res = runEngine(fx.repo, ['--merge', 'origin/feature-wipe', '--trigger', 'массовое удаление']);
  assert.notEqual(res.status, 0);
  assert.equal(remoteSha(fx.repo, fx.remote), fx.initialSha);
  const log = logText(fx.repo);
  assert.match(log, /массовое удаление/i);
  assert.match(log, /rollback/);
});

test('автообновление: конфликт слияния откатывается и не пушит', (t) => {
  const fx = createFixture(t);

  // Ветка с изменением conflict.txt.
  git(fx.repo, 'checkout', '-b', 'feature/conflict');
  fs.writeFileSync(path.join(fx.repo, 'conflict.txt'), 'feature change\n');
  git(fx.repo, 'add', 'conflict.txt');
  git(fx.repo, 'commit', '-m', 'feature conflict change');
  git(fx.repo, 'push', 'origin', 'feature/conflict');

  // Целевая ветка меняет тот же файл и уходит вперёд.
  git(fx.repo, 'checkout', 'auto-updates');
  fs.writeFileSync(path.join(fx.repo, 'conflict.txt'), 'target change\n');
  git(fx.repo, 'add', 'conflict.txt');
  git(fx.repo, 'commit', '-m', 'target conflict change');
  git(fx.repo, 'push', 'origin', 'auto-updates');
  const targetSha = git(fx.repo, 'rev-parse', 'HEAD');

  const res = runEngine(fx.repo, ['--merge', 'origin/feature/conflict', '--trigger', 'проверка конфликта']);
  assert.notEqual(res.status, 0);
  assert.equal(remoteSha(fx.repo, fx.remote), targetSha);

  const log = logText(fx.repo);
  assert.match(log, /Конфликт слияния/i);
  assert.match(log, /rollback/);
  assert.equal(git(fx.repo, 'status', '--porcelain'), '');
  const worktrees = git(fx.repo, 'worktree', 'list', '--porcelain');
  assert.equal((worktrees.match(/^worktree /gm) || []).length, 1);
});

test('автообновление: прямой push в main/master запрещён', (t) => {
  const fx = createFixture(t);
  const res = runEngine(fx.repo, ['--trigger', 'попытка в main'], { AUTO_UPDATE_TARGET: 'main' });
  assert.notEqual(res.status, 0);
  assert.equal(remoteSha(fx.repo, fx.remote, 'main'), null);
  assert.equal(remoteSha(fx.repo, fx.remote), fx.initialSha);
  const log = logText(fx.repo);
  assert.match(log, /Запрещён push в защищённую ветку/i);
});
