import fs from 'node:fs';
import path from 'node:path';
import { SOURCE_KINDS, resolveProjectPath } from './types.mjs';

const VALID_SOURCE_KINDS = new Set(Object.values(SOURCE_KINDS));
const SOURCE_KIND_ALIASES = Object.freeze({
  code: SOURCE_KINDS.CODE,
  code_repo: SOURCE_KINDS.CODE,
  knowledge: SOURCE_KINDS.KNOWLEDGE,
  knowledge_base: SOURCE_KINDS.KNOWLEDGE,
});

export function resolveSourceKind(entry) {
  const raw = typeof entry?.kind === 'string' ? entry.kind.trim().toLowerCase() : '';
  return SOURCE_KIND_ALIASES[raw] || SOURCE_KINDS.CODE;
}

export function resolveSourceCapabilities(entry) {
  const kind = resolveSourceKind(entry);
  if (kind === SOURCE_KINDS.KNOWLEDGE) {
    return Object.freeze({
      supportsBranches: false,
      supportsIdeHandoff: false,
      fileTypes: Object.freeze(['.md', '.txt', '.csv', '.xlsx', '.json', '.log']),
    });
  }
  return Object.freeze({
    supportsBranches: true,
    supportsIdeHandoff: true,
    fileTypes: Object.freeze(['.c', '.h', '.cpp', '.hpp', '.md', '.js', '.mjs', '.ts', '.py']),
  });
}

const DEFAULT_CONFIG = Object.freeze({
  defaultTasklistGuid: '',
  agyBin: '',
  larkCliBin: '',
  flagPoller: Object.freeze({
    enabled: false,
    intervalMs: 60000,
    flagDebounceMs: 4000,
  }),
  debounce: Object.freeze({
    textMs: 8000,
    mediaMs: 15000,
    maxWaitMs: 45000,
  }),
  triage: Object.freeze({
    mode: 'stream',
    model: 'gemini-4-hydrogen-low',
    timeoutMs: 90000,
    recycleAfterTurns: 10,
  }),
  directChat: Object.freeze({
    mode: 'stream',
    model: 'gemini-4-hydrogen-low',
    timeoutMs: 60000,
    maxTurns: 10,
    idleTimeoutMs: 1800000,
    thinkingEmoji: 'THINKING',
  }),
  demandWindow: Object.freeze({
    mode: 'stream',
    model: 'gemini-4-hydrogen-medium',
    timeoutMs: 120000,
    recycleAfterTurns: 10,
  }),
  codeQa: Object.freeze({
    model: 'gemini-4-hydrogen-medium',
    timeoutMs: 240000,
  }),
  ideHandoff: Object.freeze({
    conversationServiceUrl: '',
    csrfToken: '',
    handoffDir: '',
  }),
  lookup: Object.freeze({
    pageSize: 25,
    maxPages: 3,
    maxMessages: 60,
    expandStep: 20,
    maxLookbackDays: 7,
    maxAttachmentBytes: 15728640,
  }),
  watchdog: Object.freeze({
    processName: 'Feishu.exe',
    pollIntervalMs: 3000,
    exitGraceMs: 120000,
    pipeName: '\\\\.\\pipe\\feishu-agy-copilot-ctl',
  }),
  maintenance: Object.freeze({
    intervalMs: 86400000,
    seenTtlDays: 30,
    caseTtlDays: 90,
    auditTtlDays: 90,
    resourceTtlDays: 14,
    handoffTtlDays: 30,
  }),
  authCheckIntervalMs: 21600000,
});

