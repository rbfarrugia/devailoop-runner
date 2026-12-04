import { EventEmitter } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChildProcess } from 'node:child_process';
import { agentBaseDockerfile, agentBaseRecipe } from '../src/agent-base';
import { buildctlArgs, createKubernetesImages, type KubernetesImagesOptions } from '../src/kubernetes-images';
import { createRegistryClient, digestOf, type Manifest, type RegistryClient } from '../src/registry';

const integrity = { 'linux-x64': `sha512-${'A'.repeat(86)}==`, 'linux-arm64': `sha512-${'B'.repeat(86)}==` };
const sdk = { sdkVersion: '1.2.3', integrity };

/** A registry in memory: manifests by repository and tag, each with the labels of its image. */
function fakeRegistry(options: { deletable?: boolean } = {}) {
  const repos = new Map<string, Map<string, { manifest: Manifest; labels: Record<string, string> }>>();
  const removed: string[] = [];
  let counter = 0;
  const put = (repository: string, tag: string, labels: Record<string, string>, of?: Manifest) => {
    const manifest = of ?? {
      body: Buffer.from(`{"n":${counter++}}`),
      mediaType: 'application/vnd.oci.image.manifest.v1+json',
      digest: '',
    };
    manifest.digest = digestOf(manifest.body);
    const tags = repos.get(repository) ?? new Map();
    tags.set(tag, { manifest, labels });
    repos.set(repository, tags);
    return manifest;
  };
  const client: RegistryClient = {
    async manifest(repository, reference) {
      const tags = repos.get(repository);
      if (reference.startsWith('sha256:'))
        return [...(tags?.values() ?? [])].find((entry) => entry.manifest.digest === reference)?.manifest ?? null;
      return tags?.get(reference)?.manifest ?? null;
    },
    async labels(repository, manifest) {
      return (
        [...(repos.get(repository)?.values() ?? [])].find((e) => e.manifest.digest === manifest.digest)?.labels ?? {}
      );
    },
    async tags(repository) {
      return [...(repos.get(repository)?.keys() ?? [])];
    },
    async tag(repository, reference, manifest) {
      const source = [...(repos.get(repository)?.values() ?? [])].find((e) => e.manifest.digest === manifest.digest);
      put(repository, reference, source?.labels ?? {}, manifest);
    },
    async remove(repository, digest) {
      if (options.deletable === false) return 'unsupported';
      const tags = repos.get(repository)!;
      for (const [tag, entry] of [...tags]) if (entry.manifest.digest === digest) tags.delete(tag);
      removed.push(`${repository}@${digest}`);
      return 'removed';
    },
    async repositories() {
      return [...repos.keys()];
    },
  };
  return { client, repos, put, removed };
}

/** A buildctl that pushes the image named in its arguments, as BuildKit would, and says what it was given. */
function fakeBuildctl(
  registry: ReturnType<typeof fakeRegistry>,
  outcome: { code: number; text?: string } = { code: 0 },
) {
  const calls: string[][] = [];
  /** The DOCKER_CONFIG directory each build was given, and the config.json in it as buildctl would have read it. */
  const configs: { dir: string | undefined; json: string | null; writable: boolean }[] = [];
  const run = (args: string[], env: NodeJS.ProcessEnv = {}) => {
    calls.push(args);
    const file = join(env.DOCKER_CONFIG ?? '/nonexistent', 'config.json');
    configs.push({
      dir: env.DOCKER_CONFIG,
      json: existsSync(file) ? readFileSync(file, 'utf8') : null,
      writable: env.DOCKER_CONFIG !== undefined && existsSync(env.DOCKER_CONFIG),
    });
    const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill(): void };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => {
      child.stdout.emit('data', Buffer.from(outcome.text ?? '#1 DONE\n'));
      if (outcome.code === 0) {
        const name = /name=([^,]+)/.exec(args[args.indexOf('--output') + 1]!)![1]!;
        const [reference, tag] =
          name.split(':').length > 2
            ? [name.slice(0, name.lastIndexOf(':')), name.slice(name.lastIndexOf(':') + 1)]
            : name.split(':');
        const labels = Object.fromEntries(
          args.flatMap((a, i) =>
            a.startsWith('label:')
              ? [a.slice(6).split(/=(.*)/s).slice(0, 2)]
              : args[i - 1] === '--opt' && a.startsWith('label:')
                ? []
                : [],
          ),
        );
        registry.put(reference!.slice(reference!.indexOf('/') + 1), tag!, labels as Record<string, string>);
      }
      child.emit('close', outcome.code);
    });
    return child as unknown as ChildProcess;
  };
  return { run, calls, configs };
}

