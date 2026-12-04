import { type AddressInfo, type Server } from 'node:net';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { screenshotInContainer } from '../src/client';
import { type Docker, createRunner } from '../src/docker-backend';
import {
  screenshotCopyTag,
  screenshotImageOf,
  screenshotProblem,
  screenshotResults,
  screenshotRunArgs,
  ownerOfRunnerImage,
  verifyScreenshotImage,
} from '../src/screenshot';

let server: Server | undefined;
afterEach(() => server?.close());

const png = Buffer.from('png').toString('base64');
const IMAGE = 'ghcr.io/owner/devailoop-screenshot:0.5.0';

describe('the screenshot image', () => {
  it('is named by the runner’s own version and owner, never by the worker', () => {
    expect(screenshotImageOf({ DEVAILOOP_VERSION: '0.5.0', DEVAILOOP_IMAGE_OWNER: 'Owner' })).toEqual({ image: IMAGE });
    expect(screenshotImageOf({ DEVAILOOP_VERSION: 'dev' })).toHaveProperty('problem');
    expect(screenshotImageOf({ DEVAILOOP_SCREENSHOT_IMAGE: 'evil.example/x:1.0.0' })).toHaveProperty('problem');
    expect(screenshotImageOf({ DEVAILOOP_SCREENSHOT_IMAGE: IMAGE })).toEqual({ image: IMAGE });
  });

  it('runs with no network, no capability and a read-only root, the HTML on stdin only', () => {
    const args = screenshotRunArgs(IMAGE, 'n').join(' ');
    expect(args).toContain('--network none');
    expect(args).toContain('--cap-drop ALL');
    expect(args).toContain('--read-only');
    expect(args.endsWith(IMAGE)).toBe(true);
  });

  it('is checked for its signature against the owner’s images.yml, and the digest it is on is given', async () => {
    const calls: string[][] = [];
    const bad = await verifyScreenshotImage(
      async (args) => (calls.push(args), { code: 1, stdout: '', stderr: 'no matching signatures' }),
      '/root.json',
      IMAGE,
    );
    expect(bad).toEqual({ problem: expect.stringContaining('no matching signatures') });
    expect(calls[0]).toContain(IMAGE);
    expect(calls[0]!.join(' ')).toContain('images\\.yml');
    const digest = `sha256:${'a'.repeat(64)}`;
    const good = JSON.stringify([{ critical: { image: { 'docker-manifest-digest': digest } } }]);
    expect(await verifyScreenshotImage(async () => ({ code: 0, stdout: good, stderr: '' }), '/r', IMAGE)).toEqual({
      digest,
    });
    expect(
      await verifyScreenshotImage(async () => ({ code: 0, stdout: '[]', stderr: '' }), '/r', IMAGE),
    ).toHaveProperty('problem');
  });

  it('takes the owner from the runner’s own image', () => {
    expect(ownerOfRunnerImage('ghcr.io/acme/devailoop-runner:0.5.0@sha256:' + 'b'.repeat(64))).toBe('acme');
    expect(ownerOfRunnerImage('example.com/acme/devailoop-runner:0.5.0')).toBeNull();
    expect(screenshotImageOf({ DEVAILOOP_VERSION: '0.5.0', DEVAILOOP_IMAGE_OWNER: 'other' }, 'acme')).toEqual({
      image: 'ghcr.io/acme/devailoop-screenshot:0.5.0',
    });
  });
});

describe('screenshot requests and results', () => {
  it('refuses no variants, too many, or HTML that is not text', () => {
    expect(screenshotProblem({ variants: [] })).not.toBeNull();
    expect(screenshotProblem({ variants: Array(5).fill({ html: 'x' }) })).not.toBeNull();
    expect(screenshotProblem({ variants: [{ html: 3 }] })).not.toBeNull();
    expect(screenshotProblem({ variants: [{ html: '<p>x</p>' }] })).toBeNull();
  });

  it('reads the container’s lines, and fails a variant with no valid line', () => {
    const out = [
      `{"index":0,"png":"${png}"}`,
      '{"index":1,"error":"took longer than 15 seconds"}',
      'a warning',
      '{"index":9,"png":"x"}',
    ].join('\n');
    expect(screenshotResults(out, 3)).toEqual([
      { png },
      { error: 'took longer than 15 seconds' },
      { error: 'the screenshot tool gave no result for it' },
    ]);
  });
});