const VALID_TRIAGE_MODES = new Set(['stream', 'oneshot']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function positiveNumberOrDefault(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function positiveIntOrDefault(value, fallback) {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : fallback;
}

function nonNegativeNumberOrDefault(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function nonNegativeIntOrDefault(value, fallback) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : fallback;
}

function nonEmptyStringOrDefault(value, fallback) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback;
}

function resolveBinOverride(envVarName, rawValue, fallback = '') {
  const envVal = process.env[envVarName];
  if (typeof envVal === 'string' && envVal.trim() !== '') {
    return envVal.trim();
  }
  return nonEmptyStringOrDefault(rawValue, fallback);
}

function triageModeOrDefault(value, fallback) {
  if (typeof value !== 'string') {
    return fallback;
  }
  const trimmed = value.trim();
  return VALID_TRIAGE_MODES.has(trimmed) ? trimmed : fallback;
}

function mergeSection(defaults, rawSection, sanitizers = {}) {
  const source = isPlainObject(rawSection) ? rawSection : {};
  const merged = { ...defaults };
  for (const [k, v] of Object.entries(source)) {
    if (v !== undefined && v !== null) {
      merged[k] = v;
    }
  }
  for (const [k, sanitize] of Object.entries(sanitizers)) {
    merged[k] = sanitize(source[k], defaults[k]);
  }
  return merged;
}

function readJsonFile(configPath) {
  let rawText;
  try {
    rawText = fs.readFileSync(configPath, 'utf8');
  } catch (err) {
    throw new Error(`Failed to read config file at "${configPath}": ${err.message}`, { cause: err });
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new Error(`Failed to parse config JSON at "${configPath}": ${err.message}`, { cause: err });
  }

  if (!isPlainObject(parsed)) {
    throw new Error(`Invalid config at "${configPath}": root value must be a JSON object`);
  }

  return parsed;
}

function validateProjectSubdir(rawValue, repoId) {
  if (rawValue === undefined || rawValue === null) {
    return '';
  }
  if (typeof rawValue !== 'string') {
    throw new Error(`Invalid repo entry "${repoId}": "projectSubdir" must be a string`);
  }
  const sub = rawValue.trim();
  if (!sub || sub === '.') {
    return sub;
  }
  if (/[\x00-\x1f\x7f]/.test(sub)) {
    throw new Error(`Invalid repo entry "${repoId}": "projectSubdir" contains control characters`);
  }
  if (
    path.isAbsolute(sub) ||
    path.posix.isAbsolute(sub) ||
    path.win32.isAbsolute(sub) ||
    /^[A-Za-z]:/.test(sub)
  ) {
    throw new Error(`Invalid repo entry "${repoId}": "projectSubdir" must be a relative path`);
  }
  const segments = sub.split(/[\\/]+/).filter(Boolean);
  if (segments.some((seg) => seg === '..')) {
    throw new Error(`Invalid repo entry "${repoId}": "projectSubdir" must not contain ".." segments`);
  }
  return sub;
}

function normalizeRepo(repo, index) {
  if (!isPlainObject(repo)) {
    throw new Error(`Invalid repo entry at index ${index}: expected an object`);
  }

  const id = typeof repo.id === 'string' ? repo.id.trim() : '';
  const pathStr = typeof repo.path === 'string' ? repo.path.trim() : '';
  if (!id) {
    throw new Error(`Invalid repo entry at index ${index}: "id" must be a non-empty string`);
  }
  if (!pathStr) {
    throw new Error(`Invalid repo entry "${id}": "path" must be a non-empty string`);
  }

  const label = typeof repo.label === 'string' && repo.label.trim() ? repo.label.trim() : id;
  const hint = typeof repo.hint === 'string' ? repo.hint : String(repo.hint ?? '');
  const projectSubdir = validateProjectSubdir(repo.projectSubdir, id);

  const normalized = {
    id,
    label,
    path: pathStr,
    hint,
    projectSubdir,
  };

  if (repo.kind !== undefined && repo.kind !== null && String(repo.kind).trim() !== '') {
    const rawKind = String(repo.kind).trim().toLowerCase();
    const canonicalKind = SOURCE_KIND_ALIASES[rawKind];
    if (!canonicalKind || !VALID_SOURCE_KINDS.has(canonicalKind)) {
      throw new Error(
        `Invalid repo entry "${id}": "kind" must be one of ${[...VALID_SOURCE_KINDS].join(', ')}`
      );
    }
    normalized.kind = canonicalKind;
  }

  return normalized;
}

function normalizeRepos(rawRepos, rawSources) {
  if (rawRepos !== undefined && !Array.isArray(rawRepos)) {
    throw new Error('Invalid config: "repos" must be an array');
  }
  if (rawSources !== undefined && !Array.isArray(rawSources)) {
    throw new Error('Invalid config: "sources" must be an array');
  }
  const combined = [
    ...(Array.isArray(rawRepos) ? rawRepos : []),
    ...(Array.isArray(rawSources) ? rawSources : []),
  ];
  if (combined.length === 0) {
    return [];
  }
  const normalized = combined.map((repo, index) => normalizeRepo(repo, index));
  const seenIds = new Set();
  for (const repo of normalized) {
    if (seenIds.has(repo.id)) {
      throw new Error(`Invalid config: duplicate repo id "${repo.id}"`);
    }
    seenIds.add(repo.id);
  }
  return normalized;
}

function buildNormalizedSources(repos) {
  return repos.map((repo) => ({
    ...repo,
    kind: resolveSourceKind(repo),
    capabilities: resolveSourceCapabilities(repo),
  }));
}

export function loadConfig(configPath = resolveProjectPath('config', 'repos.json')) {
  const raw = readJsonFile(configPath);

  if (typeof raw.ownerOpenId !== 'string' || raw.ownerOpenId.trim() === '') {
    throw new Error('Invalid config: "ownerOpenId" must be a non-empty string');
  }
  if (typeof raw.appId !== 'string' || raw.appId.trim() === '') {
    throw new Error('Invalid config: "appId" must be a non-empty string');
  }

  const defaultTasklistGuid =
    typeof raw.defaultTasklistGuid === 'string'
      ? raw.defaultTasklistGuid
      : DEFAULT_CONFIG.defaultTasklistGuid;

  const authCheckIntervalMs =
    typeof raw.authCheckIntervalMs === 'number' && Number.isFinite(raw.authCheckIntervalMs) && raw.authCheckIntervalMs > 0
      ? raw.authCheckIntervalMs
      : DEFAULT_CONFIG.authCheckIntervalMs;

  const startupAuthCheckDelayMs =
    typeof raw.startupAuthCheckDelayMs === 'number' &&
    Number.isFinite(raw.startupAuthCheckDelayMs) &&
    raw.startupAuthCheckDelayMs >= 0
      ? raw.startupAuthCheckDelayMs
      : 5000;

  const debounce = mergeSection(DEFAULT_CONFIG.debounce, raw.debounce, {
    textMs: nonNegativeNumberOrDefault,
    mediaMs: nonNegativeNumberOrDefault,
    maxWaitMs: nonNegativeNumberOrDefault,
  });
  if (debounce.maxWaitMs > 0 && debounce.maxWaitMs < debounce.textMs) {
    debounce.maxWaitMs = debounce.textMs;
  }

  const repos = normalizeRepos(raw.repos, raw.sources);

  return {
    ownerOpenId: raw.ownerOpenId.trim(),
    appId: raw.appId.trim(),
    appSecret: resolveBinOverride('FEISHU_APP_SECRET', raw.appSecret, ''),
    defaultTasklistGuid,
    agyBin: resolveBinOverride('AGY_BIN', raw.agyBin, DEFAULT_CONFIG.agyBin),
    larkCliBin: resolveBinOverride('LARK_CLI_BIN', raw.larkCliBin, DEFAULT_CONFIG.larkCliBin),
    flagPoller: mergeSection(DEFAULT_CONFIG.flagPoller, raw.flagPoller, {
      enabled: (v, d) => (typeof v === 'boolean' ? v : d),
      intervalMs: positiveNumberOrDefault,
      flagDebounceMs: nonNegativeIntOrDefault,
    }),
    debounce,
    triage: mergeSection(DEFAULT_CONFIG.triage, raw.triage, {
      mode: triageModeOrDefault,
      model: nonEmptyStringOrDefault,
      timeoutMs: positiveNumberOrDefault,
      recycleAfterTurns: positiveIntOrDefault,
    }),
    directChat: mergeSection(DEFAULT_CONFIG.directChat, raw.directChat, {
      mode: triageModeOrDefault,
      model: nonEmptyStringOrDefault,
      timeoutMs: positiveNumberOrDefault,
      maxTurns: positiveIntOrDefault,
      idleTimeoutMs: positiveNumberOrDefault,
      thinkingEmoji: (v, d) => (typeof v === 'string' ? v.trim() : d),
    }),
    demandWindow: mergeSection(DEFAULT_CONFIG.demandWindow, raw.demandWindow, {
      mode: triageModeOrDefault,
      model: nonEmptyStringOrDefault,
      timeoutMs: positiveNumberOrDefault,
      recycleAfterTurns: positiveIntOrDefault,
    }),
    codeQa: mergeSection(DEFAULT_CONFIG.codeQa, raw.codeQa, {
      model: nonEmptyStringOrDefault,
      timeoutMs: positiveNumberOrDefault,
    }),
    ideHandoff: mergeSection(DEFAULT_CONFIG.ideHandoff, raw.ideHandoff, {
      conversationServiceUrl: nonEmptyStringOrDefault,
      csrfToken: nonEmptyStringOrDefault,
      handoffDir: nonEmptyStringOrDefault,
    }),
    lookup: mergeSection(DEFAULT_CONFIG.lookup, raw.lookup, {
      pageSize: positiveIntOrDefault,
      maxPages: positiveIntOrDefault,
      maxMessages: positiveIntOrDefault,
      expandStep: positiveIntOrDefault,
      maxLookbackDays: positiveNumberOrDefault,
      maxAttachmentBytes: positiveIntOrDefault,
    }),
    watchdog: mergeSection(DEFAULT_CONFIG.watchdog, raw.watchdog, {
      processName: nonEmptyStringOrDefault,
      pollIntervalMs: positiveNumberOrDefault,
      exitGraceMs: nonNegativeNumberOrDefault,
      pipeName: nonEmptyStringOrDefault,
    }),
    maintenance: mergeSection(DEFAULT_CONFIG.maintenance, raw.maintenance, {
      intervalMs: nonNegativeNumberOrDefault,
      seenTtlDays: nonNegativeNumberOrDefault,
      caseTtlDays: nonNegativeNumberOrDefault,
      auditTtlDays: nonNegativeNumberOrDefault,
      resourceTtlDays: nonNegativeNumberOrDefault,
      handoffTtlDays: nonNegativeNumberOrDefault,
    }),
    authCheckIntervalMs,
    startupAuthCheckDelayMs,
    repos,
    sources: buildNormalizedSources(repos),
  };
}

export function reloadRepos(configPath = resolveProjectPath('config', 'repos.json')) {
  const raw = readJsonFile(configPath);
  return normalizeRepos(raw.repos, raw.sources);
}