describe('buildctl arguments', () => {
  const args = buildctlArgs({
    address: 'tcp://b:1234',
    dockerfileDir: '/d',
    contextDir: '/c',
    base: 'reg/p/devailoop-agent-base@sha256:abc',
    labels: { 'devailoop.environment': '3' },
    name: 'reg/p/devailoop-env-3:candidate-x',
    insecure: true,
  });
  it('pins the base, labels the image and pushes it', () => {
    expect(args).toContain('context:devailoop-agent-base=docker-image://reg/p/devailoop-agent-base@sha256:abc');
    expect(args).toContain('label:devailoop.environment=3');
    expect(args.at(-1)).toBe(
      'type=image,name=reg/p/devailoop-env-3:candidate-x,push=true,oci-mediatypes=true,registry.insecure=true',
    );
  });
  it('offers no build argument, secret, SSH agent or privilege', () => {
    const text = args.join(' ');
    expect(text).not.toMatch(/build-arg|--secret|--ssh|allow|entitlement/);
  });
});

describe('the registry login of buildctl', () => {
  let agentBaseDir: string;
  let mounted: string;
  const original = process.env.DOCKER_CONFIG;
  beforeEach(async () => {
    agentBaseDir = (await mkdtemp(join(tmpdir(), 'k8s-base-'))) + '/';
    await writeFile(join(agentBaseDir, 'devailoop-display'), '#!/bin/sh\n');
    mounted = await mkdtemp(join(tmpdir(), 'k8s-docker-config-'));
  });
  afterEach(async () => {
    if (original === undefined) delete process.env.DOCKER_CONFIG;
    else process.env.DOCKER_CONFIG = original;
    await rm(agentBaseDir, { recursive: true, force: true });
    await rm(mounted, { recursive: true, force: true });
  });

  const build = async (outcome?: { code: number }) => {
    const reg = fakeRegistry();
    const buildctl = fakeBuildctl(reg, outcome);
    const logs: string[] = [];
    const images = createKubernetesImages({
      registry: reg.client,
      host: 'reg:5000',
      path: 'dl/inst',
      buildkitAddress: 'tcp://buildkitd:1234',
      owner: 'owner-1',
      memoryLimit: '8g',
      agentBaseDir,
      runBuildctl: buildctl.run,
      checkSandbox: async () => ({ available: true }),
      imagesInUse: async () => [],
      log: (line) => logs.push(line),
    });
    const said: string[] = [];
    await images.ensureAgentBase(sdk, { say: (text) => void said.push(text), signal: new AbortController().signal });
    return { buildctl, logs, said };
  };

  it('gives buildctl a private copy of the mounted login, not the mount, and removes it afterwards', async () => {
    await writeFile(join(mounted, 'config.json'), '{"auths":{"reg:5000":{"auth":"dTpw"}}}');
    process.env.DOCKER_CONFIG = mounted;
    const t = await build();
    const [config] = t.buildctl.configs;
    expect(config!.dir).not.toBe(mounted);
    expect(config!.json).toBe('{"auths":{"reg:5000":{"auth":"dTpw"}}}');
    expect(process.env.DOCKER_CONFIG).toBe(mounted);
    expect(existsSync(config!.dir!)).toBe(false);
    expect(t.logs.join('\n')).toContain('with the registry login');
  });

  it('uses the login as it is at each build, so a rotated Secret is picked up', async () => {
    process.env.DOCKER_CONFIG = mounted;
    await writeFile(join(mounted, 'config.json'), '{"v":1}');
    const first = await build();
    await writeFile(join(mounted, 'config.json'), '{"v":2}');
    const second = await build();
    expect(first.buildctl.configs[0]!.json).toBe('{"v":1}');
    expect(second.buildctl.configs[0]!.json).toBe('{"v":2}');
  });

  it('builds anonymously, and says so, when there is no login file', async () => {
    process.env.DOCKER_CONFIG = mounted;
    const t = await build();
    expect(t.buildctl.configs[0]!.json).toBeNull();
    expect(t.buildctl.configs[0]!.writable).toBe(true);
    expect(t.said.join('')).toContain('pushing anonymously');
    delete process.env.DOCKER_CONFIG;
    expect((await build()).buildctl.configs[0]!.json).toBeNull();
  });

  it('removes the copy when the build fails', async () => {
    await writeFile(join(mounted, 'config.json'), '{}');
    process.env.DOCKER_CONFIG = mounted;
    const t = await build({ code: 1 });
    expect(existsSync(t.buildctl.configs[0]!.dir!)).toBe(false);
  });
});

