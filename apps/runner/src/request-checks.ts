import { posix } from 'node:path';
import {
  CHAT_WITHOUT_WORKING_COPY_DIR,
  RELEVANCE_CHECKS_DIR,
  PROJECTS_DIR,
  WORKING_COPIES_DIR,
} from '@devailoop/runner-shared';
import { type EngineProfile, profileOf } from './engines';

// What the runner checks in a request before any backend sees it; nothing here depends on how containers are run.

/** Where the worker's data volume is mounted in the worker, and where a session's parts of it are in its container. */
export const DATA_DIR = '/data';

/**
 * The environment a session may be given. Anything else the worker sends is dropped, so the
 * database address or any other secret of the worker's never reaches a container, whatever it sends.
 * What is allowed is the engine profile's.
 */
export function allowedEnv(env: Record<string, string>, profile: EngineProfile = profileOf()): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (typeof value !== 'string') continue;
    if (profile.envNames.has(name) || profile.envPrefixes.some((prefix) => name.startsWith(prefix))) kept[name] = value;
  }
  return kept;
}

const WORKING_COPY_PATTERN = new RegExp(
  `^${DATA_DIR}/${PROJECTS_DIR}/([A-Z][A-Z0-9]*)/${WORKING_COPIES_DIR}/([A-Z][A-Z0-9]*)-[1-9][0-9]*$`,
);

const RELEVANCE_CHECK_PATTERN = new RegExp(`^${DATA_DIR}/${RELEVANCE_CHECKS_DIR}/([A-Z][A-Z0-9]*)/[1-9][0-9]*$`);

/**
 * Why a session's working directory is refused, or null. It is all its container gets of the
 * data volume besides what Claude Code itself needs, so it may only be a working copy of a
 * Ticket of the session's own Project (`project`, a code already checked), in that Project's
 * directory, a relevance check's checkout of the default branch, or the empty
 * directory a chat on a Ticket without a working copy is answered from.
 */
export function cwdProblem(cwd: unknown, project: string): string | null {
  if (typeof cwd !== 'string' || !cwd.startsWith('/')) return 'the working directory must be an absolute path';
  if (posix.normalize(cwd) !== cwd || cwd.split('/').includes('..')) {
    return 'the working directory must be written plainly, without "." or ".." parts';
  }
  if (cwd === `${DATA_DIR}/${CHAT_WITHOUT_WORKING_COPY_DIR}`) return null;
  const check = RELEVANCE_CHECK_PATTERN.exec(cwd);
  if (check) {
    return check[1] === project
      ? null
      : `the working directory ${cwd} is a relevance check of ${check[1]}, not of ${project}`;
  }
  const found = WORKING_COPY_PATTERN.exec(cwd);
  if (!found) {
    return `the working directory must be a Ticket's working copy, ${DATA_DIR}/${PROJECTS_DIR}/<code>/${WORKING_COPIES_DIR}/<Ticket Number>, ${DATA_DIR}/${RELEVANCE_CHECKS_DIR}/<code>/<question id>, or ${DATA_DIR}/${CHAT_WITHOUT_WORKING_COPY_DIR}`;
  }
  const [, homeProject, ticketProject] = found;
  if (homeProject !== ticketProject)
    return `the working directory ${cwd} is in the directory of ${homeProject}, but belongs to a Ticket of ${ticketProject}`;
  if (ticketProject !== project)
    return `the working directory ${cwd} belongs to a Ticket of ${ticketProject}, not of ${project}`;
  return null;
}

/** Why a `command` request's lists are refused, or null: plain strings, and absolute paths where paths are meant. */
export function commandListsProblem(input: {
  script: unknown;
  allowedDomains: unknown;
  denyRead: unknown;
  denyWrite?: unknown;
  readOnly?: unknown;
  timeoutMs: unknown;
}): string | null {
  if (typeof input.script !== 'string' || input.script.length === 0 || input.script.length > 100_000)
    return 'the script must be 1 to 100,000 characters';
  if (
    typeof input.timeoutMs !== 'number' ||
    !Number.isFinite(input.timeoutMs) ||
    input.timeoutMs < 1000 ||
    input.timeoutMs > 4 * 60 * 60 * 1000
  ) {
    return 'the timeout must be between one second and four hours';
  }
  const { allowedDomains, denyRead } = input;
  if ('readOnly' in input && typeof input.readOnly !== 'boolean') return 'readOnly must be true or false';
  const absolute = (list: unknown) =>
    Array.isArray(list) &&
    list.every(
      (p) => typeof p === 'string' && p.startsWith('/') && p.length <= 4096 && !/[\u0000-\u001f\u007f]/.test(p),
    );
  if ('denyWrite' in input && !absolute(input.denyWrite)) return 'the denied writes must be a list of absolute paths';
  if (
    !Array.isArray(allowedDomains) ||
    allowedDomains.some(
      (d) => typeof d !== 'string' || d.length === 0 || d.length > 253 || /[\u0000-\u001f\u007f\s]/.test(d),
    )
  ) {
    return 'the allowed domains must be a list of plain names';
  }
  if (
    !Array.isArray(denyRead) ||
    denyRead.some(
      (p) => typeof p !== 'string' || !p.startsWith('/') || p.length > 4096 || /[\u0000-\u001f\u007f]/.test(p),
    )
  ) {
    return 'the denied reads must be a list of absolute paths';
  }
  return null;
}

/**
 * Why a Local LLM check is refused, or null. The host and port end up in a URL and the model in a
 * JSON body, so each is held to plain characters.
 */
export function localLlmCheckProblem(input: { host: unknown; port: unknown; model: unknown }): string | null {
  const { host, port, model } = input;
  if (
    typeof host !== 'string' ||
    host.length === 0 ||
    host.length > 253 ||
    !/^[A-Za-z0-9.:[\]-]+$/.test(host) ||
    host.startsWith('-')
  ) {
    return 'the host must be a name or an address in plain characters';
  }
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535)
    return 'the port must be between 1 and 65535';
  if (typeof model !== 'string' || model.length === 0 || model.length > 200 || /[\u0000-\u001f\u007f]/.test(model)) {
    return 'the model name must be 1 to 200 characters, without control characters';
  }
  return null;
}
