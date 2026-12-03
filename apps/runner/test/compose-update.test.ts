import { describe, expect, it } from 'vitest';
import { composeRevisionOf, withComposeRevision } from '@devailoop/runner-shared';
import {
  type CommandResult,
  type ComposeFs,
  type ComposeUpdateInput,
  type Run,
  foldersOf,
  isSplitLayout,
  readPaths,
  refusedChanges,
  runComposeUpdate,
} from '../src/compose-update';

const REPO = 'ghcr.io/acme/devailoop-runner';
const DIGEST = `sha256:${'c'.repeat(64)}`;
const OLD_DIGEST = `sha256:${'a'.repeat(64)}`;
const IMAGE = `${REPO}:0.5.0@${DIGEST}`;
const DIR = '/home/me/devailoop';
const BASE = `${DIR}/compose.yaml`;

const base = (image: string, note = '') =>
  withComposeRevision(`# a base\n${note}    image: ${image}\n    environment:\n      DEVAILOOP_COMPOSE_REVISION: ""\n`);
const PENDING = '    # DIGEST PENDING: 0.5.0 is not published yet.\n    # Pin it here.\n';
const oldBase = base(`${REPO}:0.4.0@${OLD_DIGEST}`);
const bundled = base(`${REPO}:0.5.0`, PENDING);

const input = (extra: Partial<ComposeUpdateInput> = {}): ComposeUpdateInput => ({
  project: 'devailoop-worker',
  workingDir: DIR,
  configFiles: [BASE, `${DIR}/compose.override.yaml`],
  environmentFiles: [],
  repository: REPO,
  digest: DIGEST,
  version: '0.5.0',
  ...extra,
});

const services = (runnerImage: string, extra: Record<string, unknown> = {}) => ({
  services: {
    runner: {
      image: runnerImage,
      volumes: [{ type: 'bind', source: '/var/run/docker.sock', target: '/var/run/docker.sock' }],
    },
    worker: { image: 'devailoop-worker', build: { context: DIR }, ...extra },
  },
});

interface Setup {
  upTimeouts: (number | undefined)[];
  files: Map<string, string>;
  compose: string[][];
  docker: string[][];
  run: (extra?: Partial<ComposeUpdateInput>) => ReturnType<typeof runComposeUpdate>;
}

function setup(
  options: {
    old?: string;
    version?: string;
    newConfig?: unknown;
    oldConfig?: unknown;
    upFails?: number | 'all';
    containers?: (up: number) => Record<string, string>;
    lock?: boolean;
  } = {},
): Setup {
  const files = new Map<string, string>([[BASE, options.old ?? oldBase]]);
  if (options.lock) files.set(`${BASE}.lock`, 'x');
  const compose: string[][] = [];
  const upTimeouts: (number | undefined)[] = [];
  const docker: string[][] = [];
  let ups = 0;
  const fs: ComposeFs = {
    read: (path) => {
      const text = files.get(path);
      if (text === undefined) throw new Error(`no such file ${path}`);
      return text;
    },
    exists: (path) => files.has(path),
    write: (path, text) => void files.set(path, text),
    copy: (from, to) => void files.set(to, files.get(from)!),
    rename: (from, to) => {
      files.set(to, files.get(from)!);
      files.delete(from);
    },
    remove: (path) => void files.delete(path),
    matchOwner: () => {},
    ageMs: (path) => (files.has(path) ? 0 : null),
    createExclusive: (path) => {
      if (files.has(path)) return false;
      files.set(path, '1');
      return true;
    },
  };
  const composeRun: Run = async (args, runOptions) => {
    compose.push(args);
    if (args.includes('up')) upTimeouts.push(runOptions?.timeoutMs);
    const out = (stdout: string): CommandResult => ({ code: 0, stdout, stderr: '' });
    if (args[0] === 'version') return out(options.version ?? '2.29.1\n');
    if (args.includes('config')) {
      const f = args[args.indexOf('-f') + 1]!;
      // the first -f is the base, or its staged copy
      return out(
        JSON.stringify(
          f.endsWith('.new')
            ? (options.newConfig ?? services(IMAGE))
            : (options.oldConfig ?? services(`${REPO}:0.4.0@${OLD_DIGEST}`)),
        ),
      );
    }
    if (args.includes('up')) {
      ups += 1;
      if (options.upFails === 'all' || options.upFails === ups) return { code: 1, stdout: '', stderr: 'boom\nmore' };
    }
    return out('');
  };
  const dockerRun: Run = async (args) => {
    docker.push(args);
    if (args[0] === 'ps') return { code: 0, stdout: 'r1 runner\nw1 worker\n', stderr: '' };
    const running = (options.containers?.(ups) ?? { r1: IMAGE, w1: 'devailoop-worker' })[args.at(-1)!];
    return { code: 0, stdout: `${running}|true|false|\n`, stderr: '' };
  };
  const run = (extra: Partial<ComposeUpdateInput> = {}) =>
    runComposeUpdate(
      {
        docker: dockerRun,
        compose: composeRun,
        bundledBase: () => bundled,
        fs,
        wait: async () => {},
        now: () => new Date(0),
      },
      input(extra),
      { limitMs: 60_000, totalMs: 90_000, runningMs: 2, pollMs: 1 },
    );
  return { files, compose, docker, run, upTimeouts };
}

