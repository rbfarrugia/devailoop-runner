import { createHash } from 'node:crypto';

// deploy/worker/compose.yaml carries its own revision, so a worker can say which file it was started from and
// the Workers page can flag one started from an older file. The revision is derived from the file, never bumped
// by hand: a test keeps it equal to the file's content.

/** The setting on the `worker` service that holds the revision; the worker reports it. */
export const COMPOSE_REVISION_ENV = 'DEVAILOOP_COMPOSE_REVISION';

/** What docker-compose.release.yml sets: its worker is not started from deploy/worker/compose.yaml, so the server does not judge it. */
export const RELEASE_COMPOSE_REVISION = 'release';

const REVISION_LINE = new RegExp(`^([ \\t]*${COMPOSE_REVISION_ENV}:).*$`, 'm');

/** The revision of a compose file: a hash of its content with the value of the revision line left out. */
export function composeRevisionOf(text: string): string {
  return createHash('sha256').update(text.replace(REVISION_LINE, '$1')).digest('hex').slice(0, 12);
}

/** The revision a compose file states, or null when it has none (a file from before revisions). */
export function statedComposeRevision(text: string): string | null {
  const match = REVISION_LINE.exec(text);
  const value = match?.[0]
    .slice(match[1]!.length)
    .trim()
    .replace(/^["']|["']$/g, '');
  return value ? value : null;
}

/** The revision a worker reports, from its environment: null when the compose file it was started from sets none. */
export function composeRevisionFromEnv(env: Record<string, string | undefined>): string | null {
  return env[COMPOSE_REVISION_ENV]?.trim() || null;
}

/** Whether a compose file still has the content its revision names: nobody has edited it since it was published. */
export function isUneditedBase(text: string): boolean {
  const stated = statedComposeRevision(text);
  return stated !== null && stated === composeRevisionOf(text);
}

/** `text` with its revision line set to the revision of its content. */
export function withComposeRevision(text: string): string {
  return text.replace(REVISION_LINE, `$1 "${composeRevisionOf(text)}"`);
}

const RUNNER_IMAGE_LINE = /^([ \t]*image:[ \t]*\S*devailoop-runner:)(\d+\.\d+\.\d+)(@sha256:[0-9a-f]{64})?[ \t]*$/m;

/** The runner version and digest (if any) a compose file pins on its runner image line, or null when it has none. */
export function runnerPinOf(text: string): { version: string; digest: string | null } | null {
  const match = RUNNER_IMAGE_LINE.exec(text);
  return match ? { version: match[2]!, digest: match[3] ? match[3].slice(1) : null } : null;
}

/**
 * The compose file a runner release serves, from the one its image carries: the file as it was at the runner's tag
 * (version, no digest yet, with a `DIGEST PENDING` note above the image line) pinned to the version and digest of
 * the verified image, the note removed, and the revision recomputed. Returns null when the file has no runner image line.
 */
export function renderReleaseBase(text: string, version: string, digest: string): string | null {
  const match = RUNNER_IMAGE_LINE.exec(text);
  if (!match) return null;
  const before = text.slice(0, match.index).split('\n');
  // `before` ends with the empty string after the last newline; the note is the comment lines right above the image line.
  const rest = before.pop() ?? '';
  let top = before.length;
  while (top > 0 && /^[ \t]*#/.test(before[top - 1]!)) top -= 1;
  const note = before.slice(top).findIndex((line) => line.includes('DIGEST PENDING'));
  const kept = note === -1 ? before : before.slice(0, top + note);
  const line = `${match[1]}${version}@${digest}`;
  const rendered = `${kept.length > 0 ? `${kept.join('\n')}\n` : ''}${rest}${line}${text.slice(match.index + match[0].length)}`;
  return withComposeRevision(rendered);
}