/** A Docker whose image is missing until it is pulled, and whose screenshot container answers `output`. */
function fakeDocker(output: string, pulls: string[], hold?: Promise<void>): Docker {
  let present = false;
  return {
    spawn() {
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
      });
      setTimeout(() => {
        child.stdout.write(output);
        child.emit('close', 0);
      }, 5);
      return child as never;
    },
    async exec(args) {
      if (args[0] === 'image')
        return present ? { code: 0, stdout: 'id', stderr: '' } : { code: 1, stdout: '', stderr: 'none' };
      if (args[0] === 'pull') {
        pulls.push(args[1]!);
        await hold;
        present = true;
      }
      return { code: 0, stdout: '', stderr: '' };
    },
  };
}

async function listen(docker: Docker): Promise<string> {
  server = createRunner({
    docker,
    image: 'base',
    dataVolume: 'vol',
    log: () => {},
    env: { DEVAILOOP_SCREENSHOT_IMAGE: IMAGE },
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return `127.0.0.1:${(server!.address() as AddressInfo).port}`;
}

describe('screenshot through the runner', () => {
  it('pulls the image on first use, says so, then does not pull again', async () => {
    const pulls: string[] = [];
    const address = await listen(fakeDocker(`{"index":0,"png":"${png}"}\n`, pulls));
    let pulling = 0;
    const first = await screenshotInContainer(address, [{ html: '<p>x</p>' }], { onPulling: () => void pulling++ });
    expect(first).toMatchObject({ ok: true, results: [{ png }] });
    expect(pulling).toBe(1);
    expect(first.ok && first.pulledMs).not.toBeNull();
    const second = await screenshotInContainer(address, [{ html: '<p>x</p>' }], { onPulling: () => void pulling++ });
    expect(second).toMatchObject({ ok: true, pulledMs: null });
    expect(pulling).toBe(1);
    expect(pulls).toEqual([IMAGE]);
  });

  it('lets the pull finish when the worker stops waiting, so the next request has the image', async () => {
    const pulls: string[] = [];
    let release!: () => void;
    const hold = new Promise<void>((resolve) => (release = resolve));
    const address = await listen(fakeDocker(`{"index":0,"png":"${png}"}\n`, pulls, hold));
    const stop = new AbortController();
    const waiting = screenshotInContainer(address, [{ html: 'x' }], {
      onPulling: () => stop.abort(),
      signal: stop.signal,
    });
    expect(await waiting).toMatchObject({ ok: false });
    release();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const next = await screenshotInContainer(address, [{ html: 'x' }]);
    expect(next).toMatchObject({ ok: true, pulledMs: null });
    expect(pulls).toHaveLength(1);
  });

  it('says why when the image cannot be pulled', async () => {
    const docker: Docker = {
      spawn: () => {
        throw new Error('not started');
      },
      exec: async (args) =>
        args[0] === 'pull' ? { code: 1, stdout: '', stderr: 'denied' } : { code: 1, stdout: '', stderr: 'none' },
    };
    const address = await listen(docker);
    const reply = await screenshotInContainer(address, [{ html: 'x' }]);
    expect(reply).toMatchObject({ ok: false, reason: expect.stringContaining('could not be pulled: denied') });
  });
});

const DIGEST = `sha256:${'a'.repeat(64)}`;

/** A fake Docker that records its `exec` calls, with a container that prints `output` and then stays open when `hang`. */
function recordingDocker(output: string, options: { hang?: boolean; own?: string; tagPresent?: boolean } = {}) {
  const calls: string[][] = [];
  let present = false;
  const docker: Docker = {
    spawn(args) {
      calls.push(['spawn', ...args]);
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
      });
      setTimeout(() => {
        child.stdout.write(output);
        if (!options.hang) child.emit('close', 0);
      }, 5);
      return child as never;
    },
    async exec(args) {
      calls.push(args);
      if (args[0] === 'container') return { code: 0, stdout: `${options.own ?? ''}\n`, stderr: '' };
      // An image the tag names (but no digest) may be on the runner already, whatever it is.
      if (args[0] === 'image' && options.tagPresent && !args.at(-1)!.includes('@'))
        return { code: 0, stdout: 'other', stderr: '' };
      if (args[0] === 'image')
        return present ? { code: 0, stdout: 'id', stderr: '' } : { code: 1, stdout: '', stderr: '' };
      if (args[0] === 'tag') present = true;
      if (args[0] === 'pull') present = true;
      return { code: 0, stdout: '', stderr: '' };
    },
  };
  return { docker, calls };
}

