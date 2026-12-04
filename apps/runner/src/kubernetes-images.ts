import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AGENT_BASE_IMAGE,
  ENVIRONMENT_BUILD_TIME_LIMIT_MS,
  environmentImageTag,
  environmentRepository,
  isEnvironmentImageOf,
} from '@devailoop/runner-shared';
import {
  AGENT_BASE_CONTEXT,
  RECIPE_LABEL,
  SDK_VERSION_LABEL,
  agentBaseDockerfile,
  agentBaseRecipe,
  type EnsureBaseImageInput,
} from './agent-base';
import type { BuildContext } from './backend';
import { BASE_CONTEXT_NAME, ENVIRONMENT_LABEL, INSTANCE_LABEL, OWNER_LABEL } from './docker-args';
import { isOwnedBy } from './images';
import type { BuildImageReply, EnsureBaseImageReply, PruneImagesReply, SandboxCheckReply } from './protocol';
import type { Manifest, RegistryClient } from './registry';
import { SCREENSHOT_REPOSITORY, screenshotCopyTag, splitScreenshotImage } from './screenshot';

/** The tag devailoop-agent-base is used by: the image the runner's last good build of it made. */
export const CURRENT_BASE_TAG = 'current';

const isCandidateTag = (tag: string) => tag.startsWith('candidate-');
const ENVIRONMENT_REPOSITORY = /^devailoop-env-([1-9][0-9]*)$/;
/** The label of the registry copy of the screenshot image: the digest at ghcr.io that was verified and copied. */
export const SCREENSHOT_SOURCE_LABEL = 'devailoop.screenshot.source';
export const SCREENSHOT_IMAGE_LABEL = 'devailoop.screenshot.image';

/**
 * The `buildctl build` arguments for one build. The Dockerfile is read from `dockerfileDir` (buildctl cannot take
 * it on stdin) and `contextDir` is what its COPY sees: an empty directory for an Environment, so it cannot read a
 * file of the runner's. No build argument, secret, SSH agent or `--allow` is ever offered, so nothing the Dockerfile
 * says can add one. `FROM devailoop-agent-base` is a named context, pinned to the registry digest in `base`.
 */
export function buildctlArgs(input: {
  address: string;
  dockerfileDir: string;
  contextDir: string;
  base?: string;
  labels: Record<string, string>;
  /** The image's name in the registry, tag included. */
  name: string;
  insecure: boolean;
}): string[] {
  return [
    '--addr',
    input.address,
    'build',
    '--frontend',
    'dockerfile.v0',
    '--progress',
    'plain',
    '--local',
    `dockerfile=${input.dockerfileDir}`,
    '--local',
    `context=${input.contextDir}`,
    '--opt',
    'filename=Dockerfile',
    ...(input.base ? ['--opt', `context:${BASE_CONTEXT_NAME}=docker-image://${input.base}`] : []),
    ...Object.entries(input.labels).flatMap(([key, value]) => ['--opt', `label:${key}=${value}`]),
    '--output',
    `type=image,name=${input.name},push=true,oci-mediatypes=true${input.insecure ? ',registry.insecure=true' : ''}`,
  ];
}

export interface KubernetesImagesOptions {
  registry: RegistryClient;
  /** `host[:port]` of the registry, as an image name starts with it. */
  host: string;
  /** The path under it that is this instance's, without slashes at the ends; may be empty. */
  path: string;
  /** The registry speaks plain HTTP (a local one): BuildKit is told to push to it so. */
  insecure?: boolean;
  /** Where BuildKit listens, such as `tcp://devailoop-buildkitd:1234`. */
  buildkitAddress: string;
  /** Names the runner on what it pushes, so another runner's images are never pruned. */
  owner: string;
  /** The instance the runner is bound to, read when it is needed: it is known only after `bind-instance`. */
  instance?: () => string | undefined;
  /** What the builder pod may take, only to say so when a build runs out of it. */
  memoryLimit: string;
  buildTimeLimitMs?: number;
  agentBaseDir?: string;
  /**
   * Runs `buildctl` with `env` as its environment; its credentials (DOCKER_CONFIG) are the runner's, never a session pod's.
   * `env.DOCKER_CONFIG` is a private, writable copy of the runner's.
   */
  runBuildctl?: (args: string[], env: NodeJS.ProcessEnv) => ChildProcess;
  /** The sandbox check in a pod from this image (by registry reference). */
  checkSandbox: (image: string) => Promise<SandboxCheckReply>;
  /** The images the runner's pods run now, as their specs name them (digest or tag references). */
  imagesInUse: () => Promise<string[]>;
  /** The screenshot image the runner is set to use (`screenshotImageOf`), so that its copy is the one pruning keeps. */
  screenshotReference?: () => string | null;
  /** Checks the signature of the screenshot image before it is copied: the digest it is on, or why it is not good. Not checked when absent. */
  verifyScreenshotImage?: (image: string) => Promise<{ digest: string } | { problem: string }>;
  log?: (line: string) => void;
}

