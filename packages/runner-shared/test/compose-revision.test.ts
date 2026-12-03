import { describe, expect, it } from 'vitest';
import {
  composeRevisionFromEnv,
  composeRevisionOf,
  isUneditedBase,
  renderReleaseBase,
  runnerPinOf,
  statedComposeRevision,
  withComposeRevision,
} from '../src/compose-revision';

const file = (revision: string, rest = 'a: 1') =>
  `services:\n  worker:\n    environment:\n      DEVAILOOP_COMPOSE_REVISION: "${revision}"\n      ${rest}\n`;

describe('composeRevisionOf', () => {
  it('ignores the value of the revision line, and nothing else', () => {
    expect(composeRevisionOf(file('x'))).toBe(composeRevisionOf(file('y')));
    expect(composeRevisionOf(file('x'))).not.toBe(composeRevisionOf(file('x', 'a: 2')));
    expect(composeRevisionOf(file('x'))).toMatch(/^[0-9a-f]{12}$/);
  });
});

describe('statedComposeRevision', () => {
  it('reads the quoted value, and is null for a file without the line', () => {
    expect(statedComposeRevision(file('abc123'))).toBe('abc123');
    expect(statedComposeRevision('services: {}\n')).toBeNull();
  });
});

describe('composeRevisionFromEnv', () => {
  it('is the trimmed setting, or null when unset or empty', () => {
    expect(composeRevisionFromEnv({ DEVAILOOP_COMPOSE_REVISION: ' abc ' })).toBe('abc');
    expect(composeRevisionFromEnv({ DEVAILOOP_COMPOSE_REVISION: '' })).toBeNull();
    expect(composeRevisionFromEnv({})).toBeNull();
  });
});

const IMAGE = 'ghcr.io/${OWNER:-acme}/devailoop-runner';
const DIGEST = `sha256:${'d'.repeat(64)}`;
const pinned = (image: string, note = '') =>
  withComposeRevision(
    `services:\n  runner:\n${note}    image: ${image}\n  worker:\n    environment:\n      DEVAILOOP_COMPOSE_REVISION: ""\n`,
  );

describe('isUneditedBase', () => {
  it('is true for a file whose revision is its content, false after any edit, and false without a revision', () => {
    const text = pinned(`${IMAGE}:0.4.0`);
    expect(isUneditedBase(text)).toBe(true);
    expect(isUneditedBase(`${text}# mine\n`)).toBe(false);
    expect(isUneditedBase('services: {}\n')).toBe(false);
  });
});

describe('runnerPinOf', () => {
  it('reads the version and the digest of the runner image line', () => {
    expect(runnerPinOf(pinned(`${IMAGE}:0.4.0@${DIGEST}`))).toEqual({ version: '0.4.0', digest: DIGEST });
    expect(runnerPinOf(pinned(`${IMAGE}:0.4.0`))).toEqual({ version: '0.4.0', digest: null });
    expect(runnerPinOf('services: {}\n')).toBeNull();
  });
});

describe('renderReleaseBase', () => {
  const note = '    # DIGEST PENDING: 0.5.0 is not published yet.\n    # Pin it here.\n';
  it('pins the image, drops the pending note and sets the revision of the result', () => {
    const rendered = renderReleaseBase(pinned(`${IMAGE}:0.5.0`, `    # a comment to keep\n${note}`), '0.5.0', DIGEST)!;
    expect(rendered).toBe(pinned(`${IMAGE}:0.5.0@${DIGEST}`, '    # a comment to keep\n'));
    expect(isUneditedBase(rendered)).toBe(true);
  });
  it('replaces an older pin, and returns null for a file without a runner image', () => {
    expect(renderReleaseBase(pinned(`${IMAGE}:0.4.0@${'sha256:' + 'e'.repeat(64)}`), '0.5.0', DIGEST)).toBe(
      pinned(`${IMAGE}:0.5.0@${DIGEST}`),
    );
    expect(renderReleaseBase('services: {}\n', '0.5.0', DIGEST)).toBeNull();
  });
});
