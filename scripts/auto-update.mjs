#!/usr/bin/env node
/**
 * Фоновый автообновлятор репозитория «Сводка».
 *
 * Режимы:
 *   node scripts/auto-update.mjs once [--trigger "текст"] [--merge origin/branch]
 *   node scripts/auto-update.mjs watch
 *   node scripts/auto-update.mjs status
 *
 * Безопасность:
 *   - работа только в изолированном git worktree, основной каталог не меняется;
 *   - push только в незащищённую целевую ветку (main/master запрещены);
 *   - секреты (.env, ключи, токены) и массовые удаления блокируются до коммита;
 *   - при падении тестов/конфликте слияния worktree удаляется, push не выполняется,
 *     отчёт пишется в .auto-update/logs/auto-update.log (и при возможности в GitHub issue).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DEFAULT_CONFIG = {
  targetBranch: 'auto-updates',
  remote: 'origin',
  protectedBranches: ['main', 'master'],
  pollIntervalSec: 60,
  scheduleHours: 168,
  cooldownMinutes: 15,
  testCommand: 'npm test',
  testTimeoutSec: 180,
  agentCommand: '',
  agentTimeoutSec: 600,
  issueOnFailure: true,
  maxDeletedFiles: 5,
  maxDeletionRatio: 0.25,
  maxChangedFiles: 500,
  maxSecretScanBytes: 2 * 1024 * 1024,
  stateDir: '.auto-update',
  triggerFile: '.auto-update/trigger',
  logFile: '.auto-update/logs/auto-update.log',
  botName: 'Svodka AutoUpdate',
  botEmail: 'svodka-autoupdate@users.noreply.github.com',
  swCacheFile: 'sw.js',
  changelogFile: 'CHANGELOG.md',
  readmeFile: 'README.md',
};

const SECRET_PATH_ALLOW = new Set(['.env.example', '.env.sample', '.env.template', '.env.dist']);

const SECRET_CONTENT_PATTERNS = [
  ['private-key', /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/],
  ['github-token', /\bgh[pousr]_[A-Za-z0-9_]{20,}/],
  ['github-fine-grained-token', /\bgithub_pat_[A-Za-z0-9_]{20,}/],
  ['openai-style-key', /\bsk-[A-Za-z0-9_-]{20,}/],
  ['aws-access-key', /\bAKIA[0-9A-Z]{16}\b/],
  ['slack-token', /\bxox[baprs]-[A-Za-z0-9-]{10,}/],
  ['google-api-key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['gitlab-token', /\bglpat-[A-Za-z0-9_-]{20,}/],
];

const REDACT_PATTERNS = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]'],
  [/\bgh[pousr]_[A-Za-z0-9_]{20,}/g, '[REDACTED_GITHUB_TOKEN]'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, '[REDACTED_GITHUB_TOKEN]'],
  [/\bsk-[A-Za-z0-9_-]{20,}/g, '[REDACTED_API_KEY]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED_AWS_KEY]'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}/g, '[REDACTED_SLACK_TOKEN]'],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, '[REDACTED_GOOGLE_KEY]'],
  [/\bglpat-[A-Za-z0-9_-]{20,}/g, '[REDACTED_GITLAB_TOKEN]'],
];

class AutoUpdateError extends Error {
  constructor(message, { phase = 'unknown', details = '' } = {}) {
    super(message);
    this.name = 'AutoUpdateError';
    this.phase = phase;
    this.details = details;
  }
}

function redact(value) {
  let text = String(value ?? '');
  for (const [re, replacement] of REDACT_PATTERNS) text = text.replace(re, replacement);
  return text;
}

function truncate(text, max = 1500) {
  const s = String(text ?? '');
  if (s.length <= max) return s;
  return `${s.slice(0, max)}… [обрезано, всего ${s.length} симв.]`;
}

function tail(text, max = 1200) {
  const s = redact(text ?? '').trim();
  if (s.length <= max) return s;
  return `… ${s.slice(-max)}`;
}

function shortSha(sha) {
  return sha ? String(sha).slice(0, 8) : '—';
}

function sanitizeOneLine(text, max = 120) {
  return String(text ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function repoPath(repo, p) {
  return path.isAbsolute(p) ? p : path.join(repo, p);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseArgs(argv) {
  const args = [...argv];
  const command = args[0] && !args[0].startsWith('-') ? args.shift() : 'once';
  const opts = {
    command,
    repo: process.env.AUTO_UPDATE_REPO || null,
    trigger: null,
    merge: null,
    triggerFile: null,
    ci: false,
    noIssue: false,
    help: false,
  };
  while (args.length > 0) {
    const arg = args.shift();
    if (arg === '--repo') opts.repo = args.shift() || null;
    else if (arg === '--trigger') opts.trigger = args.shift() ?? '';
    else if (arg === '--merge') opts.merge = args.shift() ?? '';
    else if (arg === '--trigger-file') opts.triggerFile = args.shift() || null;
    else if (arg === '--ci') opts.ci = true;
    else if (arg === '--no-issue') opts.noIssue = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--once') opts.command = 'once';
    else if (arg === '--watch') opts.command = 'watch';
    else throw new Error(`Неизвестный аргумент: ${arg}`);
  }
  return opts;
}

function printHelp() {
  console.log(`Использование:
  node scripts/auto-update.mjs once [--trigger "текст"] [--merge origin/ветка] [--no-issue]
  node scripts/auto-update.mjs watch
  node scripts/auto-update.mjs status

Переменные окружения:
  AUTO_UPDATE_REPO      путь к git-репозиторию
  AUTO_UPDATE_AGENT_CMD команда AI-агента (по умолчанию opencode run, если найден)
  AUTO_UPDATE_TARGET    переопределить целевую ветку (main/master всё равно запрещены)
  AUTO_UPDATE_CREATE_ISSUE=0  не создавать issue при сбое`);
}

function findRepoRoot(cwd) {
  const res = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8' });
  if (res.status === 0 && res.stdout.trim()) return res.stdout.trim();
  return cwd;
}

function loadConfig(repo, opts = {}) {
  const config = { ...DEFAULT_CONFIG };
  const configPath = path.join(repo, '.auto-update.json');
  if (fs.existsSync(configPath)) {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch (e) {
      throw new AutoUpdateError(`Не удалось прочитать .auto-update.json: ${e.message}`, { phase: 'config' });
    }
    if (parsed && typeof parsed === 'object') Object.assign(config, parsed);
  }
  if (process.env.AUTO_UPDATE_AGENT_CMD !== undefined) config.agentCommand = process.env.AUTO_UPDATE_AGENT_CMD;
  if (process.env.AUTO_UPDATE_TARGET) config.targetBranch = process.env.AUTO_UPDATE_TARGET;
  if (process.env.AUTO_UPDATE_CREATE_ISSUE === '0' || opts.noIssue) config.issueOnFailure = false;
  return config;
}

function git(repo, args, { timeout = 120000, allowFail = false, env = {} } = {}) {
  const res = spawnSync('git', args, {
    cwd: repo,
    encoding: 'utf8',
    timeout,
    maxBuffer: 64 * 1024 * 1024,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      LC_ALL: 'C',
      LANG: 'C',
      ...env,
    },
  });
  const result = {
    ok: res.status === 0 && !res.error,
    status: res.status,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    error: res.error || null,
  };
  if (!result.ok && !allowFail) {
    const reason = result.error ? result.error.message : (result.stderr || result.stdout || `exit ${result.status}`).trim();
    throw new AutoUpdateError(`git ${args[0]} завершился с ошибкой: ${truncate(redact(reason), 500)}`, {
      phase: 'git',
      details: tail(result.stderr || result.stdout),
    });
  }
  return result;
}

function checkBranchAllowed(config) {
  const target = String(config.targetBranch || '').trim();
  if (!target) throw new AutoUpdateError('Не задана целевая ветка targetBranch', { phase: 'safety' });
  const lower = target.toLowerCase();
  const protectedSet = new Set(['main', 'master', ...(Array.isArray(config.protectedBranches) ? config.protectedBranches : [])]
    .map((b) => String(b).toLowerCase()));
  if (protectedSet.has(lower)) {
    throw new AutoUpdateError(`Запрещён push в защищённую ветку «${target}» (main/master и protectedBranches)`, { phase: 'safety' });
  }
  const check = spawnSync('git', ['check-ref-format', '--branch', target], { encoding: 'utf8' });
  if (check.status !== 0) {
    throw new AutoUpdateError(`Некорректное имя целевой ветки: ${target}`, { phase: 'safety' });
  }
  return target;
}

function acquireLock(stateDirAbs, repo) {
  fs.mkdirSync(stateDirAbs, { recursive: true });
  const lockPath = path.join(stateDirAbs, 'run.lock');
  const token = `${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token, startedAt: new Date().toISOString(), repo }));
      fs.closeSync(fd);
      return {
        path: lockPath,
        release() {
          try {
            const current = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
            if (current.token === token) fs.rmSync(lockPath, { force: true });
          } catch {
            // lock already removed
          }
        },
      };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let holderPid = null;
      try {
        holderPid = JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid;
      } catch {
        // stale/corrupt lock
      }
      if (holderPid && isProcessAlive(holderPid)) {
        throw new AutoUpdateError(`Автообновление уже выполняется (pid ${holderPid})`, { phase: 'lock' });
      }
      fs.rmSync(lockPath, { force: true });
    }
  }
  throw new AutoUpdateError('Не удалось захватить lock автообновления', { phase: 'lock' });
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function loadState(stateDirAbs) {
  const statePath = path.join(stateDirAbs, 'state.json');
  try {
    return JSON.parse(fs.readFileSync(statePath, 'utf8'));
  } catch {
    return {};
  }
}

function saveState(stateDirAbs, state) {
  fs.mkdirSync(stateDirAbs, { recursive: true });
  const statePath = path.join(stateDirAbs, 'state.json');
  const tmp = `${statePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
  fs.renameSync(tmp, statePath);
}

function appendReport(logFileAbs, report) {
  fs.mkdirSync(path.dirname(logFileAbs), { recursive: true });
  const lines = [
    `[${report.time}] RUN ${report.runId} | ${report.result} | branch=${report.target} | trigger=${redact(sanitizeOneLine(report.trigger, 160))}`,
    `  summary: ${redact(report.summary)}`,
  ];
  if (report.commit) lines.push(`  commit: ${report.commit}`);
  if (report.files && report.files.length > 0) {
    lines.push(`  files: ${report.files.map((f) => sanitizeOneLine(f, 120)).join(', ')}`);
  }
  for (const detail of report.details || []) {
    if (detail) lines.push(`  ${redact(detail)}`);
  }
  if (report.error) lines.push(`  error: ${redact(report.error)}`);
  fs.appendFileSync(logFileAbs, `${lines.join('\n')}\n\n`);
}

function remoteHead(repo, remote, branch) {
  const res = git(repo, ['ls-remote', '--heads', remote, `refs/heads/${branch}`], { timeout: 30000, allowFail: true });
  if (!res.ok) {
    const reason = res.error ? res.error.message : (res.stderr || res.stdout || 'network error');
    throw new AutoUpdateError(`Не удалось проверить ветку ${remote}/${branch}: ${truncate(redact(reason), 300)}`, { phase: 'fetch' });
  }
  const line = res.stdout.split('\n').find((l) => l.trim());
  if (!line) throw new AutoUpdateError(`Ветка ${remote}/${branch} не найдена на remote`, { phase: 'fetch' });
  const sha = line.split(/\s+/)[0];
  if (!/^[0-9a-f]{40}$/i.test(sha)) throw new AutoUpdateError('Remote вернул некорректный SHA', { phase: 'fetch' });
  return sha;
}

function fetchBranch(repo, remote, branch) {
  const res = git(repo, ['fetch', '--no-tags', remote, `refs/heads/${branch}`], { timeout: 120000, allowFail: true });
  if (!res.ok) {
    const reason = res.error ? res.error.message : (res.stderr || res.stdout || 'fetch failed');
    throw new AutoUpdateError(`Не удалось получить ${remote}/${branch}: ${truncate(redact(reason), 400)}`, {
      phase: 'fetch',
      details: tail(res.stderr || res.stdout),
    });
  }
  const sha = git(repo, ['rev-parse', 'FETCH_HEAD']).stdout.trim();
  if (!/^[0-9a-f]{40}$/i.test(sha)) throw new AutoUpdateError('Не удалось определить SHA после fetch', { phase: 'fetch' });
  return sha;
}

function readTriggerContent(fileAbs) {
  if (!fs.existsSync(fileAbs)) return null;
  const raw = fs.readFileSync(fileAbs, 'utf8').trim();
  if (!raw) return { trigger: 'ручной триггер (файл)', merge: null, fromFile: true };
  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        return {
          trigger: parsed.trigger != null ? String(parsed.trigger).slice(0, 2000) : 'ручной триггер (файл)',
          merge: parsed.merge ? String(parsed.merge) : null,
          fromFile: true,
        };
      }
    } catch {
      // обычный текст
    }
  }
  return { trigger: raw.slice(0, 2000), merge: null, fromFile: true };
}

function normalizeMergeRef(ref, remote) {
  if (!ref) return null;
  let branch = String(ref).trim().replace(/^refs\/heads\//, '');
  if (branch.startsWith(`${remote}/`)) branch = branch.slice(remote.length + 1);
  if (!branch) return null;
  const check = spawnSync('git', ['check-ref-format', '--branch', branch], { encoding: 'utf8' });
  if (check.status !== 0) throw new AutoUpdateError(`Некорректная ветка для слияния: ${ref}`, { phase: 'merge' });
  return branch;
}

function isSecretPath(filePath) {
  const normalized = filePath.replace(/\\/g, '/');
  const base = path.posix.basename(normalized).toLowerCase();
  if (SECRET_PATH_ALLOW.has(base)) return false;
  if (base === '.env' || base.startsWith('.env.')) return true;
  if (['.npmrc', '.netrc', '.git-credentials'].includes(base)) return true;
  if (/\.(pem|key|p12|pfx|jks|keystore|token)$/i.test(base)) return true;
  if (/^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/.test(base)) return true;
  if (/^(secrets?|credentials?)\.(json|ya?ml|toml|ini|txt)$/i.test(base)) return true;
  if (base.includes('service-account') && base.endsWith('.json')) return true;
  return false;
}

function scanTextForSecrets(text) {
  for (const [name, re] of SECRET_CONTENT_PATTERNS) {
    if (re.test(text)) return name;
  }
  return null;
}

function collectChanges(worktree, baseSha) {
  const result = {
    files: [],
    paths: [],
    deleted: [],
    totalBaseFiles: 0,
  };
  const tree = git(worktree, ['ls-tree', '-r', '--name-only', baseSha], { allowFail: true });
  if (tree.ok && tree.stdout.trim()) result.totalBaseFiles = tree.stdout.trim().split('\n').length;

  const diff = git(worktree, ['diff', '--name-status', '-M', baseSha, '--'], { allowFail: true });
  if (diff.ok) {
    for (const line of diff.stdout.split('\n')) {
      if (!line.trim()) continue;
      const parts = line.split('\t');
      const status = parts[0];
      if (status.startsWith('R') || status.startsWith('C')) {
        const oldPath = parts[1];
        const newPath = parts[2];
        result.files.push({ status: 'R', path: newPath, oldPath });
        result.paths.push(newPath);
      } else if (status.startsWith('D')) {
        const p = parts[1];
        result.deleted.push(p);
        result.files.push({ status: 'D', path: p });
        result.paths.push(p);
      } else {
        const p = parts[1];
        result.files.push({ status: status.charAt(0), path: p });
        result.paths.push(p);
      }
    }
  }
  const untracked = git(worktree, ['ls-files', '--others', '--exclude-standard'], { allowFail: true });
  if (untracked.ok) {
    for (const line of untracked.stdout.split('\n')) {
      const p = line.trim();
      if (!p) continue;
      result.files.push({ status: 'A', path: p });
      result.paths.push(p);
    }
  }
  result.paths = [...new Set(result.paths)];
  return result;
}

function enforceSafetyGuards(worktree, baseSha, config) {
  const changes = collectChanges(worktree, baseSha);

  if (changes.paths.length > config.maxChangedFiles) {
    throw new AutoUpdateError(`Слишком много изменённых файлов: ${changes.paths.length} > ${config.maxChangedFiles}`, {
      phase: 'safety',
    });
  }

  const secretPaths = changes.paths.filter(isSecretPath);
  if (secretPaths.length > 0) {
    throw new AutoUpdateError(`Обнаружены файлы с секретами: ${secretPaths.join(', ')}. Коммит и push остановлены.`, {
      phase: 'safety',
    });
  }

  const totalBase = Math.max(changes.totalBaseFiles, 1);
  const deletedCount = changes.deleted.length;
  const deletionRatio = deletedCount / totalBase;
  if (
    deletedCount > config.maxDeletedFiles ||
    (deletedCount >= 3 && deletionRatio > config.maxDeletionRatio)
  ) {
    throw new AutoUpdateError(
      `Заблокировано массовое удаление файлов: ${deletedCount} из ${totalBase} (${Math.round(deletionRatio * 100)}%). ` +
      `Лимит: ${config.maxDeletedFiles} файлов / ${Math.round(config.maxDeletionRatio * 100)}%.`,
      { phase: 'safety' },
    );
  }

  // Проверяем добавленные строки в отслеживаемых файлах.
  const diff = git(worktree, ['diff', '--unified=0', '--no-color', baseSha, '--'], { allowFail: true });
  if (diff.ok) {
    let currentFile = '?';
    let addedBuffer = [];
    const flush = () => {
      if (addedBuffer.length > 0) {
        const hit = scanTextForSecrets(addedBuffer.join('\n'));
        if (hit) throw new AutoUpdateError(`Похоже на секрет (${hit}) в изменённых строках файла ${currentFile}. Коммит и push остановлены.`, { phase: 'safety' });
        addedBuffer = [];
      }
    };
    for (const line of diff.stdout.split('\n')) {
      if (line.startsWith('+++ b/')) {
        flush();
        currentFile = line.slice(6);
      } else if (line.startsWith('+++')) {
        flush();
      } else if (line.startsWith('+') && !line.startsWith('+++')) {
        addedBuffer.push(line.slice(1));
      }
    }
    flush();
  }

  // Проверяем новые (untracked) файлы целиком.
  const untracked = git(worktree, ['ls-files', '--others', '--exclude-standard'], { allowFail: true });
  if (untracked.ok) {
    for (const rel of untracked.stdout.split('\n').map((s) => s.trim()).filter(Boolean)) {
      const abs = path.join(worktree, rel);
      let stat;
      try {
        stat = fs.lstatSync(abs);
      } catch {
        continue;
      }
      if (!stat.isFile() || stat.size > config.maxSecretScanBytes) continue;
      const buf = fs.readFileSync(abs);
      if (buf.includes(0)) continue;
      const hit = scanTextForSecrets(buf.toString('utf8'));
      if (hit) throw new AutoUpdateError(`Похоже на секрет (${hit}) в новом файле ${rel}. Коммит и push остановлены.`, { phase: 'safety' });
    }
  }

  return changes;
}

function hasOpencodeCli() {
  const res = spawnSync('sh', ['-c', 'command -v opencode'], { encoding: 'utf8' });
  return res.status === 0 && Boolean(res.stdout.trim());
}

function buildAgentPrompt({ repoName, config, reason, triggerText, incomingRange, mergeRef, baseSha, remoteSha, worktree }) {
  const commits = [];
  const statLines = [];
  let diffText = '';

  if (incomingRange && incomingRange.from && incomingRange.to) {
    const log = git(worktree, ['log', '--oneline', '-n', '15', `${incomingRange.from}..${incomingRange.to}`], { allowFail: true });
    if (log.ok) commits.push(...log.stdout.split('\n').filter(Boolean));
    const stat = git(worktree, ['diff', '--stat', `${incomingRange.from}..${incomingRange.to}`], { allowFail: true });
    if (stat.ok) statLines.push(stat.stdout.trim());
    const diff = git(worktree, ['diff', `${incomingRange.from}..${incomingRange.to}`], { allowFail: true });
    if (diff.ok) diffText = diff.stdout;
  }
  const mergeChanges = git(worktree, ['diff', '--stat', baseSha, '--'], { allowFail: true });
  if (mergeChanges.ok && mergeChanges.stdout.trim()) statLines.push(mergeChanges.stdout.trim());
  const mergeDiff = git(worktree, ['diff', baseSha, '--'], { allowFail: true });
  if (mergeDiff.ok && mergeDiff.stdout.trim()) diffText += `\n${mergeDiff.stdout}`;

  const changedFiles = git(worktree, ['diff', '--name-only', baseSha, '--'], { allowFail: true });
  return `Ты — автономный сопровождающий репозитория «${repoName}». Работай в текущем каталоге (изолированный git worktree).

ЗАДАЧА:
1. Проанализируй входящие изменения/триггер и внеси необходимые осмысленные правки в код и документацию.
2. Обнови CHANGELOG.md и README.md, если это нужно по смыслу изменений.
3. Не делай git commit, git push, git reset и не создавай ветки — коммит и push выполнит внешний скрипт.
4. Не трогай секреты: .env, ключи, токены, пароли, credentials.
5. Не удаляй файлы массово (лимит: ${config.maxDeletedFiles} файлов / ${Math.round(config.maxDeletionRatio * 100)}%).
6. Сохраняй существующий стиль кода и интерфейса. Не ломай тесты.
7. Проверки запустит внешний скрипт командой: ${config.testCommand}
8. Если изменений не требуется — ничего не меняй и коротко объясни это в ответе.

КОНТЕКСТ:
- Причина запуска: ${reason}
- Триггер: ${sanitizeOneLine(triggerText, 500)}
- Целевая ветка: ${config.targetBranch}
- Входящий диапазон: ${incomingRange && incomingRange.from ? `${shortSha(incomingRange.from)}..${shortSha(incomingRange.to)}` : 'нет'}
- Слияние ветки: ${mergeRef || 'нет'}
- Последние коммиты:
${commits.length ? commits.map((c) => `  ${c}`).join('\n') : '  (нет)'}
- Изменённые файлы (до твоих правок):
${changedFiles.ok && changedFiles.stdout.trim() ? changedFiles.stdout.trim().split('\n').map((f) => `  ${f}`).join('\n') : '  (нет)'}
- Статистика изменений:
${statLines.filter(Boolean).join('\n') || '  (нет)'}

КРАТКИЙ ДИФФ (может быть обрезан):
\`\`\`diff
${truncate(diffText, 30000)}
\`\`\`
`;
}

function runAgent(worktree, config, prompt) {
  let command = config.agentCommand || '';
  if (!command && hasOpencodeCli()) command = 'opencode run "$AUTO_UPDATE_PROMPT"';
  if (!command) return { ran: false };

  const res = spawnSync('sh', ['-c', command], {
    cwd: worktree,
    encoding: 'utf8',
    timeout: Math.max(10, Number(config.agentTimeoutSec) || 600) * 1000,
    maxBuffer: 32 * 1024 * 1024,
    env: {
      ...process.env,
      AUTO_UPDATE_PROMPT: prompt,
      AUTO_UPDATE_WORKTREE: worktree,
      AUTO_UPDATE_TRIGGER: sanitizeOneLine(prompt.split('Триггер:')[1] || '', 300),
    },
  });
  if (res.error || res.status !== 0) {
    const reason = res.error ? res.error.message : (res.stderr || res.stdout || `exit ${res.status}`);
    throw new AutoUpdateError(`AI-агент завершился с ошибкой: ${truncate(redact(reason), 400)}`, {
      phase: 'agent',
      details: tail(`${res.stdout || ''}\n${res.stderr || ''}`),
    });
  }
  return { ran: true, output: res.stdout || '' };
}

function bumpServiceWorkerCache(worktree, config) {
  const swAbs = path.join(worktree, config.swCacheFile);
  if (!fs.existsSync(swAbs)) return null;
  const original = fs.readFileSync(swAbs, 'utf8');
  const re = /(const\s+CACHE\s*=\s*['"]svodka-dev-v)(\d+)(['"]\s*;)/;
  const match = original.match(re);
  if (!match) return null;
  const nextVersion = Number(match[2]) + 1;
  const updated = original.replace(re, `$1${nextVersion}$3`);
  if (updated === original) return null;
  fs.writeFileSync(swAbs, updated);
  return `sw.js: кэш svodka-dev-v${match[2]} → svodka-dev-v${nextVersion}`;
}

function applyMaintenance(worktree, config, context) {
  const { baseSha, reason, triggerText, incomingRange, mergeRef } = context;
  const notes = [];
  const changesBefore = collectChanges(worktree, baseSha);
  const pathSet = new Set(changesBefore.paths);

  // Входящие коммиты уже лежат в baseSha (remote), поэтому их файлы добавляем отдельно.
  if (incomingRange && incomingRange.from && incomingRange.to) {
    const incomingFiles = git(worktree, ['diff', '--name-only', `${incomingRange.from}..${incomingRange.to}`, '--'], { allowFail: true });
    if (incomingFiles.ok) {
      for (const p of incomingFiles.stdout.split('\n').map((s) => s.trim()).filter(Boolean)) pathSet.add(p);
    }
  }
  const pathsBefore = [...pathSet];
  const frontendAssets = new Set(['index.html', 'styles.css', 'app.js', 'icon.svg', 'manifest.webmanifest']);
  const touchedFrontend = pathsBefore.some((p) => frontendAssets.has(path.posix.basename(p)));

  if (touchedFrontend) {
    const bumpNote = bumpServiceWorkerCache(worktree, config);
    if (bumpNote) notes.push(bumpNote);
  }

  // README: добавляем раздел об автообновлении, если его ещё нет.
  const readmeAbs = path.join(worktree, config.readmeFile);
  if (fs.existsSync(readmeAbs)) {
    const readme = fs.readFileSync(readmeAbs, 'utf8');
    if (!/##\s+Автообновление/i.test(readme)) {
      const section = `\n## Автообновление\n\n- Целевая ветка: \`${config.targetBranch}\` (push в \`main\`/\`master\` запрещён).\n- Фоновый запуск: \`node scripts/auto-update.mjs watch\` или \`scripts/auto-update-daemon.sh start\`.\n- Ручной запуск: \`node scripts/auto-update.mjs once --trigger "причина"\`.\n- Триггер-файл: \`${config.triggerFile}\`.\n- Отчёт о сбоях: \`${config.logFile}\` (и GitHub issue, если доступен \`gh\`).\n`;
      fs.writeFileSync(readmeAbs, `${readme.replace(/\s*$/, '')}\n${section}`);
      notes.push('README.md: добавлен раздел «Автообновление»');
    }
  }

  // CHANGELOG: всегда фиксируем осмысленную запись о запуске.
  const now = new Date();
  const stamp = `${now.toISOString().slice(0, 10)} ${now.toISOString().slice(11, 16)} UTC`;
  const triggerClean = sanitizeOneLine(triggerText, 300) || reason;
  const entryLines = [
    `## ${stamp} — Автообновление`,
    '',
    `- Триггер: ${triggerClean}`,
  ];
  if (mergeRef) entryLines.push(`- Слиять ветка: \`${mergeRef}\``);
  if (incomingRange && incomingRange.from && incomingRange.to) {
    const commits = git(worktree, ['log', '--pretty=format:%h %s', '-n', '8', `${incomingRange.from}..${incomingRange.to}`], { allowFail: true });
    const commitLines = commits.ok ? commits.stdout.split('\n').filter(Boolean) : [];
    if (commitLines.length > 0) {
      entryLines.push('- Входящие коммиты:');
      for (const c of commitLines) entryLines.push(`  - ${sanitizeOneLine(c, 160)}`);
    }
  }
  const changedList = pathsBefore.filter((p) => p !== config.changelogFile).slice(0, 12);
  if (changedList.length > 0) {
    entryLines.push(`- Входящие изменения (${pathsBefore.length}): ${changedList.map((p) => `\`${p}\``).join(', ')}${pathsBefore.length > changedList.length ? ' и др.' : ''}`);
  } else {
    entryLines.push('- Входящих изменений не было: плановое обслуживание и проверка репозитория.');
  }
  for (const note of notes) entryLines.push(`- ${note}`);
  entryLines.push(`- Проверки: \`${config.testCommand}\` (выполняются перед коммитом).`);
  const entry = `${entryLines.join('\n')}\n`;

  const changelogAbs = path.join(worktree, config.changelogFile);
  if (fs.existsSync(changelogAbs)) {
    const existing = fs.readFileSync(changelogAbs, 'utf8');
    if (existing.includes(entryLines[0])) {
      // Та же минута — не дублируем заголовок, добавляем отдельную секцию с секундами.
      entryLines[0] = entryLines[0].replace(' UTC', `:${String(now.getUTCSeconds()).padStart(2, '0')} UTC`);
    }
    const content = `${entryLines.join('\n')}\n`;
    if (/^#\s+/.test(existing)) {
      const nl = existing.indexOf('\n');
      const head = existing.slice(0, nl + 1);
      const rest = existing.slice(nl + 1).replace(/^\s+/, '');
      fs.writeFileSync(changelogAbs, `${head}\n${content}\n${rest}`);
    } else {
      fs.writeFileSync(changelogAbs, `${content}\n${existing}`);
    }
  } else {
    fs.writeFileSync(changelogAbs, `# Changelog\n\n${entry}`);
  }
}

function runTests(worktree, config) {
  const command = String(config.testCommand || '').trim();
  if (!command) throw new AutoUpdateError('Не задана команда проверок testCommand', { phase: 'tests' });
  const res = spawnSync('sh', ['-c', command], {
    cwd: worktree,
    encoding: 'utf8',
    timeout: Math.max(10, Number(config.testTimeoutSec) || 180) * 1000,
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, CI: process.env.CI || '1', AUTO_UPDATE_TEST: '1' },
  });
  if (res.error || res.status !== 0) {
    const output = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
    const reason = res.error ? res.error.message : `код выхода ${res.status}`;
    throw new AutoUpdateError(`Проверки не прошли (${reason}). Push отменён, изменения откатаны.`, {
      phase: 'tests',
      details: tail(output, 1200),
    });
  }
  return `${command} — успешно`;
}

function buildCommitMessage(context, config, changedPaths) {
  const { reason, triggerText, mergeRef, incomingRange } = context;
  let subject;
  if (mergeRef) {
    subject = `chore(auto-update): слияние ${mergeRef} и обслуживание`;
  } else if (reason === 'remote') {
    subject = `chore(auto-update): обработать входящие изменения (файлов: ${changedPaths.length})`;
  } else if (reason === 'schedule') {
    subject = 'chore(auto-update): плановое обслуживание';
  } else {
    const clean = sanitizeOneLine(triggerText, 60).replace(/[.]+$/, '');
    subject = clean ? `chore(auto-update): ${clean}` : 'chore(auto-update): обслуживание репозитория';
  }
  const bodyLines = [
    'Автоматическое обновление репозитория.',
    '',
    `Триггер: ${sanitizeOneLine(triggerText, 300) || reason}`,
    `Целевая ветка: ${config.targetBranch}`,
  ];
  if (incomingRange && incomingRange.from && incomingRange.to) {
    bodyLines.push(`Входящие изменения: ${shortSha(incomingRange.from)}..${shortSha(incomingRange.to)}`);
  }
  if (mergeRef) bodyLines.push(`Слияние: ${mergeRef}`);
  bodyLines.push('', 'Изменённые файлы:');
  for (const p of changedPaths.slice(0, 30)) bodyLines.push(`- ${p}`);
  if (changedPaths.length > 30) bodyLines.push(`- … и ещё ${changedPaths.length - 30}`);
  bodyLines.push('', `Проверки: ${config.testCommand} — успешно.`);
  return { subject: subject.slice(0, 100), body: bodyLines.join('\n') };
}

function parseGithubSlug(remoteUrl) {
  if (!remoteUrl) return null;
  const m = String(remoteUrl).trim().match(/github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i);
  return m ? `${m[1]}/${m[2].replace(/\.git$/i, '')}` : null;
}

function maybeCreateIssue(repo, config, report) {
  if (!config.issueOnFailure) return null;
  const remoteUrlRes = git(repo, ['remote', 'get-url', config.remote], { allowFail: true });
  if (!remoteUrlRes.ok) return null;
  const slug = parseGithubSlug(remoteUrlRes.stdout.trim());
  if (!slug) return null;
  const ghCheck = spawnSync('gh', ['--version'], { encoding: 'utf8' });
  if (ghCheck.status !== 0) return null;
  const title = `Автообновление: сбой (${config.targetBranch})`;
  const body = truncate(redact(`Автоматический запуск ${report.runId} завершился ошибкой и был откатан.\n\nВетка: ${config.targetBranch}\nТриггер: ${report.trigger}\nФаза: ${report.phase || 'unknown'}\nОшибка: ${report.error}\n\nДетали:\n${(report.details || []).join('\n')}\n\nЛог: ${config.logFile}`), 4000);
  const res = spawnSync('gh', ['issue', 'create', '--repo', slug, '--title', title, '--body', body], {
    cwd: repo,
    encoding: 'utf8',
    timeout: 30000,
    env: process.env,
  });
  if (res.error || res.status !== 0) {
    return `Не удалось создать issue: ${truncate(redact(res.error ? res.error.message : (res.stderr || res.stdout)), 300)}`;
  }
  return (res.stdout || '').trim();
}

function cleanupWorktree(repo, worktree, tmpParent) {
  if (worktree) git(repo, ['worktree', 'remove', '--force', worktree], { allowFail: true, timeout: 60000 });
  git(repo, ['worktree', 'prune'], { allowFail: true, timeout: 30000 });
  if (tmpParent) fs.rmSync(tmpParent, { recursive: true, force: true });
}

function createWorktree(repo, sha) {
  git(repo, ['worktree', 'prune'], { allowFail: true });
  const tmpParent = fs.mkdtempSync(path.join(os.tmpdir(), 'svodka-auto-update-'));
  const worktree = path.join(tmpParent, 'worktree');
  const add = git(repo, ['worktree', 'add', '--detach', worktree, sha], { allowFail: true, timeout: 120000 });
  if (!add.ok) {
    fs.rmSync(tmpParent, { recursive: true, force: true });
    const reason = add.error ? add.error.message : (add.stderr || add.stdout || 'worktree add failed');
    throw new AutoUpdateError(`Не удалось создать изолированный worktree: ${truncate(redact(reason), 400)}`, {
      phase: 'worktree',
      details: tail(add.stderr || add.stdout),
    });
  }
  return { tmpParent, worktree };
}

function computeIncomingRange(repo, lastSha, remoteSha) {
  if (!lastSha || lastSha === remoteSha) return null;
  const has = git(repo, ['cat-file', '-e', `${lastSha}^{commit}`], { allowFail: true });
  if (has.ok) {
    const ancestor = git(repo, ['merge-base', '--is-ancestor', lastSha, remoteSha], { allowFail: true });
    if (ancestor.ok) return { from: lastSha, to: remoteSha };
  }
  const parent = git(repo, ['rev-parse', '--verify', `${remoteSha}^`], { allowFail: true });
  if (parent.ok) return { from: parent.stdout.trim(), to: remoteSha };
  return null;
}

async function runOnceAttempt({ repo, config, triggerText, mergeRef, triggerFileAbs, fromWatch, actionKey, consumeTriggerFile }) {
  const target = checkBranchAllowed(config);
  const stateDirAbs = repoPath(repo, config.stateDir);
  const logFileAbs = repoPath(repo, config.logFile);
  const runId = `${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  const startedAt = new Date().toISOString();
  const remote = config.remote;
  let lock = null;
  let report = {
    runId,
    time: startedAt,
    result: 'FAIL',
    target,
    trigger: triggerText || '',
    summary: '',
    details: [],
  };

  const finalize = (result, fields = {}) => {
    report = {
      ...report,
      ...fields,
      result,
      time: new Date().toISOString(),
      target,
      trigger: triggerText || '',
    };
    appendReport(logFileAbs, report);
    if (result === 'FAIL') {
      const issueNote = maybeCreateIssue(repo, config, { ...report, phase: fields.phase || report.phase });
      if (issueNote) console.error(`[auto-update] ${issueNote}`);
    }
    console.log(`[auto-update] ${runId} ${result}: ${redact(report.summary)}${report.error ? ` — ${redact(report.error)}` : ''}`);
    return report;
  };

  let locked = false;
  try {
    lock = acquireLock(stateDirAbs, repo);
    locked = true;
    const state = loadState(stateDirAbs);
    const remoteSha = fetchBranch(repo, remote, target);
    const nowMs = Date.now();

    let reason = null;
    let effectiveTrigger = triggerText;
    const incomingRange = computeIncomingRange(repo, state.lastSha, remoteSha);

    if (triggerText !== null || mergeRef || consumeTriggerFile) {
      reason = 'manual';
      effectiveTrigger = triggerText || (mergeRef ? `слияние ${mergeRef}` : 'ручной триггер');
    } else if (state.lastSha && state.lastSha !== remoteSha) {
      reason = 'remote';
      effectiveTrigger = `входящие изменения ${shortSha(state.lastSha)}..${shortSha(remoteSha)}`;
    } else if (Number(config.scheduleHours) > 0) {
      const last = state.lastRunAt ? Date.parse(state.lastRunAt) : NaN;
      if (!Number.isFinite(last) || nowMs - last >= Number(config.scheduleHours) * 3600 * 1000) {
        reason = 'schedule';
        effectiveTrigger = `плановое обслуживание (интервал ${config.scheduleHours} ч)`;
      }
    }

    if (!reason) {
      // Первый запуск без триггера просто запоминает текущую вершину remote.
      if (!state.lastSha) {
        state.lastSha = remoteSha;
        state.lastRunAt = new Date().toISOString();
        saveState(stateDirAbs, state);
      }
      report.details.push(`state: вершина ${shortSha(remoteSha)} уже обработана, триггеров нет`);
      return finalize('NOOP', { summary: 'нет изменений и триггеров' });
    }

    report.trigger = effectiveTrigger;

    if (fromWatch && actionKey && state.failureKey === actionKey && state.cooldownUntil && Date.parse(state.cooldownUntil) > nowMs) {
      return { runId, result: 'SKIPPED', summary: 'cooldown после сбоя' };
    }

    const work = createWorktree(repo, remoteSha);
    const { tmpParent, worktree } = work;
    let mergedRemoteBase = remoteSha;
    let committed = false;

    try {
      if (mergeRef) {
        const branch = normalizeMergeRef(mergeRef, remote);
        const mergeSha = fetchBranch(repo, remote, branch);
        const mergeRes = git(worktree, ['merge', '--no-edit', '--no-ff', '-m', `merge: ${branch} → ${target} (auto-update)`, mergeSha], { allowFail: true });
        if (!mergeRes.ok) {
          git(worktree, ['merge', '--abort'], { allowFail: true });
          throw new AutoUpdateError(`Конфликт слияния ветки ${branch}. Слияние отменено, push не выполнялся.`, {
            phase: 'merge',
            details: tail(`${mergeRes.stdout || ''}\n${mergeRes.stderr || ''}`),
          });
        }
      }

      // AI-агент (если доступен/настроен), затем встроенное обслуживание.
      const prompt = buildAgentPrompt({
        repoName: path.basename(repo),
        config,
        reason,
        triggerText: effectiveTrigger,
        incomingRange,
        mergeRef,
        baseSha: remoteSha,
        remoteSha,
        worktree,
      });
      const headBeforeAgent = git(worktree, ['rev-parse', 'HEAD']).stdout.trim();
      const agentResult = runAgent(worktree, config, prompt);
      if (agentResult.ran) {
        const headAfterAgent = git(worktree, ['rev-parse', 'HEAD']).stdout.trim();
        if (headAfterAgent !== headBeforeAgent) {
          // Агент не должен коммитить сам — возвращаем изменения в рабочее дерево,
          // чтобы коммит и проверки сделал автообновлятор.
          git(worktree, ['reset', '--mixed', headBeforeAgent], { allowFail: true });
          report.details.push('AI-агент: его коммиты распакованы в рабочее дерево для единого коммита автообновления');
        }
        report.details.push('AI-агент: выполнены правки в изолированном worktree');
      } else {
        report.details.push('AI-агент: не найден, используется встроенный сопровождающий');
      }

      applyMaintenance(worktree, config, {
        baseSha: remoteSha,
        reason,
        triggerText: effectiveTrigger,
        incomingRange,
        mergeRef,
      });

      let changes = enforceSafetyGuards(worktree, remoteSha, config);

      // Проверки до коммита.
      const testResult = runTests(worktree, config);
      report.details.push(`Проверки: ${testResult}`);

      // Проверки могли создать артефакты — ещё раз проверяем безопасность.
      changes = enforceSafetyGuards(worktree, remoteSha, config);

      const add = git(worktree, ['add', '-A']);
      if (!add.ok) throw new AutoUpdateError('git add завершился с ошибкой', { phase: 'commit', details: tail(add.stderr) });
      const stagedDiff = git(worktree, ['diff', '--cached', '--quiet'], { allowFail: true });
      if (stagedDiff.status === 0) {
        state.lastSha = remoteSha;
        state.lastRunAt = new Date().toISOString();
        state.lastResult = 'NOOP';
        state.lastSummary = 'изменений для коммита нет';
        state.lastError = null;
        state.failureKey = null;
        state.cooldownUntil = null;
        saveState(stateDirAbs, state);
        report.details.push('git: после обслуживания и проверок изменений нет, пустой коммит не создаётся');
        return finalize('NOOP', { summary: 'изменений для коммита нет' });
      }

      const commitMessage = buildCommitMessage(
        { reason, triggerText: effectiveTrigger, mergeRef, incomingRange },
        config,
        changes.paths,
      );
      const commit = git(worktree, [
        '-c', `user.name=${config.botName}`,
        '-c', `user.email=${config.botEmail}`,
        'commit', '-m', commitMessage.subject, '-m', commitMessage.body,
      ], { allowFail: true, timeout: 60000 });
      if (!commit.ok) {
        throw new AutoUpdateError('git commit завершился с ошибкой', { phase: 'commit', details: tail(commit.stderr || commit.stdout) });
      }
      committed = true;

      // Push с защитой от гонки: при reject сливаем актуальный remote и повторяем проверки.
      let pushed = false;
      let pushOutput = '';
      const attempts = 3;
      for (let attempt = 1; attempt <= attempts; attempt++) {
        checkBranchAllowed(config);
        const pushRes = git(worktree, ['push', remote, `HEAD:refs/heads/${target}`], { allowFail: true, timeout: 120000 });
        if (pushRes.ok) {
          pushed = true;
          break;
        }
        pushOutput = `${pushRes.stdout || ''}\n${pushRes.stderr || ''}`.trim();
        const rejected = /non-fast-forward|fetch first|rejected|stale info|failed to push/i.test(pushOutput);
        if (!rejected || attempt === attempts) break;

        // Кто-то обновил целевую ветку — синхронизируемся.
        const newRemoteSha = fetchBranch(repo, remote, target);
        const mergeSync = git(worktree, [
          '-c', `user.name=${config.botName}`,
          '-c', `user.email=${config.botEmail}`,
          'merge', '--no-edit', '-m', `merge: синхронизация с ${remote}/${target} (auto-update)`, newRemoteSha,
        ], { allowFail: true, timeout: 60000 });
        if (!mergeSync.ok) {
          git(worktree, ['merge', '--abort'], { allowFail: true });
          throw new AutoUpdateError('Конфликт слияния с обновлённой целевой веткой. Push отменён, изменения откатаны.', {
            phase: 'merge',
            details: tail(`${mergeSync.stdout || ''}\n${mergeSync.stderr || ''}`),
          });
        }
        mergedRemoteBase = newRemoteSha;
        // После слияния перепроверяем безопасность и тесты относительно новой вершины.
        enforceSafetyGuards(worktree, mergedRemoteBase, config);
        const retest = runTests(worktree, config);
        report.details.push(`Повторные проверки после синхронизации: ${retest}`);
      }

      if (!pushed) {
        throw new AutoUpdateError('Push отклонён remote. Изменения не отправлены.', {
          phase: 'push',
          details: tail(pushOutput),
        });
      }

      const pushedSha = git(worktree, ['rev-parse', 'HEAD']).stdout.trim();
      state.lastSha = pushedSha;
      state.lastRunAt = new Date().toISOString();
      state.lastResult = 'SUCCESS';
      state.lastSummary = commitMessage.subject;
      state.lastError = null;
      state.lastCommit = pushedSha;
      state.failureKey = null;
      state.cooldownUntil = null;
      state.failureCount = 0;
      saveState(stateDirAbs, state);
      report.commit = pushedSha;
      report.files = changes.paths;
      report.details.push(`push: ${remote}/${target} ← ${shortSha(pushedSha)}`);

      // Успешный push: если локальная копия на целевой ветке и чистая,
      // подтягиваем её fast-forward, чтобы рабочее дерево не отставало от remote.
      let localSync = 'локальная ветка не обновлялась (HEAD не на целевой ветке)';
      const branchRes = git(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { allowFail: true });
      if (branchRes.ok && branchRes.stdout.trim() === target) {
        const inProgress = ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'rebase-merge', 'rebase-apply']
          .some((name) => fs.existsSync(path.join(repo, '.git', name)));
        const dirty = git(repo, ['status', '--porcelain', '--untracked-files=no'], { allowFail: true });
        if (inProgress) {
          localSync = 'локальная ветка не обновлена: в репозитории идёт merge/rebase';
        } else if (!dirty.ok || dirty.stdout.trim()) {
          localSync = 'локальная ветка не обновлена: есть незакоммиченные изменения';
        } else {
          const ff = git(repo, ['merge', '--ff-only', pushedSha], { allowFail: true, timeout: 60000 });
          localSync = ff.ok
            ? `локальная ветка ${target}: fast-forward до ${shortSha(pushedSha)}`
            : 'локальная ветка не обновлена: fast-forward невозможен (конфликт с локальными/неотслеживаемыми файлами)';
        }
      }
      report.details.push(localSync);
      report.details.push('worktree: временный, удалён; основной каталог до успешного push не изменялся');
      return finalize('SUCCESS', { summary: commitMessage.subject });
    } finally {
      cleanupWorktree(repo, worktree, tmpParent);
    }
  } catch (err) {
    const error = err instanceof AutoUpdateError ? err : new AutoUpdateError(err && err.message ? err.message : String(err));
    if (locked) {
      const state = loadState(stateDirAbs);
      state.lastRunAt = new Date().toISOString();
      state.lastResult = 'FAIL';
      state.lastError = truncate(redact(error.message), 500);
      state.failureCount = (Number(state.failureCount) || 0) + 1;
      if (actionKey) state.failureKey = actionKey;
      const cooldownMs = Math.max(1, Number(config.cooldownMinutes) || 15) * 60 * 1000;
      state.cooldownUntil = new Date(Date.now() + cooldownMs).toISOString();
      saveState(stateDirAbs, state);
    }
    const details = [];
    if (error.details) details.push(`details: ${tail(error.details, 1200)}`);
    details.push(`rollback: изменения в изолированном worktree удалены, push не выполнялся, основной каталог не тронут`);
    return finalize('FAIL', {
      summary: error.message,
      error: truncate(redact(error.message), 500),
      phase: error.phase,
      details,
    });
  } finally {
    if (lock) lock.release();
    if (locked && consumeTriggerFile && triggerFileAbs && fs.existsSync(triggerFileAbs)) {
      // Триггер-файл — одиночный служебный файл, не файл репозитория.
      fs.rmSync(triggerFileAbs, { force: true });
    }
  }
}

function resolveTriggerInputs(repo, config, opts) {
  let triggerText = opts.trigger;
  let mergeRef = opts.merge;
  let triggerFileAbs = repoPath(repo, config.triggerFile);
  let consumeTriggerFile = false;
  const explicitTriggerFile = opts.triggerFile ? repoPath(repo, opts.triggerFile) : null;

  if (explicitTriggerFile) {
    triggerFileAbs = explicitTriggerFile;
    const fromFile = readTriggerContent(explicitTriggerFile);
    if (fromFile) {
      consumeTriggerFile = true;
      if (!triggerText) triggerText = fromFile.trigger;
      if (!mergeRef) mergeRef = fromFile.merge;
    }
  } else if (opts.trigger === null && opts.merge === null) {
    const fromFile = readTriggerContent(triggerFileAbs);
    if (fromFile) {
      consumeTriggerFile = true;
      triggerText = fromFile.trigger;
      mergeRef = fromFile.merge;
    }
  } else if (fs.existsSync(triggerFileAbs)) {
    // Явный --trigger/--merge имеет приоритет; файл останется на следующий запуск.
    triggerFileAbs = null;
  }

  if (!triggerFileAbs) consumeTriggerFile = false;
  return { triggerText, mergeRef, triggerFileAbs, consumeTriggerFile };
}

async function runOnce(opts) {
  const cwd = process.cwd();
  const repo = path.resolve(opts.repo || findRepoRoot(cwd));
  const config = loadConfig(repo, opts);
  try {
    checkBranchAllowed(config);
  } catch (e) {
    const logAbs = repoPath(repo, config.logFile);
    const report = {
      runId: `guard-${Date.now().toString(36)}`,
      time: new Date().toISOString(),
      result: 'FAIL',
      target: config.targetBranch || '?',
      trigger: opts.trigger || 'проверка ветки',
      summary: e.message,
      error: e.message,
      phase: 'safety',
      details: ['rollback: запуск остановлен до любых изменений, push не выполнялся'],
    };
    appendReport(logAbs, report);
    console.error(`[auto-update] FAIL: ${e.message}`);
    return { code: 1, report };
  }

  const inputs = resolveTriggerInputs(repo, config, opts);
  const actionKey = inputs.triggerText !== null || inputs.mergeRef
    ? `manual:${crypto.createHash('sha1').update(`${inputs.triggerText || ''}|${inputs.mergeRef || ''}`).digest('hex').slice(0, 12)}`
    : null;
  const report = await runOnceAttempt({
    repo,
    config,
    triggerText: inputs.triggerText,
    mergeRef: inputs.mergeRef,
    triggerFileAbs: inputs.triggerFileAbs,
    fromWatch: false,
    actionKey,
    consumeTriggerFile: inputs.consumeTriggerFile,
  });
  return { code: report.result === 'FAIL' ? 1 : 0, report };
}

async function watchLoop(opts) {
  const cwd = process.cwd();
  const repo = path.resolve(opts.repo || findRepoRoot(cwd));
  const config = loadConfig(repo, opts);
  const target = checkBranchAllowed(config);
  const stateDirAbs = repoPath(repo, config.stateDir);
  const triggerFileAbs = repoPath(repo, config.triggerFile);
  const intervalMs = Math.max(5, Number(config.pollIntervalSec) || 60) * 1000;

  console.log(`[auto-update] watch запущен: repo=${repo}, remote=${config.remote}, target=${target}, интервал=${intervalMs / 1000}с, расписание=${config.scheduleHours}ч`);
  let stopping = false;
  const stop = (signal) => {
    if (!stopping) {
      stopping = true;
      console.log(`[auto-update] получен ${signal}, завершение watch`);
    }
  };
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));

  // Если watch запущен с явным --trigger/--merge, выполняем его один раз.
  if (opts.trigger !== null || opts.merge !== null) {
    const first = await runOnce({ ...opts, repo });
    if (first.code !== 0) console.error('[auto-update] начальный запуск завершился ошибкой, watch продолжает работу');
  }

  while (!stopping) {
    try {
      const remoteSha = remoteHead(repo, config.remote, target);
      const state = loadState(stateDirAbs);
      const now = Date.now();
      const fileTrigger = readTriggerContent(triggerFileAbs);

      if (!state.lastSha && !fileTrigger) {
        state.lastSha = remoteSha;
        if (!state.lastRunAt) state.lastRunAt = new Date().toISOString();
        state.lastResult = state.lastResult || 'BASELINE';
        saveState(stateDirAbs, state);
        console.log(`[auto-update] watch: зафиксирована вершина ${shortSha(remoteSha)}`);
      } else {
        const remoteChanged = Boolean(state.lastSha && state.lastSha !== remoteSha);
        const lastRun = state.lastRunAt ? Date.parse(state.lastRunAt) : NaN;
        const scheduleDue = Number(config.scheduleHours) > 0 && (!Number.isFinite(lastRun) || now - lastRun >= Number(config.scheduleHours) * 3600 * 1000);

        if (fileTrigger || remoteChanged || scheduleDue) {
          const triggerText = fileTrigger ? fileTrigger.trigger : null;
          const mergeRef = fileTrigger ? fileTrigger.merge : null;
          let actionKey;
          if (fileTrigger) {
            actionKey = `manual:${crypto.createHash('sha1').update(`${triggerText}|${mergeRef || ''}`).digest('hex').slice(0, 12)}`;
          } else if (remoteChanged) {
            actionKey = `remote:${remoteSha}`;
          } else {
            actionKey = `schedule:${remoteSha}`;
          }

          if (state.failureKey === actionKey && state.cooldownUntil && Date.parse(state.cooldownUntil) > now) {
            // Тихий пропуск до окончания cooldown, чтобы не спамить лог и issue.
          } else {
            await runOnceAttempt({
              repo,
              config,
              triggerText,
              mergeRef,
              triggerFileAbs: fileTrigger ? triggerFileAbs : null,
              fromWatch: true,
              actionKey,
              consumeTriggerFile: Boolean(fileTrigger),
            });
          }
        }
      }
    } catch (e) {
      console.error(`[auto-update] watch: ошибка итерации: ${redact(e.message || e)}`);
    }

    const wakeAt = Date.now() + intervalMs;
    while (!stopping && Date.now() < wakeAt) await sleep(Math.min(1000, wakeAt - Date.now()));
  }
}

function showStatus(opts) {
  const cwd = process.cwd();
  const repo = path.resolve(opts.repo || findRepoRoot(cwd));
  const config = loadConfig(repo, opts);
  const stateDirAbs = repoPath(repo, config.stateDir);
  const state = loadState(stateDirAbs);
  const logAbs = repoPath(repo, config.logFile);
  const lastLogLines = fs.existsSync(logAbs) ? fs.readFileSync(logAbs, 'utf8').trim().split('\n').slice(-12) : [];
  console.log(JSON.stringify({
    repo,
    targetBranch: config.targetBranch,
    protectedBranches: ['main', 'master', ...(config.protectedBranches || [])],
    remote: config.remote,
    pollIntervalSec: config.pollIntervalSec,
    scheduleHours: config.scheduleHours,
    testCommand: config.testCommand,
    state,
    lastLogLines,
  }, null, 2));
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return 0;
  }
  if (opts.command === 'once') {
    const { code } = await runOnce(opts);
    return code;
  }
  if (opts.command === 'watch') {
    await watchLoop(opts);
    return 0;
  }
  if (opts.command === 'status') {
    showStatus(opts);
    return 0;
  }
  console.error(`Неизвестная команда: ${opts.command}`);
  printHelp();
  return 2;
}

const isDirect = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirect) {
  main()
    .then((code) => { process.exitCode = code; })
    .catch((e) => {
      console.error(`[auto-update] КРИТИЧЕСКАЯ ОШИБКА: ${redact(e && e.stack ? e.stack : e)}`);
      process.exitCode = 1;
    });
}

export {
  DEFAULT_CONFIG,
  loadConfig,
  redact,
  isSecretPath,
  scanTextForSecrets,
  parseGithubSlug,
  checkBranchAllowed,
};