/** The parts of a ContainerBackend that deal with images, for a backend that builds with BuildKit and keeps them in a registry. */
export interface KubernetesImages {
  /** The full registry reference of an image of the runner's (`devailoop-env-3:<hash>`), pinned to its digest; null when it is gone. */
  reference(image: string): Promise<string | null>;
  environmentImageProblem(image: string, projectId: number, project: string): Promise<string | null>;
  buildEnvironmentImage(
    input: { projectId: number; dockerfile: string },
    context: BuildContext,
  ): Promise<BuildImageReply | null>;
  ensureAgentBase(input: EnsureBaseImageInput, context: BuildContext): Promise<EnsureBaseImageReply | null>;
  /** The digest of the agent-base in use, or null. */
  baseImageId(): Promise<string | null>;
  pruneEnvironmentImages(keep: Record<string, string[]>): Promise<PruneImagesReply>;
  /** Tags of builds that a stopped runner left; only when no build can be under way. */
  removeLeftoverCandidates(): Promise<number>;
  /** The instances other than `instance` that have images under this registry path (by their instance label). */
  otherInstances(instance: string): Promise<string[]>;
  /**
   * The copy of a screenshot image in the registry (by digest), made first when there is none: verified, then built into the
   * registry by BuildKit. `onPulling` is called when a copy is needed. The copy is the runner's, so it goes on when `signal`
   * aborts: only the wait ends.
   */
  screenshotImage(
    reference: string,
    onPulling: () => void,
    signal: AbortSignal,
  ): Promise<{ reference: string; pulledMs: number | null } | { problem: string }>;
}

