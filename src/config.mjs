import fs from 'node:fs';
import { resolveProjectPath } from './types.mjs';

const DEFAULT_CONFIG = Object.freeze({
  defaultTasklistGuid: '',
  agyBin: '',
  larkCliBin: '',
  flagPoller: Object.freeze({
    enabled: true,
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
    model: 'gemini-3.8-flash-low',
    timeoutMs: 90000,
    recycleAfterTurns: 10,
  }),
  codeQa: Object.freeze({
    model: 'claude-sonnet-5-5-medium',
    timeoutMs: 180000,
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

  return {
    id,
    label,
    path: pathStr,
    hint,
  };
}

function normalizeRepos(rawRepos) {
  if (rawRepos === undefined) {
    return [];
  }
  if (!Array.isArray(rawRepos)) {
    throw new Error('Invalid config: "repos" must be an array');
  }
  const normalized = rawRepos.map((repo, index) => normalizeRepo(repo, index));
  const seenIds = new Set();
  for (const repo of normalized) {
    if (seenIds.has(repo.id)) {
      throw new Error(`Invalid config: duplicate repo id "${repo.id}"`);
    }
    seenIds.add(repo.id);
  }
  return normalized;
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

  const debounce = mergeSection(DEFAULT_CONFIG.debounce, raw.debounce, {
    textMs: nonNegativeNumberOrDefault,
    mediaMs: nonNegativeNumberOrDefault,
    maxWaitMs: nonNegativeNumberOrDefault,
  });
  if (debounce.maxWaitMs > 0 && debounce.maxWaitMs < debounce.textMs) {
    debounce.maxWaitMs = debounce.textMs;
  }

  return {
    ownerOpenId: raw.ownerOpenId.trim(),
    appId: raw.appId.trim(),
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
    codeQa: mergeSection(DEFAULT_CONFIG.codeQa, raw.codeQa, {
      model: nonEmptyStringOrDefault,
      timeoutMs: positiveNumberOrDefault,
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
    authCheckIntervalMs,
    repos: normalizeRepos(raw.repos),
  };
}

export function reloadRepos(configPath = resolveProjectPath('config', 'repos.json')) {
  const raw = readJsonFile(configPath);
  return normalizeRepos(raw.repos);
}
