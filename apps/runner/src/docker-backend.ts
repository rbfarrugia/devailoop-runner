import { createHash, randomBytes } from 'node:crypto';
import {
  AGENT_BASE_IMAGE,
  ENVIRONMENT_BUILD_TIME_LIMIT_MS,
  createLogger,
  environmentImageTag,
  environmentRepository,
} from '@devailoop/runner-shared';
import {
  AGENT_BASE_CONTEXT,
  RECIPE_LABEL,
  agentBaseBuildArgs,
  agentBaseDockerfile,
  agentBaseRecipe,
  candidateBaseTag,
  type EnsureBaseImageInput,
} from './agent-base';
import type {
  BuildContext,
  CommandSpec,
  ContainerBackend,
  EngineContainer,
  EngineContainerSpec,
  EngineExecSpec,
  Leftovers,
  RunEvents,
  RunningContainer,
  SessionSpec,
} from './backend';
import {
  type BaseExport,
  builderName,
  builderOomKills,
  builderRanOutOfMemory,
  ensureBuilder,
  exportBase,
} from './builder';
import type { Docker } from './docker-cli';
import {
  type AgentContainerSettings,
  DEFAULT_CONTAINER_SETTINGS,
  ENVIRONMENT_LABEL,
  INSTANCE_LABEL,
  SESSION_LABEL,
  buildImageArgs,
  commandRunArgs,
  engineContainerRunArgs,
  engineExecArgs,
  engineExecKillArgs,
  execPidFile,
  localLlmCheckArgs,
  sandboxCheckArgs,
  sessionRunArgs,
} from './docker-args';
import {
  baseImageId,
  isOwnedBy,
  otherInstances,
  ownersOf,
  pruneEnvironmentImages,
  removeLeftoverBaseCandidates,
  removeLeftoverCandidates,
} from './images';
import {
  type BuildImageReply,
  type EnsureBaseImageReply,
  type LocalLlmCheckReply,
  type SandboxCheckReply,
  type ScreenshotReply,
} from './protocol';
import { localLlmReply, sandboxCheckReply } from './check-replies';
import {
  MAX_SCREENSHOT_OUTPUT_BYTES,
  screenshotImageOf,
  screenshotInput,
  screenshotResults,
  screenshotRunArgs,
  screenshotRunLimitMs,
  splitScreenshotImage,
  verifyScreenshotImage,
  ownerOfRunnerImage,
} from './screenshot';
import { type SelfUpdateDeps, createSelfUpdater } from './self-update';
import { createRunnerServer } from './server';
import type { Server } from 'node:net';

export { builderName } from './builder';
export { type Docker, realDocker } from './docker-cli';

export interface DockerBackendOptions {
  docker: Docker;
  /** The image the Agent's sessions run in when their Project has no Environment image. */
  image: string;
  /** The Docker volume holding the worker's data, of which each session's container gets only its own parts. */
  dataVolume: string;
  /** What each container may take from the host, and its system-call filter. The defaults when not given. */
  limits?: AgentContainerSettings;
  log?: (line: string) => void;
  /** How long a build may take. */
  buildTimeLimitMs?: number;
  /** Exports the base image for a build; replaced in tests, which have no Docker to export from. */
  exportBase?: typeof exportBase;
  /** The folder holding the files agent-base copies; replaced in tests. */
  agentBaseDir?: string;
  /** The runner's environment, which names the screenshot image (`screenshotImageOf`); the process's own when not given. */
  env?: Record<string, string | undefined>;
  /** Checks the signature of the screenshot image before it is pulled: the digest it is on, or why it is not good. Not checked when absent. */
  verifyImage?: (image: string) => Promise<{ digest: string } | { problem: string }>;
  /** The runner's own container id, to read the owner of its image from (where the screenshot image is published). */
  self?: string;
  /** How long the screenshot container may run; worked out from the number of variants when not given. Replaced in tests. */
  screenshotLimitMs?: number;
}