describe('images in a registry', () => {
  let agentBaseDir: string;
  beforeEach(async () => {
    agentBaseDir = (await mkdtemp(join(tmpdir(), 'k8s-base-'))) + '/';
    await writeFile(join(agentBaseDir, 'devailoop-display'), '#!/bin/sh\n');
  });
  afterEach(() => rm(agentBaseDir, { recursive: true, force: true }));

  const setup = (
    reg = fakeRegistry(),
    outcome?: { code: number; text?: string },
    extra: Partial<KubernetesImagesOptions> = {},
  ) => {
    const buildctl = fakeBuildctl(reg, outcome);
    const logs: string[] = [];
    const checked: string[] = [];
    const images = createKubernetesImages({
      registry: reg.client,
      host: 'reg:5000',
      path: 'dl/inst',
      insecure: true,
      buildkitAddress: 'tcp://buildkitd:1234',
      owner: 'owner-1',
      memoryLimit: '8g',
      agentBaseDir,
      runBuildctl: buildctl.run,
      checkSandbox: async (image) => (checked.push(image), { available: true }),
      imagesInUse: async () => [],
      log: (line) => logs.push(line),
      ...extra,
    });
    const said: string[] = [];
    const context = { say: (text: string) => void said.push(text), signal: new AbortController().signal };
    return { reg, buildctl, images, said, context, checked, logs };
  };

  it('builds agent-base once for a recipe, and again for a new SDK version', async () => {
    const t = setup();
    const first = await t.images.ensureAgentBase(sdk, t.context);
    expect(first).toEqual({ built: true, image: 'devailoop-agent-base', skipped: false });
    const digest = await t.images.baseImageId();
    expect(digest).toMatch(/^sha256:/);
    expect(t.checked).toEqual([`reg:5000/dl/inst/devailoop-agent-base@${digest}`]);
    expect(await t.images.ensureAgentBase(sdk, t.context)).toEqual({
      built: true,
      image: 'devailoop-agent-base',
      skipped: true,
    });
    expect(t.buildctl.calls).toHaveLength(1);
    await t.images.ensureAgentBase({ ...sdk, sdkVersion: '1.2.4' }, t.context);
    expect(t.buildctl.calls).toHaveLength(2);
    expect(await t.images.baseImageId()).not.toBe(digest);
    const recipe = agentBaseRecipe(agentBaseDockerfile(sdk), agentBaseDir);
    expect(recipe).toMatch(/^[0-9a-f]{64}$/);
  });

  it('builds an Environment on the digest of agent-base, checks it and tags it by its Dockerfile', async () => {
    const t = setup();
    expect(
      await t.images.buildEnvironmentImage({ projectId: 3, dockerfile: 'FROM devailoop-agent-base\n' }, t.context),
    ).toMatchObject({
      built: false,
    });
    await t.images.ensureAgentBase(sdk, t.context);
    const base = (await t.images.baseImageId())!;
    const reply = await t.images.buildEnvironmentImage(
      { projectId: 3, dockerfile: 'FROM devailoop-agent-base\n' },
      t.context,
    );
    expect(reply).toMatchObject({ built: true, baseImageId: base });
    const image = (reply as { image: string }).image;
    expect(image).toMatch(/^devailoop-env-3:[0-9a-f]{12}$/);
    const args = t.buildctl.calls.at(-1)!.join(' ');
    expect(args).toContain(`docker-image://reg:5000/dl/inst/devailoop-agent-base@${base}`);
    expect(args).toContain('label:devailoop.owner=owner-1');
    expect(await t.images.reference(image)).toMatch(/^reg:5000\/dl\/inst\/devailoop-env-3@sha256:/);
    expect(await t.images.environmentImageProblem(image, 3, 'P')).toBeNull();
    expect(await t.images.environmentImageProblem(image, 4, 'P')).toMatch(/not built by the runner/);
    expect(await t.images.environmentImageProblem('devailoop-env-3:ffffffffffff', 3, 'P')).toMatch(
      /not in the registry/,
    );
  });

  describe('the screenshot image', () => {
    const upstream = 'ghcr.io/acme/devailoop-screenshot:1.2.3';
    const signed = `sha256:${'a'.repeat(64)}`;
    const verified = () => ({ verifyScreenshotImage: async () => ({ digest: signed }) });
    const never = new AbortController().signal;

    it('copies it into the registry once, verified, by the digest the signature is on', async () => {
      const t = setup(undefined, undefined, verified());
      const pulling = [] as number[];
      const first = await t.images.screenshotImage(upstream, () => pulling.push(1), never);
      expect(first).toMatchObject({
        reference: expect.stringMatching(/^reg:5000\/dl\/inst\/devailoop-screenshot@sha256:/),
      });
      expect(pulling).toHaveLength(1);
      const args = t.buildctl.calls.at(-1)!;
      expect(args).toContain(`label:devailoop.screenshot.source=${signed}`);
      expect(args).toContain('label:devailoop.owner=owner-1');
      expect(args.at(-1)).toMatch(/name=reg:5000\/dl\/inst\/devailoop-screenshot:candidate-/);
      expect(t.logs.join('\n')).toContain(`copying ghcr.io/acme/devailoop-screenshot@${signed}`);
      expect(await t.reg.client.manifest('dl/inst/devailoop-screenshot', '1.2.3')).not.toBeNull();
      const again = await t.images.screenshotImage(upstream, () => pulling.push(1), never);
      expect(again).toMatchObject({ reference: (first as { reference: string }).reference, pulledMs: null });
      expect(pulling).toHaveLength(1);
      expect(t.buildctl.calls).toHaveLength(1);
    });

    it('copies it again when the image the runner is set to use is from another owner at the same version', async () => {
      const t = setup(undefined, undefined, verified());
      await t.images.screenshotImage(upstream, () => {}, never);
      const other = 'ghcr.io/other/devailoop-screenshot:1.2.3';
      await t.images.screenshotImage(other, () => {}, never);
      expect(t.buildctl.calls).toHaveLength(2);
      expect(t.buildctl.calls.at(-1)).toContain(`label:devailoop.screenshot.image=${other}`);
      await t.images.screenshotImage(other, () => {}, never);
      expect(t.buildctl.calls).toHaveLength(2);
    });

    it('says why when the signature is not good, and tries again the next time', async () => {
      let good = false;
      const t = setup(undefined, undefined, {
        verifyScreenshotImage: async () => (good ? { digest: signed } : { problem: 'no good' }),
      });
      expect(await t.images.screenshotImage(upstream, () => {}, never)).toEqual({ problem: 'no good' });
      expect(t.buildctl.calls).toHaveLength(0);
      good = true;
      expect(await t.images.screenshotImage(upstream, () => {}, never)).toMatchObject({ pulledMs: expect.any(Number) });
    });

    it('copies a pinned image again when the copy is of another digest, and refuses a mismatch', async () => {
      const t = setup(undefined, undefined, verified());
      await t.images.screenshotImage(upstream, () => {}, never);
      const other = `sha256:${'b'.repeat(64)}`;
      expect(await t.images.screenshotImage(`${upstream}@${other}`, () => {}, never)).toEqual({
        problem: `${upstream} is pinned to ${other}, but the signature is on ${signed}`,
      });
      const pinned = `${upstream}@${signed}`;
      await t.images.screenshotImage(pinned, () => {}, never);
      expect(t.buildctl.calls).toHaveLength(2);
      expect(await t.reg.client.tags('dl/inst/devailoop-screenshot')).toContain(`pinned-${'a'.repeat(12)}`);
      await t.images.screenshotImage(pinned, () => {}, never);
      expect(t.buildctl.calls).toHaveLength(2);
    });

    it('does not run a tag another runner made', async () => {
      const t = setup(undefined, undefined, verified());
      t.reg.put('dl/inst/devailoop-screenshot', '1.2.3', { 'devailoop.owner': 'someone-else' });
      await t.images.screenshotImage(upstream, () => {}, never);
      expect(t.buildctl.calls).toHaveLength(1);
    });

    it('goes on with the copy when the wait is given up, and the next request finds it', async () => {
      const t = setup(undefined, undefined, verified());
      const controller = new AbortController();
      const waiting = t.images.screenshotImage(upstream, () => {}, controller.signal);
      controller.abort();
      expect(await waiting).toMatchObject({ problem: expect.stringContaining('given up') });
      await vi.waitFor(async () =>
        expect(await t.reg.client.manifest('dl/inst/devailoop-screenshot', '1.2.3')).not.toBeNull(),
      );
      expect(await t.images.screenshotImage(upstream, () => {}, never)).toMatchObject({ pulledMs: null });
      expect(t.buildctl.calls).toHaveLength(1);
    });

    it('is shared by requests that arrive during the copy', async () => {
      const t = setup(undefined, undefined, verified());
      const [a, b] = await Promise.all([
        t.images.screenshotImage(upstream, () => {}, never),
        t.images.screenshotImage(upstream, () => {}, never),
      ]);
      expect(a).toMatchObject({ reference: (b as { reference: string }).reference });
      expect(t.buildctl.calls).toHaveLength(1);
    });

    it('keeps the copy it is set to use when pruning, and removes its own older ones', async () => {
      const t = setup(undefined, undefined, { ...verified(), screenshotReference: () => upstream });
      await t.images.screenshotImage(upstream, () => {}, never);
      await t.images.screenshotImage('ghcr.io/acme/devailoop-screenshot:1.2.2', () => {}, never);
      t.reg.put('dl/inst/devailoop-screenshot', 'candidate-x', { 'devailoop.owner': 'owner-1' });
      expect(await t.images.pruneEnvironmentImages({})).toMatchObject({
        removed: expect.arrayContaining(['devailoop-screenshot:1.2.2']),
      });
      const left = await t.reg.client.tags('dl/inst/devailoop-screenshot');
      expect(left).toEqual(expect.arrayContaining(['1.2.3', 'candidate-x']));
      expect(left).not.toContain('1.2.2');
    });
  });

  it('labels what it builds with the bound instance and finds the images of another one', async () => {
    let bound: string | undefined;
    const t = setup(undefined, undefined, { instance: () => bound });
    bound = 'instance-a';
    await t.images.ensureAgentBase(sdk, t.context);
    expect(t.buildctl.calls.at(-1)!.join(' ')).toContain('label:devailoop.instance=instance-a');
    await t.images.buildEnvironmentImage({ projectId: 3, dockerfile: 'FROM devailoop-agent-base\n' }, t.context);
    expect(await t.images.otherInstances('instance-a')).toEqual([]);
    expect(await t.images.otherInstances('instance-b')).toEqual(['instance-a']);
    // The image of another instance is refused for a Project, too.
    bound = 'instance-b';
    expect(
      await t.images.environmentImageProblem(
        `devailoop-env-3:${(await t.reg.client.tags('dl/inst/devailoop-env-3')).find((tag) => !tag.startsWith('candidate'))}`,
        3,
        'P',
      ),
    ).toMatch(/another DevAILoop instance/);
  });

  it('leaves the image alone when the sandbox check fails', async () => {
    const t = setup(undefined, undefined, { checkSandbox: async () => ({ available: false, reason: 'no bwrap' }) });
    const reply = await t.images.ensureAgentBase(sdk, t.context);
    expect(reply).toMatchObject({ built: false, reason: expect.stringContaining('no bwrap') });
    expect(await t.images.baseImageId()).toBeNull();
  });

  it('says why a build failed, naming memory when a step was killed', async () => {
    const t = setup(undefined, { code: 1, text: 'process did not complete successfully: exit code: 137\n' });
    expect(await t.images.ensureAgentBase(sdk, t.context)).toMatchObject({
      built: false,
      reason: expect.stringContaining('ran out of memory'),
    });
    const plain = setup(undefined, { code: 1 });
    expect(await plain.images.ensureAgentBase(sdk, plain.context)).toMatchObject({
      built: false,
      reason: expect.stringContaining('exit code 1'),
    });
  });

  it('prunes old Environment and agent-base images, never a kept, current or used one', async () => {
    const t = setup(undefined, undefined, { imagesInUse: async () => [] });
    const { reg } = t;
    const owned = { 'devailoop.owner': 'owner-1' };
    const repo = 'dl/inst/devailoop-env-3';
    reg.put(repo, 'aaaaaaaaaaaa', owned);
    reg.put(repo, 'bbbbbbbbbbbb', owned);
    reg.put(repo, 'cccccccccccc', owned);
    reg.put(repo, 'candidate-1', owned);
    reg.put(repo, 'dddddddddddd', { 'devailoop.owner': 'someone-else' });
    reg.put('dl/inst/devailoop-env-4', 'eeeeeeeeeeee', owned);
    reg.put('other/devailoop-env-5', 'ffffffffffff', owned);
    reg.put('dl/inst/devailoop-agent-base', 'old', owned);
    reg.put('dl/inst/devailoop-agent-base', 'current', owned);
    const used = (await reg.client.manifest(repo, 'cccccccccccc'))!.digest;
    const pruner = setup(reg, undefined, { imagesInUse: async () => [`reg:5000/${repo}@${used}`] });
    const result = await pruner.images.pruneEnvironmentImages({ '3': ['devailoop-env-3:aaaaaaaaaaaa'] });
    expect(result.removed.sort()).toEqual([
      'devailoop-agent-base:old',
      'devailoop-env-3:bbbbbbbbbbbb',
      'devailoop-env-4:eeeeeeeeeeee',
    ]);
    expect(await reg.client.tags(repo)).toEqual(['aaaaaaaaaaaa', 'cccccccccccc', 'candidate-1', 'dddddddddddd']);
    expect(await reg.client.tags('other/devailoop-env-5')).toEqual(['ffffffffffff']);
  });

  it('prunes the old images of real builds, which each left a candidate tag', async () => {
    const t = setup();
    const df = (n: number) => `FROM devailoop-agent-base\nRUN echo ${n}\n`;
    await t.images.ensureAgentBase(sdk, t.context);
    const first = (await t.images.buildEnvironmentImage({ projectId: 3, dockerfile: df(1) }, t.context)) as {
      image: string;
    };
    await t.images.ensureAgentBase({ ...sdk, sdkVersion: '1.2.4' }, t.context);
    const second = (await t.images.buildEnvironmentImage({ projectId: 3, dockerfile: df(2) }, t.context)) as {
      image: string;
    };
    const result = await t.images.pruneEnvironmentImages({ '3': [second.image] });
    expect(result.removed).toContain(first.image);
    expect(result.removed.some((name) => name.startsWith('devailoop-agent-base:recipe-'))).toBe(true);
    expect(await t.images.reference(second.image)).not.toBeNull();
    expect(await t.images.reference(first.image)).toBeNull();
    expect(await t.images.baseImageId()).not.toBeNull();
  });

  it('resolves the bare agent-base name to its current image', async () => {
    const t = setup();
    expect(await t.images.reference('devailoop-agent-base')).toBeNull();
    await t.images.ensureAgentBase(sdk, t.context);
    expect(await t.images.reference('devailoop-agent-base')).toMatch(
      /^reg:5000\/dl\/inst\/devailoop-agent-base@sha256:/,
    );
  });

  it('says so when the registry does not allow deleting', async () => {
    const reg = fakeRegistry({ deletable: false });
    reg.put('dl/inst/devailoop-env-3', 'aaaaaaaaaaaa', { 'devailoop.owner': 'owner-1' });
    const t = setup(reg);
    expect(await t.images.pruneEnvironmentImages({})).toEqual({ removed: [] });
    expect(t.logs.join('\n')).toMatch(/does not allow deleting/);
  });

  it('removes only candidates no real tag shares', async () => {
    const t = setup();
    const manifest = t.reg.put('dl/inst/devailoop-env-3', 'aaaaaaaaaaaa', {});
    t.reg.put('dl/inst/devailoop-env-3', 'candidate-1', {}, manifest);
    t.reg.put('dl/inst/devailoop-env-3', 'candidate-2', {});
    expect(await t.images.removeLeftoverCandidates()).toBe(1);
    expect(await t.reg.client.tags('dl/inst/devailoop-env-3')).toEqual(['aaaaaaaaaaaa', 'candidate-1']);
  });
});

