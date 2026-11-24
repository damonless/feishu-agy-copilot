import fs from 'node:fs';
import { resolveProjectPath } from './types.mjs';

const DEFAULT_CONFIG = Object.freeze({
  defaultTasklistGuid: '',
  flagPoller: Object.freeze({
    enabled: true,
    intervalMs: 60000,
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
  authCheckIntervalMs: 21600000,
});

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function positiveNumberOrDefault(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function nonNegativeNumberOrDefault(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function nonEmptyStringOrDefault(value, fallback) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback;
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
  return rawRepos.map((repo, index) => normalizeRepo(repo, index));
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

  return {
    ownerOpenId: raw.ownerOpenId.trim(),
    appId: raw.appId.trim(),
    defaultTasklistGuid,
    flagPoller: mergeSection(DEFAULT_CONFIG.flagPoller, raw.flagPoller, {
      enabled: (v, d) => (typeof v === 'boolean' ? v : d),
      intervalMs: positiveNumberOrDefault,
    }),
    debounce: mergeSection(DEFAULT_CONFIG.debounce, raw.debounce, {
      textMs: nonNegativeNumberOrDefault,
      mediaMs: nonNegativeNumberOrDefault,
      maxWaitMs: nonNegativeNumberOrDefault,
    }),
    triage: mergeSection(DEFAULT_CONFIG.triage, raw.triage, {
      mode: nonEmptyStringOrDefault,
      model: nonEmptyStringOrDefault,
      timeoutMs: positiveNumberOrDefault,
      recycleAfterTurns: (v, d) =>
        typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : d,
    }),
    codeQa: mergeSection(DEFAULT_CONFIG.codeQa, raw.codeQa, {
      model: nonEmptyStringOrDefault,
      timeoutMs: positiveNumberOrDefault,
    }),
    authCheckIntervalMs,
    repos: normalizeRepos(raw.repos),
  };
}

export function reloadRepos(configPath = resolveProjectPath('config', 'repos.json')) {
  const raw = readJsonFile(configPath);
  return normalizeRepos(raw.repos);
}
