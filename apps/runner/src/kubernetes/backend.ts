import { randomBytes } from 'node:crypto';
import { PassThrough, Writable } from 'node:stream';
import { AGENT_BASE_IMAGE, createLogger } from '@devailoop/runner-shared';
import type {
  CommandSpec,
  ContainerBackend,
  EngineContainer,
  EngineContainerSpec,
  EngineExecSpec,
  RunEvents,
  RunningContainer,
  SessionSpec,
} from '../backend';
import { sandboxCheckReply, localLlmReply } from '../check-replies';
import { SESSION_LABEL, engineExecKillArgs, execPidFile } from '../docker-args';
import type { KubernetesImages } from '../kubernetes-images';
import type { SandboxCheckReply, ScreenshotReply } from '../protocol';
import { MAX_SCREENSHOT_OUTPUT_BYTES, screenshotInput, screenshotResults, screenshotRunLimitMs } from '../screenshot';
import type { KubeApi, PodStatus } from './api';
import {
  type PodSettings,
  commandPod,
  engineContainerPod,
  engineExecCommand,
  envSecret,
  localLlmCheckPod,
  labelValue,
  ownSelector,
  sandboxCheckPod,
  screenshotPod,
  screenshotSelector,
  sessionPod,
} from './pod-spec';
import type { V1Pod } from '@kubernetes/client-node';

const runnerLog = createLogger('runner');

export interface KubernetesBackendOptions {
  api: KubeApi;
  settings: PodSettings;
  /** The image side (registry, BuildKit), made with what only the backend can do: run the sandbox check in a pod and list the images in use. */
  images: (deps: {
    checkSandbox: (reference: string) => Promise<SandboxCheckReply>;
    imagesInUse: () => Promise<string[]>;
    /** The instance the runner is bound to, once it is. */
    instance: () => string | undefined;
  }) => KubernetesImages;
  /** The screenshot image to run (`screenshotImageOf`, with the owner of the runner's own image), or why there is none. */
  screenshotImage?: () => { image: string } | { problem: string };
  /** How long the screenshot pod may run; worked out from the number of variants when not given. Replaced in tests. */
  screenshotLimitMs?: number;
  log?: (line: string) => void;
  /** How long a pod may take to start, an image pull included. */
  startTimeoutMs?: number;
  /** How long after a stream ended the pod's end is waited for. */
  endTimeoutMs?: number;
  /** How often a pod is looked at. */
  pollMs?: number;
}

/** Why a container waits that no waiting will cure. */
const FATAL_WAITING = new Set([
  'ImagePullBackOff',
  'InvalidImageName',
  'CreateContainerConfigError',
  'CreateContainerError',
  'RunContainerError',
  'ErrImageNeverPull',
]);

const firstLine = (text: string) => text.trim().split('\n')[0] ?? '';

const sink = (write: (chunk: Buffer) => void) =>
  new Writable({
    write(chunk: Buffer, _encoding, done) {
      write(chunk);
      done();
    },
  });