describe('the registry client', () => {
  it('answers a token challenge and then lists tags, following the next link', async () => {
    const seen: string[] = [];
    const client = createRegistryClient({
      host: 'r:5000',
      insecure: true,
      auth: { username: 'u', password: 'p' },
      fetch: async (url, init) => {
        seen.push(`${init?.method ?? 'GET'} ${url}`);
        if (url.startsWith('http://auth/')) return Response.json({ token: 'T' });
        const headers = init?.headers as Record<string, string> | undefined;
        if (headers?.authorization !== 'Bearer T')
          return new Response('', {
            status: 401,
            headers: {
              'www-authenticate': 'Bearer realm="http://auth/token",service="reg",scope="repository:a/b:pull"',
            },
          });
        const path = new URL(url).pathname;
        const second = url.includes('last=');
        if (path === '/v2/a/b/tags/list')
          return second
            ? Response.json({ tags: ['y'] })
            : new Response(JSON.stringify({ tags: ['x'] }), {
                headers: { link: '</v2/a/b/tags/list?n=1000&last=x>; rel="next"' },
              });
        if (path === '/v2/_catalog')
          return second
            ? Response.json({ repositories: ['r2'] })
            : new Response(JSON.stringify({ repositories: ['r1'] }), {
                headers: { link: '<http://r:5000/v2/_catalog?n=1000&last=r1>; rel="next"' },
              });
        return new Response('', { status: 404 });
      },
    });
    expect(await client.tags('a/b')).toEqual(['x', 'y']);
    expect(await client.repositories()).toEqual(['r1', 'r2']);
  });

  it('works out a digest from the bytes and tells deleting is not allowed', async () => {
    const body = JSON.stringify({ schemaVersion: 2 });
    const client = createRegistryClient({
      host: 'r',
      fetch: async (url, init) =>
        init?.method === 'DELETE'
          ? new Response('', { status: 405 })
          : url.endsWith('/missing')
            ? new Response('', { status: 404 })
            : new Response(body, { headers: { 'content-type': 'application/vnd.oci.image.manifest.v1+json' } }),
    });
    expect((await client.manifest('a', 'latest'))?.digest).toBe(digestOf(Buffer.from(body)));
    expect(await client.manifest('a', 'missing')).toBeNull();
    expect(await client.remove('a', `sha256:${'0'.repeat(64)}`)).toBe('unsupported');
  });
});