describe('runComposeUpdate', () => {
  it('replaces the base with the release pinned to the verified image, keeps the previous one and brings the project up', async () => {
    const s = setup();
    const result = await s.run();
    expect(result).toMatchObject({ outcome: 'ok', at: '1970-01-01T00:00:00.000Z' });
    const written = s.files.get(BASE)!;
    expect(written).toContain(`image: ${IMAGE}`);
    expect(written).not.toContain('DIGEST PENDING');
    expect(written).toContain(`"${composeRevisionOf(written)}"`);
    expect(s.files.get(`${BASE}.previous`)).toBe(oldBase);
    expect(s.files.has(`${BASE}.new`)).toBe(false);
    expect(s.files.has(`${BASE}.lock`)).toBe(false);
    const up = s.compose.find((args) => args.includes('up'))!;
    expect(up).toEqual([
      '-p',
      'devailoop-worker',
      '--project-directory',
      DIR,
      '-f',
      BASE,
      '-f',
      `${DIR}/compose.override.yaml`,
      'up',
      '-d',
    ]);
  });

  it('keeps an extra -f file and passes --env-file', async () => {
    const s = setup();
    await s.run({
      configFiles: [BASE, `${DIR}/compose.override.yaml`, '/srv/extra.yaml'],
      environmentFiles: ['/srv/my.env'],
    });
    const up = s.compose.find((args) => args.includes('up'))!;
    expect(up).toContain('/srv/extra.yaml');
    expect(up.slice(4, 6)).toEqual(['--env-file', '/srv/my.env']);
  });

  it('refuses a base that was edited, changing nothing', async () => {
    const s = setup({ old: `${oldBase}# mine\n` });
    expect(await s.run()).toMatchObject({ outcome: 'refused', reason: 'base-edited' });
    expect(s.files.get(BASE)).toBe(`${oldBase}# mine\n`);
    expect(s.compose.some((args) => args.includes('up'))).toBe(false);
  });

  it('refuses a base that already pins a newer runner', async () => {
    const s = setup({ old: base(`${REPO}:0.6.0@${OLD_DIGEST}`) });
    expect(await s.run()).toMatchObject({ outcome: 'refused', reason: 'newer-pin' });
  });

  it('refuses a Windows project folder', async () => {
    const s = setup();
    expect(await s.run({ workingDir: 'C:\\devailoop', configFiles: ['C:\\devailoop\\compose.yaml'] })).toMatchObject({
      outcome: 'refused',
      reason: 'windows-host',
    });
  });

  it('refuses when the runner image would not be the verified one, for example through the override', async () => {
    const s = setup({ newConfig: services(`${REPO}:0.4.0@${OLD_DIGEST}`) });
    expect(await s.run()).toMatchObject({ outcome: 'refused', reason: 'refused-change' });
    expect(s.files.get(BASE)).toBe(oldBase);
  });

  it('refuses a new service, and changes nothing', async () => {
    const config = services(IMAGE);
    (config.services as Record<string, unknown>).extra = { image: 'x' };
    const s = setup({ newConfig: config });
    const result = await s.run();
    expect(result).toMatchObject({ outcome: 'refused', reason: 'refused-change' });
    expect(result.detail).toContain('adds the service extra');
    expect(s.files.get(BASE)).toBe(oldBase);
    expect(s.files.has(`${BASE}.new`)).toBe(false);
  });

  it('refuses a build context outside the mounted folders', async () => {
    const s = setup({ newConfig: services(IMAGE, { build: { context: '/elsewhere' } }) });
    expect(await s.run()).toMatchObject({ outcome: 'refused', reason: 'outside-folder' });
  });

  it('fails without changing anything when Compose is older than 2.24', async () => {
    const s = setup({ version: '2.20.3\n' });
    expect(await s.run()).toMatchObject({ outcome: 'failed' });
    expect(s.files.get(BASE)).toBe(oldBase);
  });

  it('does not run twice at once', async () => {
    const s = setup({ lock: true });
    const result = await s.run();
    expect(result).toMatchObject({ outcome: 'failed' });
    expect(result.detail).toContain('another compose update');
    expect(s.files.has(`${BASE}.lock`)).toBe(true);
  });

  it('puts the previous base back and brings the old project up again when up -d fails', async () => {
    const s = setup({ upFails: 1 });
    const result = await s.run();
    expect(result).toMatchObject({ outcome: 'failed', restored: true });
    expect(result.detail).toContain('boom');
    expect(s.files.get(BASE)).toBe(oldBase);
    expect(s.compose.filter((args) => args.includes('up'))).toHaveLength(2);
  });

  it('bounds the restore by what is left of the total time', async () => {
    const s = setup({ upFails: 1 });
    await s.run();
    // The forward phase gets its limit, the restore what is left of the total (a little under it, as time passes).
    expect(s.upTimeouts[0]).toBeLessThanOrEqual(60_000);
    expect(s.upTimeouts[1]).toBeGreaterThan(60_000);
    expect(s.upTimeouts[1]).toBeLessThanOrEqual(90_000);
  });

  it('puts the previous base back when the runner does not run the verified image', async () => {
    const s = setup({ containers: (ups) => ({ r1: ups >= 2 ? IMAGE : 'other', w1: 'devailoop-worker' }) });
    const result = await s.run();
    expect(result).toMatchObject({ outcome: 'failed', restored: true });
    expect(s.files.get(BASE)).toBe(oldBase);
  });

  it('says so when the previous base could not be brought up either', async () => {
    const s = setup({ upFails: 'all' });
    const result = await s.run();
    expect(result).toMatchObject({ outcome: 'failed', restored: false });
    expect(result.detail).toContain('could not be put back');
    expect(s.files.get(BASE)).toBe(oldBase);
  });

  it('still runs up -d when the file already carries the release', async () => {
    const s = setup({ old: base(IMAGE) });
    expect(await s.run()).toMatchObject({ outcome: 'ok' });
    expect(s.files.has(`${BASE}.previous`)).toBe(false);
    expect(s.compose.some((args) => args.includes('up'))).toBe(true);
  });
});

