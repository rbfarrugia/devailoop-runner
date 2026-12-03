import { describe, expect, it } from 'vitest';
import {
  type Cosign,
  createSelfUpdater,
  isOlderVersion,
  isTufFetchFailure,
  parseSwapResult,
  signingIdentityRegexp,
} from '../src/self-update';
import type { Docker } from '../src/docker-backend';

const DIGEST = `sha256:${'a'.repeat(64)}`;
const REPO = 'ghcr.io/acme/devailoop-runner';

const inspectOf = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify([
    {
      Image: 'sha256:own',
      Config: {
        Image: `${REPO}:0.4.0@sha256:${'b'.repeat(64)}`,
        Labels: { 'com.docker.compose.project': 'devailoop' },
      },
      Mounts: [{ Type: 'bind', Source: '/var/run/docker.sock', Destination: '/var/run/docker.sock' }],
      ...overrides,
    },
  ]);

interface Setup {
  calls: string[][];
  cosignCalls: string[][];
  updater: ReturnType<typeof createSelfUpdater>;
}

function setup(
  options: {
    env?: Record<string, string>;
    inspect?: string;
    repoDigests?: string[];
    helpers?: string;
    logs?: string;
    label?: string;
    pullCode?: number;
    runCode?: number;
    busy?: string | null;
    cosign?: Cosign;
  } = {},
): Setup {
  const calls: string[][] = [];
  const cosignCalls: string[][] = [];
  const docker: Docker = {
    spawn() {
      throw new Error('no');
    },
    async exec(args) {
      calls.push(args);
      const [a, b] = args;
      const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
      if (a === 'container' && b === 'inspect') return ok(options.inspect ?? inspectOf());
      if (a === 'image' && args.includes('{{json .RepoDigests}}')) return ok(JSON.stringify(options.repoDigests ?? []));
      if (a === 'ps') return ok(options.helpers ?? '');
      if (a === 'logs') return ok(options.logs ?? '');
      if (a === 'pull') return { code: options.pullCode ?? 0, stdout: '', stderr: 'pull failed' };
      if (a === 'image') return ok(`${options.label ?? '0.5.0'}\n`);
      if (a === 'inspect') return ok('\t\n');
      if (a === 'run') return { code: options.runCode ?? 0, stdout: 'id', stderr: 'run failed' };
      return ok();
    },
  };
  const cosign: Cosign = options.cosign ?? (async () => ({ code: 0, stdout: '', stderr: '' }));
  const updater = createSelfUpdater({
    docker,
    env: { DEVAILOOP_VERSION: '0.4.0', ...options.env },
    self: 'abc123',
    cosign: async (args) => {
      cosignCalls.push(args);
      return cosign(args);
    },
    trustedRoot: '/app/sigstore/trusted_root.json',
    busy: async () => options.busy ?? null,
  });
  return { calls, cosignCalls, updater };
}

describe('the signing identity', () => {
  const regexp = (owner: string) => new RegExp(signingIdentityRegexp(owner).replace('(?i:', '(?:'), 'i');
  it('is anchored, escaped, case-insensitive for the owner and needs a semver tag', () => {
    const pattern = signingIdentityRegexp('Ac.me');
    expect(pattern.startsWith('^')).toBe(true);
    expect(pattern.endsWith('$')).toBe(true);
    expect(pattern).toContain('(?i:Ac\\.me)');
    const re = regexp('acme');
    const good = 'https://github.com/Acme/repo/.github/workflows/images.yml@refs/tags/runner-v1.2.3';
    expect(re.test(good)).toBe(true);
    expect(re.test(`${good}x`)).toBe(false);
    expect(re.test(`x${good}`)).toBe(false);
    expect(re.test(good.replace('1.2.3', '1.2'))).toBe(false);
    expect(re.test(good.replace('refs/tags/runner-v1.2.3', 'refs/heads/main'))).toBe(false);
    expect(re.test(good.replace('Acme', 'AcmeEvil'))).toBe(false);
    expect(regexp('a.me').test(good.replace('Acme', 'Axme'))).toBe(false);
  });
});