export interface RunnerOptions extends DockerBackendOptions {
  /** What the runner needs to update itself (protocol 4); without it, updates are off. */
  selfUpdate?: Pick<SelfUpdateDeps, 'env' | 'self' | 'cosign' | 'trustedRoot'>;
}

/** The runner on Docker: the server with a Docker backend, and a self-updater that recreates its Compose service. */
export function createRunner(options: RunnerOptions): Server {
  const log = options.log ?? ((line: string) => runnerLog.info(line));
  const { selfUpdate } = options;
  return createRunnerServer({
    backend: createDockerBackend({
      verifyImage: selfUpdate?.cosign
        ? (image) => verifyScreenshotImage(selfUpdate.cosign, selfUpdate.trustedRoot, image)
        : undefined,
      self: selfUpdate?.self || undefined,
      ...options,
    }),
    log,
    updater: (hooks) =>
      createSelfUpdater({
        docker: options.docker,
        env: { DEVAILOOP_RUNNER_UPDATES: 'off' },
        self: '',
        cosign: async () => ({ code: 1, stdout: '', stderr: 'not available' }),
        trustedRoot: '',
        ...options.selfUpdate,
        ...hooks,
      }),
  });
}

const runnerLog = createLogger('runner');

const containerName = (kind: string) => `devailoop-${kind}-${randomBytes(6).toString('hex')}`;

const firstLine = (text: string) => text.trim().split('\n')[0] ?? '';

/** Removes the containers of sessions that were cut off, such as by a restart of the runner or the worker. */
export async function removeLeftoverContainers(docker: Docker, owner: string): Promise<number> {
  const listed = await docker.exec(['ps', '--all', '--quiet', '--no-trunc', '--filter', `label=${SESSION_LABEL}`]);
  // Full ids, as `container inspect` prints them below.
  const listedIds = listed.stdout
    .split('\n')
    .map((id) => id.trim())
    .filter(Boolean);
  // Only the runner's own, and those from before containers had an owner: another runner's are live.
  const owners = await ownersOf(docker, 'container', listedIds);
  const ids = listedIds.filter((id) => isOwnedBy(owners.get(id), owner));
  if (ids.length > 0) await docker.exec(['rm', '--force', ...ids]);
  return ids.length;
}