describe('refusedChanges', () => {
  const before = { services: { a: { image: 'x', volumes: [{ type: 'bind', source: '/s' }], cap_add: ['A'] } } };
  it('allows what the old file already had', () => {
    expect(refusedChanges(before, structuredClone(before))).toEqual([]);
  });
  it.each([
    ['privileged', { a: { image: 'x', privileged: true } }],
    ['cap_add', { a: { image: 'x', cap_add: ['A', 'SYS_ADMIN'] } }],
    ['devices', { a: { image: 'x', devices: ['/dev/kvm'] } }],
    ['a host bind mount', { a: { image: 'x', volumes: [{ type: 'bind', source: '/etc' }] } }],
    ['host network', { a: { image: 'x', network_mode: 'host' } }],
    ['host pid', { a: { image: 'x', pid: 'host' } }],
  ])('refuses %s', (_name, services) => {
    expect(refusedChanges(before, { services })).not.toEqual([]);
  });
  it('allows a named volume and a bridge network', () => {
    expect(
      refusedChanges(before, {
        services: {
          a: {
            image: 'x',
            volumes: [
              { type: 'bind', source: '/s' },
              { type: 'volume', source: 'data' },
            ],
            network_mode: 'bridge',
          },
        },
      }),
    ).toEqual([]);
  });
});

describe('layout helpers', () => {
  it('tells a compose.yaml install from the single file', () => {
    expect(isSplitLayout(['/a/compose.yaml', '/a/compose.override.yaml'])).toBe(true);
    expect(isSplitLayout(['/a/docker-compose.worker.yml'])).toBe(false);
    expect(isSplitLayout(['C:\\a\\compose.yaml'])).toBe(true);
  });
  it('mounts each folder once, and none inside another', () => {
    expect(
      foldersOf({
        workingDir: DIR,
        configFiles: [BASE, `${DIR}/sub/x.yaml`, '/srv/extra.yaml'],
        environmentFiles: ['/srv/my.env'],
      }),
    ).toEqual([DIR, '/srv']);
  });
  it('lists build contexts and env files, relative ones from the project folder', () => {
    expect(
      readPaths({ services: { a: { build: { context: '.' }, env_file: [{ path: 'worker.env' }, '/x/.env'] } } }, DIR),
    ).toEqual([DIR, `${DIR}/worker.env`, '/x/.env']);
  });
});