describe('error and version helpers', () => {
  it('tells a TUF fetch failure from a failed check', () => {
    expect(isTufFetchFailure('error updating local metadata: tuf-repo-cdn.sigstore.dev: dial tcp: lookup failed')).toBe(
      true,
    );
    expect(
      isTufFetchFailure('initializing TUF client: Get "https://tuf-repo-cdn.sigstore.dev/root.json": i/o timeout'),
    ).toBe(true);
    expect(isTufFetchFailure('Error: no matching signatures: none of the expected identities matched')).toBe(false);
    expect(isTufFetchFailure('Error: certificate was revoked (tuf)')).toBe(false);
  });
  it('compares versions and reads the helper result', () => {
    expect(isOlderVersion('0.3.9', '0.4.0')).toBe(true);
    expect(isOlderVersion('0.4.0', '0.4.0')).toBe(false);
    expect(isOlderVersion('1.0.0', '0.9.9')).toBe(false);
    expect(parseSwapResult('x\n{"outcome":"ok","detail":"done"}\n', 0)).toEqual({ outcome: 'updated', detail: 'done' });
    expect(parseSwapResult('{"outcome":"failed","detail":"boom","restored":true}', 1)).toEqual({
      outcome: 'failed',
      detail: 'boom. The old runner was restored.',
    });
    expect(
      parseSwapResult(
        '{"outcome":"refused","detail":"x","at":"2026-01-01T00:00:00.000Z","digest":"sha256:a","version":"0.5.0"}',
        1,
      ),
    ).toMatchObject({ digest: 'sha256:a', version: '0.5.0' });
    expect(parseSwapResult('', 137).detail).toContain('exit code 137');
    expect(
      parseSwapResult(
        '{"outcome":"refused","reason":"base-edited","detail":"edited","at":"2026-01-01T00:00:00.000Z"}',
        1,
      ),
    ).toEqual({ outcome: 'refused', reason: 'base-edited', detail: 'edited', at: '2026-01-01T00:00:00.000Z' });
    expect(parseSwapResult('{"outcome":"refused","reason":"made-up","detail":"x"}', 1)).toEqual({
      outcome: 'refused',
      detail: 'x',
    });
    expect(parseSwapResult('{"outcome":"ok","detail":"d","at":"not a time"}', 0)).toEqual({
      outcome: 'updated',
      detail: 'd',
    });
  });
});