async function listenWith(docker: Docker, extra: Partial<Parameters<typeof createRunner>[0]>): Promise<string> {
  server = createRunner({ docker, image: 'base', dataVolume: 'vol', log: () => {}, ...extra });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return `127.0.0.1:${(server!.address() as AddressInfo).port}`;
}

describe('the screenshot image’s owner, signature and digest', () => {
  it('pulls the owner of the runner’s own image, by the digest that was verified, and tags it', async () => {
    const { docker, calls } = recordingDocker(`{"index":0,"png":"${png}"}\n`, {
      own: 'ghcr.io/acme/devailoop-runner:0.5.0@sha256:' + 'c'.repeat(64),
    });
    const verified: string[] = [];
    const address = await listenWith(docker, {
      self: 'runner-id',
      env: { DEVAILOOP_VERSION: '0.5.0', DEVAILOOP_IMAGE_OWNER: 'someone-else' },
      verifyImage: async (image) => (verified.push(image), { digest: DIGEST }),
    });
    expect(await screenshotInContainer(address, [{ html: 'x' }])).toMatchObject({ ok: true });
    const image = 'ghcr.io/acme/devailoop-screenshot:0.5.0';
    expect(verified).toEqual([image]);
    expect(calls).toContainEqual(['pull', `ghcr.io/acme/devailoop-screenshot@${DIGEST}`]);
    expect(calls).toContainEqual(['tag', `ghcr.io/acme/devailoop-screenshot@${DIGEST}`, image]);
    expect(calls).not.toContainEqual(['pull', image]);
  });

  it('does not pull when the signature is refused', async () => {
    const { docker, calls } = recordingDocker('');
    const address = await listenWith(docker, {
      env: { DEVAILOOP_SCREENSHOT_IMAGE: IMAGE },
      verifyImage: async () => ({ problem: 'no matching signatures' }),
    });
    expect(await screenshotInContainer(address, [{ html: 'x' }])).toEqual({
      ok: false,
      reason: 'no matching signatures',
    });
    expect(calls.some((c) => c[0] === 'pull')).toBe(false);
  });
});