export function createKubernetesImages(options: KubernetesImagesOptions): KubernetesImages {
  const { registry } = options;
  const log = options.log ?? (() => {});
  const timeLimit = options.buildTimeLimitMs ?? ENVIRONMENT_BUILD_TIME_LIMIT_MS;
  const run =
    options.runBuildctl ??
    ((args: string[], env: NodeJS.ProcessEnv) => spawn('buildctl', args, { stdio: ['ignore', 'pipe', 'pipe'], env }));
  const repositoryOf = (name: string) => (options.path ? `${options.path}/${name}` : name);
  const referenceOf = (name: string, tagOrDigest: string) =>
    `${options.host}/${repositoryOf(name)}${tagOrDigest.startsWith('sha256:') ? '@' : ':'}${tagOrDigest}`;
  const baseRepository = repositoryOf(AGENT_BASE_IMAGE);
  const memoryReason = `The build ran out of memory at the builder's limit of ${options.memoryLimit}. The memory limit of the BuildKit Deployment raises it.`;

  // One build at a time: the builder has the limits of a single pod, and a base build must not change under an Environment build.
  let queue: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(work: () => Promise<T>): Promise<T> => {
    const result = queue.then(work);
    queue = result.catch(() => {});
    return result;
  };

  /**
   * A private, writable copy of the runner's registry login for one build. The login is mounted read-only (a Secret) and
   * buildctl writes beside it (BuildKit's `.token_seed`), so buildctl gets a directory of its own, made afresh so that a
   * rotated Secret is used by the next build. Only `config.json` is copied. The copy is credentials: the caller removes it.
   */
  async function privateDockerConfig(say: (text: string) => void) {
    const dir = await mkdtemp(join(tmpdir(), 'devailoop-docker-config-'));
    const source = process.env.DOCKER_CONFIG;
    let login = false;
    if (source) {
      try {
        await copyFile(join(source, 'config.json'), join(dir, 'config.json'));
        login = true;
      } catch {
        // No login file: the build pushes anonymously, and the log below says so.
      }
    }
    log(login ? 'buildctl runs with the registry login' : 'buildctl runs without a registry login (anonymous)');
    if (!login) say('No registry login (DOCKER_CONFIG/config.json) was found: pushing anonymously.\n');
    return dir;
  }

  /** Runs one build with `buildctl`, streaming its log; killed on the time limit or when the worker goes away. */
  async function runBuild(args: string[], { say, signal }: BuildContext) {
    const configDir = await privateDockerConfig(say);
    try {
      return await runBuildIn(args, { say, signal }, { ...process.env, DOCKER_CONFIG: configDir });
    } finally {
      await rm(configDir, { recursive: true, force: true });
    }
  }

  function runBuildIn(args: string[], { say, signal }: BuildContext, env: NodeJS.ProcessEnv) {
    return new Promise<{ code: number | null; timedOut: boolean; gone: boolean; killed: boolean }>((resolve) => {
      const child = run(args, env);
      let timedOut = false;
      let gone = false;
      let tail = '';
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, timeLimit);
      const onAbort = () => {
        gone = true;
        child.kill('SIGKILL');
      };
      signal.addEventListener('abort', onAbort);
      if (signal.aborted) onAbort();
      const forward = (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        tail = (tail + text).slice(-4000);
        say(text);
      };
      child.stdout?.on('data', forward);
      child.stderr?.on('data', forward);
      child.on('error', (error) => say(`buildctl could not be started: ${error.message}\n`));
      child.on('close', (code) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        // A RUN step killed for memory ends with 137 (SIGKILL) in BuildKit's log; the builder itself, with no connection.
        resolve({ code, timedOut, gone, killed: /exit code: 137|signal: killed|out of memory/i.test(tail) });
      });
    });
  }

  const failure = (built: { code: number | null; timedOut: boolean; killed: boolean }, say: (text: string) => void) => {
    if (built.timedOut)
      return {
        built: false,
        reason: `The build took longer than ${Math.round(timeLimit / 60_000)} minutes and was stopped.`,
      } as const;
    if (built.killed) {
      say(`${memoryReason}\n`);
      return { built: false, reason: memoryReason } as const;
    }
    return {
      built: false,
      reason: `buildctl build failed${built.code === null ? '' : ` (exit code ${built.code})`}. The log shows why.`,
    } as const;
  };

  /** Builds into a candidate tag. Resolves with its manifest, or why not (null when the worker went away). */
  async function build(
    dockerfile: string,
    contextDir: string | null,
    repositoryName: string,
    labels: Record<string, string>,
    base: string | undefined,
    context: BuildContext,
  ): Promise<{ manifest: Manifest; candidate: string } | BuildImageReply | null> {
    const scratch = await mkdtemp(join(tmpdir(), 'devailoop-build-'));
    const candidate = `candidate-${randomBytes(6).toString('hex')}`;
    try {
      await writeFile(join(scratch, 'Dockerfile'), dockerfile, { mode: 0o600 });
      const empty = join(scratch, 'context');
      await mkdir(empty);
      const built = await runBuild(
        buildctlArgs({
          address: options.buildkitAddress,
          dockerfileDir: scratch,
          contextDir: contextDir ?? empty,
          base,
          labels: {
            ...labels,
            [OWNER_LABEL]: options.owner,
            ...(options.instance?.() ? { [INSTANCE_LABEL]: options.instance() } : {}),
          },
          name: referenceOf(repositoryName, candidate),
          insecure: options.insecure ?? false,
        }),
        context,
      );
      if (built.gone) return null;
      if (built.code !== 0) return failure(built, context.say);
      const manifest = await registry.manifest(repositoryOf(repositoryName), candidate);
      if (!manifest) return { built: false, reason: 'The build ended, but its image is not in the registry.' };
      return { manifest, candidate };
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }

  async function sandboxProblem(repositoryName: string, manifest: Manifest, say: (text: string) => void) {
    say("\nChecking that the Agent's sandbox works in the new image...\n");
    let check: SandboxCheckReply;
    try {
      check = await options.checkSandbox(referenceOf(repositoryName, manifest.digest));
    } catch (error) {
      check = { available: false, reason: (error as Error).message };
    }
    if (check.available) {
      say('The sandbox check passed.\n');
      return null;
    }
    say(`The sandbox check failed: ${check.reason}\n`);
    return `The image built, but the Agent's sandbox cannot work in it. ${check.reason}`;
  }

  async function ownLabels(repository: string, manifest: Manifest) {
    return registry.labels(repository, manifest).catch(() => ({}) as Record<string, string>);
  }

  // The copies of the screenshot image under way, by tag. They belong to the runner, not to the request that began one.
  const screenshotCopies = new Map<string, Promise<{ reference: string } | { problem: string }>>();
  const screenshotRepository = repositoryOf(SCREENSHOT_REPOSITORY);

  /** Verifies the screenshot image and has BuildKit copy it, by the signed digest, into the registry under `tag`. */
  const copyScreenshot = (reference: string, tag: string) =>
    exclusive(async (): Promise<{ reference: string } | { problem: string }> => {
      const { name, pinned } = splitScreenshotImage(reference);
      const verified = await options.verifyScreenshotImage?.(name);
      if (verified && 'problem' in verified) return verified;
      // The digest the signature is on, not the tag again: the tag may have moved since it was checked.
      if (verified && pinned && verified.digest !== pinned)
        return { problem: `${name} is pinned to ${pinned}, but the signature is on ${verified.digest}` };
      const source = verified?.digest ?? pinned;
      const from = source ? `${name.replace(/:[^:/]+$/, '')}@${source}` : name;
      log(`copying ${from} into the registry as ${SCREENSHOT_REPOSITORY}:${tag}`);
      const made = await build(
        `FROM ${from}\n`,
        null,
        SCREENSHOT_REPOSITORY,
        { [SCREENSHOT_IMAGE_LABEL]: name, ...(source ? { [SCREENSHOT_SOURCE_LABEL]: source } : {}) },
        undefined,
        { say: (text) => log(text.trim()), signal: new AbortController().signal },
      );
      if (made === null) return { problem: 'the copy of the screenshot image was cut off' };
      if (!('manifest' in made))
        return { problem: 'reason' in made ? made.reason : 'the screenshot image could not be copied' };
      await registry.tag(screenshotRepository, tag, made.manifest);
      const copy = referenceOf(SCREENSHOT_REPOSITORY, made.manifest.digest);
      log(`${from} is ${copy} in the registry`);
      return { reference: copy };
    }).catch((error: Error) => ({ problem: `the screenshot image could not be copied: ${error.message}` }));

  async function currentBase() {
    return registry.manifest(baseRepository, CURRENT_BASE_TAG);
  }

  return {
    async reference(image) {
      const [repository, given, ...rest] = image.split(':');
      // The bare name is what sessions without an Environment run: the current agent-base.
      const tag = given ?? (repository === AGENT_BASE_IMAGE ? CURRENT_BASE_TAG : undefined);
      if (rest.length > 0 || !repository || !tag) return null;
      const name =
        repository === AGENT_BASE_IMAGE ? repository : ENVIRONMENT_REPOSITORY.test(repository) ? repository : null;
      if (!name) return null;
      const manifest = await registry.manifest(repositoryOf(name), tag);
      return manifest ? referenceOf(name, manifest.digest) : null;
    },

    async environmentImageProblem(image, projectId, project) {
      const [repository, tag] = image.split(':');
      const manifest =
        repository && tag ? await registry.manifest(repositoryOf(repository), tag).catch(() => null) : null;
      if (!manifest) return `the image ${image} is not in the registry`;
      const labels = await ownLabels(repositoryOf(repository!), manifest);
      if (labels[ENVIRONMENT_LABEL] !== String(projectId))
        return `the image ${image} was not built by the runner for ${project}`;
      const builtIn = labels[INSTANCE_LABEL];
      if (options.instance?.() && builtIn && builtIn !== options.instance())
        return `the image ${image} was built for another DevAILoop instance`;
      return null;
    },

    buildEnvironmentImage: ({ projectId, dockerfile }, context) =>
      exclusive(async () => {
        const { say, signal } = context;
        const hash = createHash('sha256').update(dockerfile, 'utf8').digest('hex').slice(0, 12);
        const image = environmentImageTag(projectId, hash);
        const name = environmentRepository(projectId);
        say('Looking for devailoop-agent-base in the registry...\n');
        const base = await currentBase().catch((error: Error) => ({ problem: error.message }));
        if (base === null || 'problem' in base) {
          const reason =
            base === null
              ? `${AGENT_BASE_IMAGE} is not in the registry, so nothing can be built on it yet.`
              : `The registry could not be read: ${base.problem}`;
          say(`${reason}\n`);
          return { built: false, reason };
        }
        if (signal.aborted) return null;
        log(`building ${image} for Project ${projectId}`);
        const made = await build(
          dockerfile,
          null,
          name,
          { [ENVIRONMENT_LABEL]: String(projectId) },
          referenceOf(AGENT_BASE_IMAGE, base.digest),
          context,
        );
        if (made === null) return null;
        if (!('manifest' in made)) return made;
        const problem = await sandboxProblem(name, made.manifest, say);
        if (problem) return { built: false, reason: problem };
        await registry.tag(repositoryOf(name), hash, made.manifest);
        say(`Tagged ${image}.\n`);
        return { built: true, image, baseImageId: base.digest };
      }),

    ensureAgentBase: (input, context) =>
      exclusive(async () => {
        const { say, signal } = context;
        const dir = options.agentBaseDir ?? AGENT_BASE_CONTEXT;
        const dockerfile = agentBaseDockerfile(input);
        const recipe = agentBaseRecipe(dockerfile, dir);
        if (signal.aborted) return null;
        // Read now, every time: the image may have been removed or replaced since the last request.
        const current = await currentBase().catch(() => null);
        if (current && (await ownLabels(baseRepository, current))[RECIPE_LABEL] === recipe)
          return { built: true, image: AGENT_BASE_IMAGE, skipped: true };

        say(`Building ${AGENT_BASE_IMAGE} with Claude Code ${input.sdkVersion}...\n`);
        const made = await build(
          dockerfile,
          dir,
          AGENT_BASE_IMAGE,
          { [SDK_VERSION_LABEL]: input.sdkVersion, [RECIPE_LABEL]: recipe },
          undefined,
          context,
        );
        if (made === null) return null;
        if (!('manifest' in made)) return made.built ? { built: false, reason: 'no image was made' } : made;
        const problem = await sandboxProblem(AGENT_BASE_IMAGE, made.manifest, say);
        if (problem) return { built: false, reason: problem };
        await registry.tag(baseRepository, `recipe-${recipe.slice(0, 12)}`, made.manifest);
        await registry.tag(baseRepository, CURRENT_BASE_TAG, made.manifest);
        say(`Tagged ${AGENT_BASE_IMAGE}.\n`);
        return { built: true, image: AGENT_BASE_IMAGE, skipped: false };
      }),

    baseImageId: async () => (await currentBase().catch(() => null))?.digest ?? null,

    async screenshotImage(reference, onPulling, signal) {
      const { name, pinned } = splitScreenshotImage(reference);
      const tag = screenshotCopyTag(reference);
      let existing: Manifest | null;
      try {
        existing = await registry.manifest(screenshotRepository, tag);
      } catch (error) {
        return { problem: `The registry could not be read: ${(error as Error).message}` };
      }
      if (existing) {
        const labels = await ownLabels(screenshotRepository, existing);
        // The runner's own copy, and the pinned one when the image is pinned: a tag another made is not to be run.
        if (
          isOwnedBy(labels[OWNER_LABEL] ?? '', options.owner) &&
          // The image the copy was made from must be the one the runner is set to use now.
          labels[SCREENSHOT_IMAGE_LABEL] === name &&
          (!pinned || labels[SCREENSHOT_SOURCE_LABEL] === pinned)
        )
          return { reference: referenceOf(SCREENSHOT_REPOSITORY, existing.digest), pulledMs: null };
      }
      const started = Date.now();
      onPulling();
      let copy = screenshotCopies.get(tag);
      if (!copy) {
        copy = copyScreenshot(reference, tag).finally(() => void screenshotCopies.delete(tag));
        screenshotCopies.set(tag, copy);
      }
      const shared = copy;
      const done = await new Promise<{ reference: string } | { problem: string } | 'stopped'>((resolve) => {
        const stop = () => resolve('stopped');
        if (signal.aborted) return stop();
        signal.addEventListener('abort', stop, { once: true });
        void shared.then(resolve).finally(() => signal.removeEventListener('abort', stop));
      });
      if (done === 'stopped')
        return { problem: 'The wait for the screenshot tool was given up; its image is still being copied.' };
      return 'problem' in done ? done : { reference: done.reference, pulledMs: Date.now() - started };
    },

    async otherInstances(instance) {
      const found = new Set<string>();
      const prefix = repositoryOf('');
      for (const repository of (await registry.repositories().catch(() => null)) ?? []) {
        if (!repository.startsWith(prefix)) continue;
        const name = repository.slice(prefix.length);
        if (name !== AGENT_BASE_IMAGE && !ENVIRONMENT_REPOSITORY.test(name)) continue;
        for (const tag of await registry.tags(repository).catch(() => [])) {
          const manifest = await registry.manifest(repository, tag).catch(() => null);
          if (!manifest) continue;
          const label = (await ownLabels(repository, manifest))[INSTANCE_LABEL];
          if (label && label !== instance) found.add(label);
        }
      }
      return [...found];
    },

    async pruneEnvironmentImages(keep) {
      const kept = new Set(
        Object.entries(keep).flatMap(([project, images]) =>
          images.filter((image) => isEnvironmentImageOf(Number(project), image)),
        ),
      );
      // Listed before the pods: an image whose pod starts in between is then still in the list of what is used.
      const listed = await registry.repositories();
      const prefix = repositoryOf('');
      const repositories = (listed ?? []).filter((repository) => {
        if (!repository.startsWith(prefix)) return false;
        const name = repository.slice(prefix.length);
        return name === AGENT_BASE_IMAGE || name === SCREENSHOT_REPOSITORY || ENVIRONMENT_REPOSITORY.test(name);
      });
      const screenshotReference = options.screenshotReference?.();
      const screenshotKept = screenshotReference ? screenshotCopyTag(screenshotReference) : null;
      if (listed === null) log('the registry does not list its repositories, so no Environment image is pruned');
      const inUse = (await options.imagesInUse()).join('\n');
      const removed: string[] = [];
      let unsupported = false;
      for (const repository of repositories) {
        const name = repository.slice(prefix.length);
        const byDigest = new Map<string, { tags: string[]; keep: boolean; own: boolean }>();
        for (const tag of await registry.tags(repository)) {
          const manifest = await registry.manifest(repository, tag);
          if (!manifest) continue;
          const entry = byDigest.get(manifest.digest) ?? {
            tags: [],
            keep: false,
            own: isOwnedBy((await ownLabels(repository, manifest))[OWNER_LABEL] ?? '', options.owner),
          };
          entry.tags.push(tag);
          const keep =
            name === AGENT_BASE_IMAGE
              ? tag === CURRENT_BASE_TAG
              : name === SCREENSHOT_REPOSITORY
                ? tag === screenshotKept
                : kept.has(`${name}:${tag}`);
          if (keep) entry.keep = true;
          byDigest.set(manifest.digest, entry);
        }
        for (const [digest, entry] of byDigest) {
          // A digest with only candidate tags is a build under way; one with a real tag too is a finished build.
          if (entry.keep || entry.tags.every(isCandidateTag) || !entry.own || inUse.includes(digest)) continue;
          if (entry.tags.some((tag) => inUse.includes(`${repository}:${tag}`))) continue;
          if (unsupported) continue;
          if ((await registry.remove(repository, digest)) === 'unsupported') {
            unsupported = true;
            log(
              `the registry does not allow deleting images, so nothing is pruned (docs/kubernetes-worker.md, "Pruning images"); ${repository}@${digest} was left`,
            );
            continue;
          }
          removed.push(...entry.tags.map((tag) => `${name}:${tag}`));
        }
      }
      if (removed.length > 0) log(`removed ${removed.length} image(s) from the registry: ${removed.join(', ')}`);
      return { removed };
    },

    async removeLeftoverCandidates() {
      let removed = 0;
      const prefix = repositoryOf('');
      for (const repository of (await registry.repositories()) ?? []) {
        if (!repository.startsWith(prefix)) continue;
        const name = repository.slice(prefix.length);
        if (name !== AGENT_BASE_IMAGE && name !== SCREENSHOT_REPOSITORY && !ENVIRONMENT_REPOSITORY.test(name)) continue;
        const tags = await registry.tags(repository);
        const digests = new Map<string, string[]>();
        for (const tag of tags) {
          const manifest = await registry.manifest(repository, tag);
          if (manifest) digests.set(manifest.digest, [...(digests.get(manifest.digest) ?? []), tag]);
        }
        for (const [digest, named] of digests) {
          // A digest a real tag names is that tag's image; deleting it would delete that too.
          if (!named.every(isCandidateTag)) continue;
          if ((await registry.remove(repository, digest)) === 'removed') removed++;
        }
      }
      return removed;
    },
  };
}