describe('self-update', () => {
  const ask = (s: Setup, version = '0.5.0', digest = DIGEST) => s.updater.request(version, digest);

  it('verifies, pulls by digest and starts the helper', async () => {
    const s = setup();
    const reply = await ask(s);
    expect(reply.outcome).toBe('swapping');
    expect(s.cosignCalls).toHaveLength(1);
    expect(s.cosignCalls[0]).toContain(`${REPO}@${DIGEST}`);
    expect(s.cosignCalls[0]).toContain('https://token.actions.githubusercontent.com');
    expect(s.calls).toContainEqual(['pull', `${REPO}@${DIGEST}`]);
    const run = s.calls.find((c) => c[0] === 'run')!;
    expect(run).toContain('/var/run/docker.sock:/var/run/docker.sock');
    expect(run.slice(-3)).toEqual(['/app/dist/swap.js', 'abc123', `${REPO}@${DIGEST}`]);
    expect(s.updater.updating()).toBe(true);
  });

  it('says updates-off, and touches nothing', async () => {
    const s = setup({ env: { DEVAILOOP_RUNNER_UPDATES: 'OFF' } });
    expect((await ask(s)).outcome).toBe('updates-off');
    expect(s.calls).toEqual([]);
    expect(s.updater.updates()).toBe('off');
  });

  it.each([
    ['a dev build', { env: { DEVAILOOP_VERSION: 'dev' } }, 'not a published runner image'],
    [
      'another repository',
      {
        inspect: inspectOf({
          Config: { Image: 'evil/devailoop-runner:1', Labels: { 'com.docker.compose.project': 'p' } },
        }),
      },
      'not a published runner image',
    ],
    [
      'not Compose',
      { inspect: inspectOf({ Config: { Image: `${REPO}:0.4.0`, Labels: {} } }) },
      'not started by Docker Compose',
    ],
    ['a foreign DOCKER_HOST', { env: { DOCKER_HOST: 'tcp://x:2375' } }, 'DOCKER_HOST'],
    ['no socket mount', { inspect: inspectOf({ Mounts: [] }) }, 'mounted'],
  ] as const)('refuses %s', async (_name, options, reason) => {
    const s = setup(options);
    const reply = await ask(s);
    expect(reply.outcome).toBe('refused');
    expect(reply.detail).toContain(reason);
    expect(s.cosignCalls).toEqual([]);
    expect(s.updater.updating()).toBe(false);
  });

  it('refuses a bad digest or version', async () => {
    const s = setup();
    expect((await ask(s, '0.5.0', 'sha256:short')).outcome).toBe('refused');
    expect((await ask(s, 'latest')).outcome).toBe('refused');
  });

  it('is current on the digest it runs', async () => {
    const s = setup({ repoDigests: [`${REPO}@${DIGEST}`] });
    expect((await ask(s)).outcome).toBe('current');
    expect(s.cosignCalls).toEqual([]);
  });

  it('refuses while a helper exists', async () => {
    const s = setup({ helpers: 'h1 running\n' });
    expect(await ask(s)).toMatchObject({ outcome: 'refused', busy: true });
  });

  it('refuses with busy while work runs, and serves again', async () => {
    const s = setup({ busy: 'a session is running' });
    expect(await ask(s)).toMatchObject({ outcome: 'refused', busy: true, detail: 'a session is running' });
    expect(s.cosignCalls).toEqual([]);
    expect(s.updater.updating()).toBe(false);
  });

  it('fails closed when the signature does not verify', async () => {
    const s = setup({ cosign: async () => ({ code: 1, stdout: '', stderr: 'Error: no matching signatures\n' }) });
    const reply = await ask(s);
    expect(reply.outcome).toBe('signature-failed');
    expect(reply.detail).toContain('no matching signatures');
    expect(s.calls.some((c) => c[0] === 'pull')).toBe(false);
    expect(s.cosignCalls).toHaveLength(1);
    expect(s.updater.updating()).toBe(false);
  });

  it('falls back to the built-in root only when TUF cannot be fetched', async () => {
    const seen: string[][] = [];
    const s = setup({
      cosign: async (args) => {
        seen.push(args);
        return args.includes('--trusted-root')
          ? { code: 0, stdout: '', stderr: '' }
          : { code: 1, stdout: '', stderr: 'initializing TUF: tuf-repo-cdn.sigstore.dev: dial tcp: i/o timeout' };
      },
    });
    expect((await ask(s)).outcome).toBe('swapping');
    expect(seen).toHaveLength(2);
    expect(seen[1]).toContain('/app/sigstore/trusted_root.json');
  });

  it('does not fall back when the check against the online root fails', async () => {
    const seen: string[][] = [];
    const s = setup({
      cosign: async (args) => {
        seen.push(args);
        return { code: 1, stdout: '', stderr: 'Error: certificate has been revoked' };
      },
    });
    expect((await ask(s)).outcome).toBe('signature-failed');
    expect(seen).toHaveLength(1);
  });

  it('fails when the pull fails', async () => {
    const s = setup({ pullCode: 1 });
    expect(await ask(s)).toMatchObject({ outcome: 'failed' });
    expect(s.updater.updating()).toBe(false);
  });

  it('refuses a target older than itself, by its label', async () => {
    const s = setup({ label: '0.3.0' });
    const reply = await ask(s, '9.9.9');
    expect(reply.outcome).toBe('refused');
    expect(reply.detail).toContain('older');
    expect(s.calls.some((c) => c[0] === 'run')).toBe(false);
  });

  it('refuses an image with no label', async () => {
    expect((await ask(setup({ label: '' }))).outcome).toBe('refused');
  });

  it('serves again once a failed helper that left the old runner alive is read', async () => {
    const options = { helpers: '', logs: '' };
    const s = setup(options);
    expect((await ask(s)).outcome).toBe('swapping');
    expect(s.updater.updating()).toBe(true);
    options.helpers = 'h1 exited\n';
    options.logs = '{"outcome":"failed","detail":"inspect failed","restored":false}';
    expect(await s.updater.takeLastUpdate()).toMatchObject({ outcome: 'failed', detail: 'inspect failed' });
    expect(s.updater.updating()).toBe(false);
    // Told again, so that the worker's own `hello` and the runner monitor's do not take it from each other.
    expect(await s.updater.takeLastUpdate()).toMatchObject({ outcome: 'failed' });
    options.helpers = '';
    expect((await ask(s)).outcome).toBe('swapping');
  });

  it('fails when the helper cannot start', async () => {
    const s = setup({ runCode: 1 });
    expect(await ask(s)).toMatchObject({ outcome: 'failed' });
    expect(s.updater.updating()).toBe(false);
  });
});