/** The backend that runs sessions and commands as pods of the runner's namespace, with the Kubernetes API. */
export function createKubernetesBackend(options: KubernetesBackendOptions): ContainerBackend {
  const { api, settings } = options;
  const log = options.log ?? ((line: string) => runnerLog.info(line));
  const { limits } = settings;
  const startTimeoutMs = options.startTimeoutMs ?? 5 * 60_000;
  const endTimeoutMs = options.endTimeoutMs ?? 30_000;
  const pollMs = options.pollMs ?? 500;
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  let instance: string | undefined;
  const podName = (kind: string) => `devailoop-${kind}-${randomBytes(6).toString('hex')}`;

  const images = options.images({
    instance: () => instance,
    checkSandbox: (reference) => checkSandboxOf(reference),
    imagesInUse: async () =>
      [...(await api.listPods(ownSelector(settings))), ...(await api.listPods(screenshotSelector(settings)))].flatMap(
        (pod) => pod.images,
      ),
  });

  /** Deletes a pod and its Secret; what is already gone is fine, and a failure is logged, not thrown. */
  const cleanUp = async (name: string, hasSecret: boolean) => {
    await api.deletePod(name).catch((error: Error) => log(`${name} could not be deleted: ${error.message}`));
    if (hasSecret)
      await api
        .deleteSecret(name)
        .catch((error: Error) => log(`the Secret ${name} could not be deleted: ${error.message}`));
  };

  /** Waits until the container runs (or has ended); throws why it cannot start, or when the pod is gone or the time is up. */
  async function waitStarted(name: string, stopped: () => boolean): Promise<PodStatus | null> {
    const until = Date.now() + startTimeoutMs;
    for (;;) {
      if (stopped()) return null;
      const status = await api.podStatus(name);
      if (!status) throw new Error('the pod was removed before it started');
      if (status.started || status.terminated) return status;
      if (status.waiting && FATAL_WAITING.has(status.waiting.reason))
        throw new Error(`the pod could not start: ${status.waiting.reason}: ${firstLine(status.waiting.message)}`);
      if (Date.now() > until)
        throw new Error(
          `the pod did not start within ${Math.round(startTimeoutMs / 1000)} seconds${status.waiting ? ` (${status.waiting.reason})` : ''}`,
        );
      await wait(pollMs);
    }
  }

  /** How the container ended, waiting for the kubelet to say. Null when the pod is gone or it did not say in time. */
  async function waitEnded(name: string): Promise<NonNullable<PodStatus['terminated']> | null> {
    const until = Date.now() + endTimeoutMs;
    while (Date.now() < until) {
      const status = await api.podStatus(name).catch(() => null);
      if (!status) return null;
      if (status.terminated) return status.terminated;
      await wait(pollMs);
    }
    return null;
  }

  const oomMessage = `The container ran out of memory at its limit of ${limits.memory} and was stopped. DEVAILOOP_AGENT_MEMORY on the runner raises the limit.\n`;

  /**
   * Makes a pod and reports its output until it ends. A session is attached to (its stdin stays open); a command's log
   * is followed. The pod and its Secret are deleted at the end, and at once by `remove`, which is how a dropped connection
   * (the server aborts) ends it too.
   */
  function launch(input: {
    name: string;
    where: string;
    image: () => Promise<string | null>;
    pod: (image: string) => V1Pod;
    env: Record<string, string>;
    events: RunEvents;
    attach: boolean;
  }): RunningContainer {
    const { name, events } = input;
    const stdin = new PassThrough();
    stdin.on('error', () => {});
    const hasSecret = Object.keys(input.env).length > 0;
    let removed = false;
    let created = false;
    let finished = false;
    let closeStream: () => void = () => {};
    const remove = () => {
      if (removed) return;
      removed = true;
      stdin.destroy();
      closeStream();
      if (created) void cleanUp(name, hasSecret);
    };
    /** Ends the run with one exit, whatever else is under way. */
    const finish = async (result: { code: number | null; signal: string | null; outOfMemory: boolean }) => {
      if (finished) return;
      finished = true;
      await cleanUp(name, hasSecret);
      events.exit(result);
    };
    /** A run removed before it ended is told as killed, which is what the server waits for. */
    const finishRemoved = () => finish({ code: null, signal: 'SIGKILL', outOfMemory: false });
    const fail = (message: string) => {
      if (finished) return;
      if (removed) return void finishRemoved();
      finished = true;
      void cleanUp(name, hasSecret);
      events.error(message);
    };

    void (async () => {
      const image = await input.image();
      if (removed) return finishRemoved();
      if (!image) return fail(`the image is not in the registry`);
      if (hasSecret) await api.createSecret(envSecret(settings, name, input.env, instance));
      created = true;
      await api.createPod(input.pod(image));
      log(`${input.where} (${image})`);
      if (removed) return finishRemoved();
      const started = await waitStarted(name, () => removed);
      if (!started) return finishRemoved();
      let ended: () => void = () => {};
      const streamEnded = new Promise<void>((resolve) => (ended = resolve));
      const out = sink((chunk) => events.stdout(chunk));
      const err = sink((chunk) => events.stderr(chunk));
      let attached = false;
      if (input.attach && !started.terminated) {
        try {
          const stream = await api.attach(name, { stdin, stdout: out, stderr: err }, ended);
          closeStream = () => stream.close();
          if (removed) stream.close();
          attached = true;
        } catch (error) {
          // The program may have ended since: then its log is what it said, and attach is refused.
          const now = await api.podStatus(name).catch(() => null);
          if (!now?.terminated) throw error;
        }
      }
      if (attached) await streamEnded;
      else {
        // A command's log, or the log of a session whose program ended before attach: both streams together. A session's is
        // most likely the program's complaint, so it goes as stderr.
        const sinkOf = input.attach ? err : out;
        await api.logs(name, sinkOf).catch(() => {});
      }
      const terminated = await waitEnded(name);
      if (finished) return;
      log(`${name} ended (${terminated ? terminated.exitCode : 'unknown'})`);
      if (terminated?.oomKilled) events.stderr(Buffer.from(oomMessage));
      await finish({
        code: terminated ? terminated.exitCode : null,
        signal: terminated ? null : removed ? 'SIGKILL' : null,
        outOfMemory: terminated?.oomKilled ?? false,
      });
    })().catch((error: Error) => fail(`the pod ${name} could not be run: ${error.message}`));

    return {
      name,
      write: (chunk) => void stdin.write(chunk),
      end: () => void stdin.end(),
      signal: (signal) => {
        if (signal === 'SIGKILL') return remove();
        // The pod's first process is the program itself, so it is the one to tell.
        const name_ = /^SIG[A-Z0-9]+$/.test(signal) ? signal.slice(3) : 'TERM';
        void api
          .exec(name, ['kill', `-${name_}`, '1'], { stdout: sink(() => {}), stderr: sink(() => {}) })
          .catch(() => {});
      },
      remove,
    };
  }

  const imageFor = (image: string | undefined) => () => images.reference(image || AGENT_BASE_IMAGE);

  /** Runs a pod of one of the checks to its end, and returns what it wrote and how it ended. Null when the pod could not run. */
  async function runCheck(pod: V1Pod): Promise<{ code: number | null; output: string } | { problem: string }> {
    const name = pod.metadata?.name ?? '';
    try {
      await api.createPod(pod);
      const started = await waitStarted(name, () => false);
      if (!started) return { problem: 'the pod did not start' };
      let output = '';
      await api.logs(
        name,
        sink((chunk) => {
          if (output.length < 100_000) output += chunk.toString('utf8');
        }),
      );
      const ended = await waitEnded(name);
      return { code: ended?.exitCode ?? null, output };
    } catch (error) {
      return { problem: (error as Error).message };
    } finally {
      await cleanUp(name, false);
    }
  }

  // A passing sandbox check is remembered per image digest; a failure is not, since the node may be fixed meanwhile.
  const sandboxChecks = new Map<string, Promise<SandboxCheckReply>>();
  function checkSandboxOf(reference: string): Promise<SandboxCheckReply> {
    let check = sandboxChecks.get(reference);
    if (!check) {
      check = runCheck(sandboxCheckPod(settings, { name: podName('check'), image: reference, instance })).then(
        (result): SandboxCheckReply => {
          if ('problem' in result)
            return { available: false, reason: `The sandbox check could not run in a pod: ${result.problem}` };
          return sandboxCheckReply(result.code, result.output, limits, log, 'kubernetes');
        },
      );
      sandboxChecks.set(reference, check);
      const forget = () => {
        if (sandboxChecks.get(reference) === check) sandboxChecks.delete(reference);
      };
      void check.then((reply) => {
        if (!reply.available) forget();
      }, forget);
    }
    return check;
  }

  /** Runs the screenshot pod for these pages and reads its answer. The time limit counts from the container's start. */
  function runScreenshots(
    image: string,
    variants: { html: string }[],
    signal: AbortSignal,
  ): Promise<{ stdout: string; stopped?: string } | { problem: string }> {
    type Result = { stdout: string; stopped?: string } | { problem: string };
    const name = podName('screenshot');
    return new Promise<Result>((resolve) => {
      const stdin = new PassThrough();
      stdin.on('error', () => {});
      let stdout = '';
      let stderr = '';
      let settled = false;
      let created = false;
      let timer: NodeJS.Timeout | undefined;
      let closeStream: () => void = () => {};
      const finish = (result: Result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        stdin.destroy();
        closeStream();
        if (created) void cleanUp(name, false);
        resolve(result);
      };
      const onAbort = () => finish({ problem: 'The request was given up on.' });
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) return onAbort();
      const out = sink((chunk) => {
        stdout += chunk.toString('utf8');
        if (stdout.length > MAX_SCREENSHOT_OUTPUT_BYTES)
          finish({ stdout, stopped: 'the screenshots were too large and the tool was stopped before it' });
      });
      const err = sink((chunk) => void (stderr = (stderr + chunk.toString('utf8')).slice(-2000)));
      void (async () => {
        created = true;
        await api.createPod(screenshotPod(settings, { name, image, instance }));
        // Given up while the pod was being created: `finish` deleted a pod that did not exist yet.
        if (settled) return void cleanUp(name, false);
        log(`started ${name} (${image})`);
        const started = await waitStarted(name, () => settled);
        if (!started) return void cleanUp(name, false);
        // On the time limit or the output cap, what was already screenshotted is kept: only the rest falls back.
        timer = setTimeout(
          () => finish({ stdout, stopped: 'the screenshot tool took too long and was stopped before it' }),
          options.screenshotLimitMs ?? screenshotRunLimitMs(variants.length),
        );
        let ended: () => void = () => {};
        const streamEnded = new Promise<void>((resolve) => (ended = resolve));
        let attached = false;
        if (!started.terminated) {
          try {
            const stream = await api.attach(name, { stdin, stdout: out, stderr: err }, ended);
            closeStream = () => stream.close();
            if (settled) stream.close();
            attached = true;
            stdin.end(screenshotInput(variants));
          } catch (error) {
            // The program may have ended since: then its log is what it said, and attach is refused.
            const now = await api.podStatus(name).catch(() => null);
            if (!now?.terminated) throw error;
          }
        }
        if (attached) await streamEnded;
        else await api.logs(name, out).catch(() => {});
        const terminated = await waitEnded(name);
        if (terminated?.oomKilled) return finish({ problem: 'The screenshot tool ran out of memory and was stopped.' });
        if (terminated?.exitCode === 0) return finish({ stdout });
        const why =
          firstLine(stderr) || (terminated ? `exit ${terminated.exitCode}` : 'its pod did not say how it ended');
        finish({ problem: `The screenshot tool failed: ${why}` });
      })().catch((error: Error) =>
        finish({ problem: `The screenshot pod ${name} could not be run: ${error.message}` }),
      );
    });
  }

  return {
    kind: 'kubernetes',
    defaultImage: AGENT_BASE_IMAGE,

    environmentImageProblem: (image, projectId, project) => images.environmentImageProblem(image, projectId, project),

    runSession(spec: SessionSpec, events) {
      const name = podName('session');
      return launch({
        name,
        where: `started ${name} in ${spec.cwd}`,
        image: imageFor(spec.image),
        pod: (image) =>
          sessionPod(settings, {
            name,
            project: spec.project,
            image,
            instance,
            cwd: spec.cwd,
            args: spec.args,
            profile: spec.profile,
            readOnly: spec.readOnly,
            hasEnv: Object.keys(spec.env).length > 0,
          }),
        env: spec.env,
        events,
        attach: true,
      });
    },

    runCommand(spec: CommandSpec, events) {
      const name = podName('command');
      return launch({
        name,
        where: `started ${name} in ${spec.cwd}`,
        image: imageFor(spec.image),
        pod: (image) =>
          commandPod(settings, {
            name,
            project: spec.project,
            image,
            instance,
            cwd: spec.cwd,
            script: spec.script,
            allowedDomains: spec.allowedDomains,
            denyRead: spec.denyRead,
            ...(spec.denyWrite !== undefined || spec.readOnly !== undefined
              ? { denyWrite: spec.denyWrite, readOnly: spec.readOnly }
              : {}),
          }),
        env: {},
        events,
        attach: false,
      });
    },

    async startEngineContainer(spec: EngineContainerSpec, signal, onEnded) {
      const name = podName('engine');
      let gone = false;
      let ready = false;
      const remove = () => {
        if (gone) return;
        gone = true;
        void cleanUp(name, false);
      };
      const onAbort = () => {
        if (!gone) log(`${name}: the worker went away, removing the pod`);
        remove();
      };
      signal.addEventListener('abort', onAbort);
      if (signal.aborted) return null;
      try {
        const image = await images.reference(spec.image || AGENT_BASE_IMAGE);
        if (!image) return { problem: 'the image is not in the registry' };
        if (gone) return null;
        await api.createPod(
          engineContainerPod(settings, {
            name,
            project: spec.project,
            image,
            instance,
            cwd: spec.cwd,
            readOnly: spec.readOnly,
          }),
        );
        log(`started ${name} in ${spec.cwd} (${image})${spec.readOnly ? ', read-only' : ''}`);
        const started = await waitStarted(name, () => gone);
        if (!started) return null;
        if (started.terminated) {
          remove();
          return { problem: 'the pod ended as soon as it started' };
        }
      } catch (error) {
        remove();
        return gone && signal.aborted ? null : { problem: (error as Error).message };
      }
      ready = true;
      // The pod ending on its own (it was deleted, evicted or its node went away) ends the lease.
      void (async () => {
        while (!gone) {
          await wait(Math.max(pollMs, 2000));
          const status = await api.podStatus(name).catch(() => undefined);
          if (status === undefined) continue;
          if (gone) return;
          if (status === null || status.terminated) {
            log(`${name} ended`);
            remove();
            if (ready) onEnded();
          }
        }
      })();
      const container: EngineContainer = {
        name,
        remove,
        exec: (exec: EngineExecSpec, events) => {
          const pidFile = execPidFile(randomBytes(6).toString('hex'));
          log(`started a command in ${name}`);
          let exited = false;
          let killed = false;
          const started = api.exec(name, engineExecCommand({ ...exec, pidFile }), {
            stdout: sink((chunk) => events.stdout(chunk)),
            stderr: sink((chunk) => events.stderr(chunk)),
          });
          started.then(
            (run) => {
              if (killed) run.close();
              void run.exit.then((code) => {
                if (exited) return;
                exited = true;
                events.exit({ code, signal: null, outOfMemory: false });
              });
            },
            (error: Error) => {
              if (exited) return;
              exited = true;
              events.error(`the command could not be run in the pod: ${error.message}`);
            },
          );
          // Only this command's process group; the pod stays for the session's next command. Asked for before the
          // group leader has written its pid, the kill finds nothing, so it is asked again until the command has ended.
          const killGroup = () => {
            const killCommand = engineExecKillArgs(name, pidFile).slice(2);
            void api.exec(name, killCommand, { stdout: sink(() => {}), stderr: sink(() => {}) }).catch(() => {});
          };
          const kill = () => {
            if (killed) return;
            killed = true;
            const again = setInterval(() => {
              if (exited) return clearInterval(again);
              killGroup();
            }, 500);
            again.unref();
            killGroup();
          };
          return { kill };
        },
      };
      return container;
    },

    async checkSandbox() {
      const reference = await images.reference(AGENT_BASE_IMAGE);
      if (!reference)
        return { available: false, reason: `The Agent's image ${AGENT_BASE_IMAGE} is not in the registry yet.` };
      return checkSandboxOf(reference);
    },

    async checkLocalLlm(request) {
      const started = Date.now();
      const reference = await images.reference(AGENT_BASE_IMAGE);
      if (!reference)
        return { ok: false, kind: 'unreachable', detail: `${AGENT_BASE_IMAGE} is not in the registry yet` };
      const result = await runCheck(
        localLlmCheckPod(settings, { name: podName('llm-check'), image: reference, instance, ...request }),
      );
      if ('problem' in result) return { ok: false, kind: 'unreachable', detail: result.problem };
      // The log has both streams; curl says nothing on stderr when it succeeds.
      return localLlmReply({ code: result.code, stdout: result.output, stderr: result.output }, request.model, started);
    },

    buildEnvironmentImage: (input, context) => images.buildEnvironmentImage(input, context),
    pruneEnvironmentImages: (keep) => images.pruneEnvironmentImages(keep),
    ensureAgentBase: (input, context) => images.ensureAgentBase(input, context),
    baseImageId: () => images.baseImageId(),

    async screenshot(input, { onPulling, signal }): Promise<ScreenshotReply> {
      const found = options.screenshotImage?.() ?? {
        problem: 'this runner has no published version, so it does not know which screenshot image to use',
      };
      if ('problem' in found) return { ok: false, reason: found.problem };
      const copy = await images.screenshotImage(found.image, onPulling, signal);
      if ('problem' in copy) return { ok: false, reason: copy.problem };
      const ran = await runScreenshots(copy.reference, input.variants, signal);
      if ('problem' in ran) return { ok: false, reason: ran.problem };
      return {
        ok: true,
        pulledMs: copy.pulledMs,
        results: screenshotResults(ran.stdout, input.variants.length, ran.stopped),
      };
    },

    async bindInstance(wanted) {
      // Pods of any runner in the namespace carry the session label; those of another instance are not ours to share with.
      const others = new Set<string>();
      for (const pod of await api.listPods(`${SESSION_LABEL}=1`))
        if (pod.instance && pod.instance !== labelValue(wanted)) others.add(pod.instance);
      for (const image of await images.otherInstances(wanted)) others.add(image);
      if (others.size > 0) {
        return (
          `this namespace or registry path is already used by another DevAILoop instance (${[...others].join(', ')}). Two instances would share the Environment image names and devailoop-agent-base. ` +
          "Give each instance a namespace and a registry path of its own, or remove the other instance's pods and Environment images if it is gone."
        );
      }
      instance = wanted;
      return null;
    },

    async removeLeftovers() {
      const selector = ownSelector(settings);
      const pods = [...(await api.listPods(selector)), ...(await api.listPods(screenshotSelector(settings)))];
      await Promise.all(pods.map((pod) => api.deletePod(pod.name)));
      const secrets = await api.listSecrets(selector);
      await Promise.all(secrets.map((secret) => api.deleteSecret(secret)));
      return { containers: pods.length, images: await images.removeLeftoverCandidates(), baseImages: 0 };
    },

    async busyReason() {
      const pods = [
        ...(await api.listPods(ownSelector(settings))),
        ...(await api.listPods(screenshotSelector(settings))),
      ];
      return pods.length > 0 ? 'a session, command, engine or screenshot pod is still running' : null;
    },
  };
}