describe('an image pinned by digest', () => {
  const pinned = `${IMAGE}@${DIGEST}`;
  const run = (verifiedDigest: string) => {
    const made = recordingDocker(`{"index":0,"png":"${png}"}\n`);
    return listenWith(made.docker, {
      env: { DEVAILOOP_SCREENSHOT_IMAGE: pinned },
      verifyImage: async () => ({ digest: verifiedDigest }),
    }).then((address) => ({ address, calls: made.calls }));
  };

  it('is pulled by the digest and tagged and run without it when the signature is on the same digest', async () => {
    const { address, calls } = await run(DIGEST);
    expect(await screenshotInContainer(address, [{ html: 'x' }])).toMatchObject({ ok: true });
    expect(calls).toContainEqual(['pull', `ghcr.io/owner/devailoop-screenshot@${DIGEST}`]);
    expect(calls).toContainEqual(['tag', `ghcr.io/owner/devailoop-screenshot@${DIGEST}`, IMAGE]);
  });

  it('is verified and pulled when another image already carries the tag, and that one is not run', async () => {
    const made = recordingDocker(`{"index":0,"png":"${png}"}\n`, { tagPresent: true });
    const address = await listenWith(made.docker, {
      env: { DEVAILOOP_SCREENSHOT_IMAGE: pinned },
      verifyImage: async () => ({ digest: DIGEST }),
    });
    expect(await screenshotInContainer(address, [{ html: 'x' }])).toMatchObject({ ok: true });
    const byDigest = `ghcr.io/owner/devailoop-screenshot@${DIGEST}`;
    expect(made.calls).toContainEqual(['pull', byDigest]);
    const spawned = made.calls.find((c) => c[0] === 'spawn')!;
    expect(spawned).toContain(byDigest);
    expect(spawned).not.toContain(IMAGE);
  });

  it('is not pulled when the signature is on another digest', async () => {
    const { address, calls } = await run(`sha256:${'b'.repeat(64)}`);
    const reply = await screenshotInContainer(address, [{ html: 'x' }]);
    expect(reply).toMatchObject({ ok: false, reason: expect.stringContaining('is pinned to') });
    expect(calls.some((c) => c[0] === 'pull')).toBe(false);
  });
});

describe('a screenshot container that does not finish', () => {
  const removed = (calls: string[][]) =>
    calls.filter((c) => c[0] === 'rm' && c[1] === '--force' && c[2]?.startsWith('devailoop-screenshot-'));

  it('keeps the screenshots already taken when the time limit is reached, and removes the container', async () => {
    const { docker, calls } = recordingDocker(`{"index":0,"png":"${png}"}\n{"index":1,"pn`, { hang: true });
    const address = await listenWith(docker, { env: { DEVAILOOP_SCREENSHOT_IMAGE: IMAGE }, screenshotLimitMs: 100 });
    const reply = await screenshotInContainer(address, [{ html: 'a' }, { html: 'b' }, { html: 'c' }]);
    expect(reply).toMatchObject({
      ok: true,
      results: [
        { png },
        { error: expect.stringContaining('took too long') },
        { error: expect.stringContaining('took too long') },
      ],
    });
    expect(removed(calls)).toHaveLength(1);
  });

  it('keeps the screenshots already taken when the output cap is reached', async () => {
    const big = `{"index":0,"png":"${png}"}\n${'x'.repeat(41 * 1024 * 1024)}`;
    const { docker, calls } = recordingDocker(big, { hang: true });
    const address = await listenWith(docker, { env: { DEVAILOOP_SCREENSHOT_IMAGE: IMAGE } });
    const reply = await screenshotInContainer(address, [{ html: 'a' }, { html: 'b' }]);
    expect(reply).toMatchObject({ ok: true, results: [{ png }, { error: expect.stringContaining('too large') }] });
    expect(removed(calls)).toHaveLength(1);
  });

  it('removes the container when the worker stops waiting', async () => {
    const { docker, calls } = recordingDocker('', { hang: true });
    const address = await listenWith(docker, { env: { DEVAILOOP_SCREENSHOT_IMAGE: IMAGE } });
    const stop = new AbortController();
    const waiting = screenshotInContainer(address, [{ html: 'a' }], { signal: stop.signal });
    await new Promise((resolve) => setTimeout(resolve, 100));
    stop.abort();
    expect(await waiting).toMatchObject({ ok: false });
    await vi.waitFor(() => expect(removed(calls)).toHaveLength(1));
  });
});

describe('the tag of the registry copy', () => {
  it('is the version, or the start of the digest the image is pinned to', () => {
    expect(screenshotCopyTag('ghcr.io/acme/devailoop-screenshot:1.2.3')).toBe('1.2.3');
    expect(screenshotCopyTag(`ghcr.io/acme/devailoop-screenshot:1.2.3@sha256:${'ab'.repeat(32)}`)).toBe(
      `pinned-${'ab'.repeat(6)}`,
    );
  });
});