/** The backend that runs sessions, commands and builds as containers of the local Docker, by building `docker` commands. */
export function createDockerBackend(options: DockerBackendOptions): ContainerBackend {
  const { docker } = options;
  const log = options.log ?? ((line: string) => runnerLog.info(line));
  const limits = options.limits ?? DEFAULT_CONTAINER_SETTINGS;
  const buildTimeLimitMs = options.buildTimeLimitMs ?? ENVIRONMENT_BUILD_TIME_LIMIT_MS;
  const exportBaseImage = options.exportBase ?? exportBase;
  const builder = builderName(options.dataVolume);
  // The instance the worker belongs to, once it has said; stamped on everything the runner makes.
  let instance: string | undefined;
  // The builder and the exported base are made by one build at a time.
  let preparing: Promise<unknown> = Promise.resolve();
  const prepareBuild = (): Promise<{ base: BaseExport } | { problem: string }> => {
    const prepared = preparing.then(async () => {
      const problem = await ensureBuilder(docker, builder, limits);
      if (problem) return { problem };
      const base = await exportBaseImage(docker, AGENT_BASE_IMAGE);
      return 'problem' in base ? { problem: base.problem } : { base };
    });
    preparing = prepared.catch(() => {});
    return prepared;
  };
  // A passing sandbox check is remembered per image: an image with the same id passes again. A failure is not, since
  // it mostly belongs to the host, which an admin may fix while the runner runs.
  const sandboxChecks = new Map<string, Promise<SandboxCheckReply>>();

  async function checkSandboxOf(image: string): Promise<SandboxCheckReply> {
    const inspected = await docker.exec(['image', 'inspect', '--format', '{{.Id}}', image]);
    if (inspected.code !== 0) {
      return { available: false, reason: `The Agent's image ${image} is not there: ${firstLine(inspected.stderr)}` };
    }
    const id = inspected.stdout.trim();
    let check = sandboxChecks.get(id);
    if (!check) {
      check = docker
        .exec(sandboxCheckArgs({ name: containerName('check'), image, owner: options.dataVolume, instance, limits }))
        .then(({ code, stderr }) => sandboxCheckReply(code, stderr, limits, log));
      sandboxChecks.set(id, check);
      const forget = () => {
        if (sandboxChecks.get(id) === check) sandboxChecks.delete(id);
      };
      void check.then((reply) => {
        if (!reply.available) forget();
      }, forget);
    }
    return check;
  }

  // The pull of the screenshot image, while there is one. It belongs to the runner, not to the request that began
  // it, so it goes on when the worker stops waiting and the next request finds the image there.
  let screenshotPull: Promise<string | null> | null = null;

  /** Makes sure the screenshot image is here: the time a pull took that this call waited for, or why there is none. */
  async function ensureScreenshotImage(
    reference: string,
    onPulling: () => void,
    signal: AbortSignal,
  ): Promise<{ pulledMs: number | null } | { problem: string }> {
    // Run and tagged as repository:tag; a digest the reference is pinned to is only checked against what was verified.
    const { name: image, pinned, runAs } = splitScreenshotImage(reference);
    const present = await docker.exec(['image', 'inspect', '--format', '{{.Id}}', runAs]);
    if (present.code === 0) return { pulledMs: null };
    const started = Date.now();
    onPulling();
    if (!screenshotPull) {
      log(`pulling ${reference}, the first use of the screenshot tool`);
      const pull = (async () => {
        const verified = await options.verifyImage?.(image);
        if (verified && 'problem' in verified) return verified.problem;
        // The digest the signature is on, not the tag again: the tag may have moved since it was checked.
        if (verified && pinned && verified.digest !== pinned)
          return `${image} is pinned to ${pinned}, but the signature is on ${verified.digest}`;
        const target = verified ? `${image.replace(/:[^:/]+$/, '')}@${verified.digest}` : pinned ? reference : image;
        const pulled = await docker.exec(['pull', target], { timeoutMs: 10 * 60_000 });
        if (pulled.code !== 0) return `${target} could not be pulled: ${firstLine(pulled.stderr)}`;
        if (target === image) return null;
        const tagged = await docker.exec(['tag', target, image]);
        return tagged.code === 0 ? null : `${target} could not be tagged ${image}: ${firstLine(tagged.stderr)}`;
      })();
      screenshotPull = pull.finally(() => void (screenshotPull = null));
      screenshotPull.catch(() => {});
    }
    const waited = await new Promise<string | null | 'stopped'>((resolve, reject) => {
      const stop = () => resolve('stopped');
      if (signal.aborted) return stop();
      signal.addEventListener('abort', stop, { once: true });
      screenshotPull!.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
    });
    if (waited === 'stopped')
      return { problem: 'The wait for the screenshot tool was given up; its image is still being pulled.' };
    return waited ? { problem: waited } : { pulledMs: Date.now() - started };
  }

  /** The owner of the runner's own image, which is where the screenshot image is published too; null when it cannot be told. */
  async function ownImageOwner(): Promise<string | null> {
    if (!options.self) return null;
    const found = await docker.exec(['container', 'inspect', '--format', '{{.Config.Image}}', options.self]);
    return found.code === 0 ? ownerOfRunnerImage(found.stdout) : null;
  }

  /** Runs the screenshot container for these pages and reads its answer. */
  function runScreenshots(
    image: string,
    variants: { html: string }[],
    signal: AbortSignal,
  ): Promise<{ stdout: string; stopped?: string } | { problem: string }> {
    return new Promise((resolve) => {
      const name = containerName('screenshot');
      const child = docker.spawn(screenshotRunArgs(image, name), {});
      let stdout = '';
      let stderr = '';
      let settled = false;
      const finish = (result: { stdout: string; stopped?: string } | { problem: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        void docker.exec(['rm', '--force', name]);
        resolve(result);
      };
      const onAbort = () => finish({ problem: 'The request was given up on.' });
      // On the time limit or the output cap, what was already screenshotted is kept: only the rest falls back.
      const timer = setTimeout(
        () => finish({ stdout, stopped: 'the screenshot tool took too long and was stopped before it' }),
        options.screenshotLimitMs ?? screenshotRunLimitMs(variants.length),
      );
      signal.addEventListener('abort', onAbort, { once: true });
      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
        if (stdout.length > MAX_SCREENSHOT_OUTPUT_BYTES)
          finish({ stdout, stopped: 'the screenshots were too large and the tool was stopped before it' });
      });
      child.stderr?.on('data', (chunk: Buffer) => void (stderr = (stderr + chunk.toString('utf8')).slice(-2000)));
      child.on('error', (error) => finish({ problem: `docker could not be started: ${error.message}` }));
      child.on('close', (code) =>
        finish(
          code === 0 ? { stdout } : { problem: `The screenshot tool failed: ${firstLine(stderr) || `exit ${code}`}` },
        ),
      );
      child.stdin?.on('error', () => {});
      child.stdin?.end(screenshotInput(variants));
    });
  }

  /** Starts a `docker run` and reports its output; it ends with the exit, after the container is looked at and removed. */
  function launch(
    name: string,
    where: string,
    args: string[],
    env: Record<string, string>,
    events: RunEvents,
    closeStdin: boolean,
  ): RunningContainer {
    const child = docker.spawn(args, env);
    log(where);
    let exited = false;
    let removed = false;
    const remove = () => {
      if (removed) return;
      removed = true;
      void docker.exec(['rm', '--force', name]);
    };
    if (closeStdin) child.stdin?.end();
    else child.stdin?.on('error', () => {});
    child.stdout?.on('data', (chunk: Buffer) => events.stdout(chunk));
    child.stderr?.on('data', (chunk: Buffer) => events.stderr(chunk));
    child.on('error', (error) => {
      if (exited) return;
      exited = true;
      events.error(`docker could not be started: ${error.message}`);
    });
    // 'close', not 'exit': only then has everything the process wrote been passed on.
    child.on('close', (code, signal) => {
      if (exited) return;
      exited = true;
      log(`${name} ended (${signal ?? code})`);
      void finish(code, signal);
    });
    /** When the container ran out of memory the worker is told so on stderr; the container (started without --rm, so that Docker still knew) is then removed. */
    async function finish(code: number | null, signal: string | null) {
      let outOfMemory = false;
      if (!removed) {
        try {
          const inspected = await docker.exec(['container', 'inspect', '--format', '{{.State.OOMKilled}}', name]);
          if (inspected.code === 0 && inspected.stdout.trim() === 'true') {
            outOfMemory = true;
            events.stderr(
              Buffer.from(
                `The container ran out of memory at its limit of ${limits.memory} and was stopped. DEVAILOOP_AGENT_MEMORY on the runner raises the limit.\n`,
              ),
            );
          }
        } catch {
          // Whether it ran out of memory could not be asked: the exit is reported as it is.
        }
      }
      void docker.exec(['rm', '--force', name]);
      events.exit({ code, signal, outOfMemory });
    }
    return {
      name,
      write: (chunk) => void child.stdin?.write(chunk),
      end: () => void child.stdin?.end(),
      signal: (signal) => {
        // Stopping the docker command does not stop its container, so the container is told directly.
        if (signal === 'SIGKILL') remove();
        else void docker.exec(['kill', '--signal', /^SIG[A-Z0-9]+$/.test(signal) ? signal : 'SIGTERM', name]);
      },
      remove,
    };
  }

  /** Runs one `docker buildx build`, with the Dockerfile on stdin and its output as log frames; killed on the time limit or when the worker goes away. */
  function runDockerBuild(signal: AbortSignal, args: string[], dockerfile: string, say: (text: string) => void) {
    return new Promise<{ code: number | null; timedOut: boolean; gone: boolean }>((resolve) => {
      const child = docker.spawn(args, {});
      let timedOut = false;
      let gone = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, buildTimeLimitMs);
      // The worker went away: nobody is waiting for the image, so the build stops.
      const onAbort = () => {
        gone = true;
        child.kill('SIGKILL');
      };
      signal.addEventListener('abort', onAbort);
      if (signal.aborted) onAbort();
      child.stdout?.on('data', (chunk: Buffer) => say(chunk.toString('utf8')));
      child.stderr?.on('data', (chunk: Buffer) => say(chunk.toString('utf8')));
      child.stdin?.on('error', () => {});
      child.on('error', (error) => {
        say(`docker could not be started: ${error.message}\n`);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        resolve({ code, timedOut, gone });
      });
      child.stdin?.end(dockerfile);
    });
  }

  const memoryReason = `The build ran out of memory at the builder's limit of ${limits.memory}. DEVAILOOP_AGENT_MEMORY on the runner raises the limit.`;
  const failedBuildReason = (built: { code: number | null; timedOut: boolean }) =>
    built.timedOut
      ? `The build took longer than ${Math.round(buildTimeLimitMs / 60_000)} minutes and was stopped.`
      : `docker build failed${built.code === null ? '' : ` (exit code ${built.code})`}. The log shows why.`;

  return {
    kind: 'docker',
    defaultImage: options.image,

    async environmentImageProblem(image, projectId, project) {
      const inspected = await docker.exec([
        'image',
        'inspect',
        '--format',
        `{{ index .Config.Labels "${ENVIRONMENT_LABEL}" }}\t{{ index .Config.Labels "${INSTANCE_LABEL}" }}`,
        image,
      ]);
      if (inspected.code !== 0) return `the image ${image} is not there: ${firstLine(inspected.stderr)}`;
      const [builtFor, builtIn = ''] = inspected.stdout.trim().split('\t');
      if (builtFor !== String(projectId)) return `the image ${image} was not built by the runner for ${project}`;
      // Another instance's image of the same name is not this instance's, whatever Project id it has there.
      if (instance && builtIn && builtIn !== '<no value>' && builtIn !== instance)
        return `the image ${image} was built for another DevAILoop instance`;
      return null;
    },

    runSession(spec: SessionSpec, events) {
      const name = containerName('session');
      const image = spec.image || options.image;
      return launch(
        name,
        `started ${name} in ${spec.cwd} (${image})`,
        sessionRunArgs({
          name,
          project: spec.project,
          image,
          dataVolume: options.dataVolume,
          instance,
          cwd: spec.cwd,
          env: spec.env,
          args: spec.args,
          profile: spec.profile,
          limits,
          readOnly: spec.readOnly,
        }),
        spec.env,
        events,
        false,
      );
    },

    runCommand(spec: CommandSpec, events) {
      const name = containerName('command');
      const image = spec.image || options.image;
      return launch(
        name,
        `started ${name} in ${spec.cwd} (${image})`,
        commandRunArgs({
          name,
          project: spec.project,
          image,
          dataVolume: options.dataVolume,
          instance,
          limits,
          cwd: spec.cwd,
          script: spec.script,
          allowedDomains: spec.allowedDomains,
          denyRead: spec.denyRead,
          ...(spec.denyWrite !== undefined || spec.readOnly !== undefined
            ? { denyWrite: spec.denyWrite, readOnly: spec.readOnly }
            : {}),
        }),
        {},
        events,
        true,
      );
    },

    async startEngineContainer(spec: EngineContainerSpec, signal, onEnded) {
      const image = spec.image || options.image;
      const name = containerName('engine');
      let gone = false;
      const remove = () => {
        if (gone) return;
        gone = true;
        void docker.exec(['rm', '--force', name]);
      };
      const onAbort = () => {
        if (!gone) log(`${name}: the worker went away, removing the container`);
        remove();
      };
      signal.addEventListener('abort', onAbort);
      if (signal.aborted) onAbort();
      const child = docker.spawn(
        engineContainerRunArgs({
          name,
          project: spec.project,
          image,
          dataVolume: options.dataVolume,
          instance,
          limits,
          cwd: spec.cwd,
          readOnly: spec.readOnly,
        }),
        {},
      );
      log(`started ${name} in ${spec.cwd} (${image})${spec.readOnly ? ', read-only' : ''}`);
      let stderr = '';
      child.stdout?.resume();
      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderr.length < 2000) stderr += chunk.toString('utf8');
      });
      let ready = false;
      let problem: string | undefined;
      child.on('error', (error) => {
        remove();
        if (!ready) problem = `docker could not be started: ${error.message}`;
      });
      // The container ending on its own (it was removed, or Docker went away) ends the lease.
      child.on('close', (code) => {
        log(`${name} ended (${code})`);
        const wasReady = ready;
        remove();
        if (wasReady) onEnded();
        else problem ??= `the container did not start: ${firstLine(stderr) || `docker exited with ${code}`}`;
      });
      // `docker exec` needs it running: wait for that, for at most a minute.
      for (let attempt = 0; attempt < 240 && !gone && !signal.aborted; attempt++) {
        const inspected = await docker.exec(['container', 'inspect', '--format', '{{.State.Running}}', name]);
        if (inspected.code === 0 && inspected.stdout.trim() === 'true') {
          ready = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      if (problem !== undefined) return { problem };
      if (gone || signal.aborted) return null;
      if (!ready) {
        remove();
        return { problem: 'the container did not start in time' };
      }
      const container: EngineContainer = {
        name,
        remove,
        exec: (exec: EngineExecSpec, events) => {
          const pidFile = execPidFile(randomBytes(6).toString('hex'));
          const run = docker.spawn(engineExecArgs({ ...exec, name, pidFile }), {});
          log(`started a command in ${name}`);
          let exited = false;
          let killed = false;
          // Only this command's process group; the container stays for the session's next command. Asked for before the
          // group leader has written its pid, the kill finds nothing, so it is asked again until the command has ended.
          const kill = () => {
            if (killed) return;
            killed = true;
            const again = setInterval(() => {
              if (exited) return clearInterval(again);
              void docker.exec(engineExecKillArgs(name, pidFile));
            }, 200);
            again.unref();
            void docker.exec(engineExecKillArgs(name, pidFile));
          };
          run.stdin?.end();
          run.stdout?.on('data', (chunk: Buffer) => events.stdout(chunk));
          run.stderr?.on('data', (chunk: Buffer) => events.stderr(chunk));
          run.on('error', (error) => {
            if (exited) return;
            exited = true;
            events.error(`docker could not be started: ${error.message}`);
          });
          run.on('close', (code, sig) => {
            if (exited) return;
            exited = true;
            events.exit({ code, signal: sig, outOfMemory: false });
          });
          return { kill };
        },
      };
      return container;
    },

    checkSandbox: () => checkSandboxOf(options.image),

    async checkLocalLlm(request): Promise<LocalLlmCheckReply> {
      const started = Date.now();
      const { code, stdout, stderr } = await docker.exec(
        localLlmCheckArgs({
          name: containerName('llm-check'),
          image: options.image,
          owner: options.dataVolume,
          instance,
          ...request,
          limits,
        }),
      );
      return localLlmReply({ code, stdout, stderr }, request.model, started);
    },

    /**
     * Builds a Project's Environment image: to a tag of its own first, which becomes the
     * Project's image only once the sandbox check has passed in it, so a failed build or check
     * never replaces an image the Project's sessions use.
     */
    async buildEnvironmentImage({ projectId, dockerfile }, { say, signal }) {
      const image = environmentImageTag(
        projectId,
        createHash('sha256').update(dockerfile, 'utf8').digest('hex').slice(0, 12),
      );
      const candidate = `${environmentRepository(projectId)}:candidate-${randomBytes(6).toString('hex')}`;
      const untagCandidate = () => docker.exec(['image', 'rm', candidate]);
      // A build is where tags are overwritten, so look again for another instance, which may have started since.
      const others = instance ? await otherInstances(docker, instance) : [];
      if (others.length > 0) {
        return {
          refused: `this Docker host is used by another DevAILoop instance (${others.join(', ')}), so no image is built here`,
        };
      }
      log(`building ${candidate} for Project ${projectId}`);
      say('Preparing the builder...\n');
      const prepared = await prepareBuild().catch((error: Error) => ({ problem: error.message }));
      if ('problem' in prepared) {
        say(`${prepared.problem}\n`);
        return { built: false, reason: prepared.problem } satisfies BuildImageReply;
      }
      // The worker went away while the builder was made: nobody is waiting for the image.
      if (signal.aborted) return null;
      const { base } = prepared;

      const killsBefore = await builderOomKills(docker, builder);
      const built = await runDockerBuild(
        signal,
        buildImageArgs({ builder, base, tag: candidate, projectId, owner: options.dataVolume, instance }),
        dockerfile,
        say,
      );
      if (built.gone) {
        await untagCandidate();
        return null;
      }
      if (built.code !== 0) {
        await untagCandidate();
        if (!built.timedOut && (await builderRanOutOfMemory(docker, builder, killsBefore))) {
          say(`${memoryReason}\n`);
          return { built: false, reason: memoryReason };
        }
        return { built: false, reason: failedBuildReason(built) };
      }

      say("\nChecking that the Agent's sandbox works in the new image...\n");
      let check: SandboxCheckReply;
      try {
        check = await checkSandboxOf(candidate);
      } catch (error) {
        check = { available: false, reason: (error as Error).message };
      }
      if (!check.available) {
        say(`The sandbox check failed: ${check.reason}\n`);
        await untagCandidate();
        return { built: false, reason: `The image built, but the Agent's sandbox cannot work in it. ${check.reason}` };
      }
      say('The sandbox check passed.\n');

      const tagged = await docker.exec(['image', 'tag', candidate, image]);
      await untagCandidate();
      if (tagged.code !== 0)
        return { built: false, reason: `The image could not be tagged ${image}: ${firstLine(tagged.stderr)}` };
      say(`Tagged ${image}.\n`);
      return { built: true, image, baseImageId: base.id };
    },

    pruneEnvironmentImages: (keep) => pruneEnvironmentImages(docker, keep, options.dataVolume, log),

    /** Builds devailoop-agent-base from the runner's own recipe unless the image of that name already comes from it. */
    async ensureAgentBase(input: EnsureBaseImageInput, { say, signal }: BuildContext) {
      const contextDir = options.agentBaseDir ?? AGENT_BASE_CONTEXT;
      const dockerfile = agentBaseDockerfile(input);
      const recipe = agentBaseRecipe(dockerfile, contextDir);
      const candidate = candidateBaseTag(randomBytes(6).toString('hex'));
      const untagCandidate = () => docker.exec(['image', 'rm', candidate]);

      // One base build at a time, and never while an Environment build is exporting the base.
      const work = preparing.then(async (): Promise<EnsureBaseImageReply | undefined> => {
        if (signal.aborted) return;
        // Read now, every time: the image may have been removed or replaced since the last request.
        const current = await docker.exec([
          'image',
          'inspect',
          '--format',
          `{{index .Config.Labels "${RECIPE_LABEL}"}}`,
          AGENT_BASE_IMAGE,
        ]);
        if (current.code === 0 && current.stdout.trim() === recipe)
          return { built: true, image: AGENT_BASE_IMAGE, skipped: true };

        say(`Building ${AGENT_BASE_IMAGE} with Claude Code ${input.sdkVersion}...\n`);
        const before = await baseImageId(docker, AGENT_BASE_IMAGE);
        const builderProblem = await ensureBuilder(docker, builder, limits);
        if (builderProblem) {
          say(`${builderProblem}\n`);
          return { built: false, reason: builderProblem };
        }
        if (signal.aborted) return;
        const killsBefore = await builderOomKills(docker, builder);
        try {
          const built = await runDockerBuild(
            signal,
            agentBaseBuildArgs({ builder, tag: candidate, sdkVersion: input.sdkVersion, recipe, contextDir }),
            dockerfile,
            say,
          );
          if (built.gone) return;
          if (built.code !== 0) {
            if (!built.timedOut && (await builderRanOutOfMemory(docker, builder, killsBefore))) {
              say(`${memoryReason}\n`);
              return { built: false, reason: memoryReason };
            }
            return { built: false, reason: failedBuildReason(built) };
          }
          say("\nChecking that the Agent's sandbox works in the new image...\n");
          let check: SandboxCheckReply;
          try {
            check = await checkSandboxOf(candidate);
          } catch (error) {
            check = { available: false, reason: (error as Error).message };
          }
          if (!check.available) {
            say(`The sandbox check failed: ${check.reason}\n`);
            return {
              built: false,
              reason: `The image built, but the Agent's sandbox cannot work in it. ${check.reason}`,
            };
          }
          say('The sandbox check passed.\n');
          const tagged = await docker.exec(['image', 'tag', candidate, AGENT_BASE_IMAGE]);
          if (tagged.code !== 0)
            return {
              built: false,
              reason: `The image could not be tagged ${AGENT_BASE_IMAGE}: ${firstLine(tagged.stderr)}`,
            };
          say(`Tagged ${AGENT_BASE_IMAGE}.\n`);
          // The image the name left is of no use any more. Never by force: one a container uses stays.
          const after = await baseImageId(docker, AGENT_BASE_IMAGE);
          if (before !== null && before !== after) {
            const removedOld = await docker.exec(['image', 'rm', before]);
            if (removedOld.code !== 0)
              log(`the previous ${AGENT_BASE_IMAGE} ${before} was left: ${firstLine(removedOld.stderr)}`);
          }
          return { built: true, image: AGENT_BASE_IMAGE, skipped: false };
        } finally {
          await untagCandidate();
        }
      });
      preparing = work.catch(() => {});
      return (await work) ?? null;
    },

    baseImageId: () => baseImageId(docker, AGENT_BASE_IMAGE),

    async screenshot(input, { onPulling, signal }): Promise<ScreenshotReply> {
      const found = screenshotImageOf(options.env ?? process.env, await ownImageOwner());
      if ('problem' in found) return { ok: false, reason: found.problem };
      const ready = await ensureScreenshotImage(found.image, onPulling, signal);
      if ('problem' in ready) return { ok: false, reason: ready.problem };
      const ran = await runScreenshots(splitScreenshotImage(found.image).runAs, input.variants, signal);
      if ('problem' in ran) return { ok: false, reason: ran.problem };
      return {
        ok: true,
        pulledMs: ready.pulledMs,
        results: screenshotResults(ran.stdout, input.variants.length, ran.stopped),
      };
    },

    async bindInstance(wanted) {
      const others = await otherInstances(docker, wanted);
      if (others.length > 0) {
        return (
          `this Docker host is already used by another DevAILoop instance (${others.join(', ')}). Two instances would share the Environment image names and devailoop-agent-base. ` +
          "Run each instance on a Docker host of its own, or remove the other instance's sessions and Environment images (docker rm / docker rmi) if it is gone."
        );
      }
      instance = wanted;
      return null;
    },

    async removeLeftovers(): Promise<Leftovers> {
      const containers = await removeLeftoverContainers(docker, options.dataVolume);
      // No build is under way before the runner listens, so every candidate tag is one a stopped build left behind.
      const images = await removeLeftoverCandidates(docker, options.dataVolume);
      const baseImages = await removeLeftoverBaseCandidates(docker, AGENT_BASE_IMAGE);
      return { containers, images, baseImages };
    },

    async busyReason() {
      const listed = await docker.exec(['ps', '--quiet', '--no-trunc', '--filter', `label=${SESSION_LABEL}`]);
      if (listed.code !== 0) throw new Error(firstLine(listed.stderr));
      const ids = listed.stdout
        .split('\n')
        .map((id) => id.trim())
        .filter(Boolean);
      const owners = await ownersOf(docker, 'container', ids);
      return ids.some((id) => isOwnedBy(owners.get(id), options.dataVolume))
        ? 'a session, command or engine container is still running'
        : null;
    },
  };
}
