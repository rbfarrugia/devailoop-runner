import { randomBytes } from 'node:crypto';
import { type Server, type Socket, createServer } from 'node:net';
import {
  AGENT_BASE_IMAGE,
  PROJECT_CODE_PATTERN,
  createLogger,
  environmentProblem,
  isEnvironmentImageOf,
} from '@devailoop/runner-shared';
import { type EnsureBaseImageInput, ensureBaseImageProblem } from './agent-base';
import { PULLING_LOG, screenshotProblem } from './screenshot';
import type { ContainerBackend, EngineContainer, RunEvents } from './backend';
import { allowedEnv, commandListsProblem, cwdProblem, localLlmCheckProblem } from './request-checks';
import { type EngineProfile, profileOf } from './engines';
import { keepListProblem } from './images';
import {
  type BaseImageReply,
  type BindInstanceReply,
  type EngineContainerReply,
  Frame,
  FrameReader,
  type HelloReply,
  RUNNER_PROTOCOL_VERSION,
  type RunnerRequest,
  encodeFrame,
} from './protocol';
import type { SelfUpdater } from './self-update';

export interface RunnerServerOptions {
  /** Where sessions, commands and builds run. */
  backend: ContainerBackend;
  log?: (line: string) => void;
  /** Makes the updater, given what it must ask of the runner: whether it is busy, and where to log. */
  updater: (hooks: { busy: () => Promise<string | null>; log: (line: string) => void }) => SelfUpdater;
}

const runnerLog = createLogger('runner');

/** Whether a value is a Project's id, as the runner takes it from a request. */
const isProjectId = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

type FrameHandler = { onFrame?: (type: number, payload: Buffer) => void };

/**
 * The runner: the only part of DevAILoop that may start containers. It does only what a request names, and
 * checks every request before its backend runs it, so a caller cannot widen what a container may do.
 */
export function createRunnerServer(options: RunnerServerOptions): Server {
  const { backend } = options;
  const log = options.log ?? ((line: string) => runnerLog.info(line));
  // The instance the worker belongs to, once it has said.
  let instance: string | undefined;
  // Requests that run a container or a build, until their connection ends: an update waits for none.
  let activeWork = 0;
  const busy = async (): Promise<string | null> => {
    if (activeWork > 0) return 'a session, command or build is still being served';
    return backend.busyReason();
  };
  const updater = options.updater({ busy, log });

  const refuseWith = (socket: Socket, message: string) =>
    socket.end(encodeFrame(Frame.error, JSON.stringify({ message })));

  async function bindInstance(wanted: unknown): Promise<BindInstanceReply> {
    if (typeof wanted !== 'string' || !/^[A-Za-z0-9-]{8,64}$/.test(wanted))
      return { ok: false, reason: 'the instance must be named by its id' };
    if (instance === wanted) return { ok: true };
    if (instance !== undefined) {
      return {
        ok: false,
        reason: `this runner already serves another DevAILoop instance (${instance}); each instance needs a runner of its own`,
      };
    }
    const reason = await backend.bindInstance(wanted);
    if (reason !== null) return { ok: false, reason };
    instance = wanted;
    return { ok: true };
  }

  /**
   * Why a session may not run in the image it asks for, or null. With none it runs in the
   * backend's default image; otherwise only in its own Project's Environment image, as this runner
   * named and labelled it, never in an image of anyone else's choosing.
   */
  async function imageProblem(
    request: Extract<RunnerRequest, { kind: 'session' | 'command' | 'engine-command' | 'engine-container' }>,
  ): Promise<string | null> {
    const { image, project, projectId } = request;
    if (image === undefined || image === null || image === backend.defaultImage) return null;
    if (typeof image !== 'string') return 'the image must be named';
    if (!isProjectId(projectId)) return 'a session in an Environment image must name its Project by its id';
    if (!isEnvironmentImageOf(projectId, image))
      return `${image} is not an Environment image of ${project}, which the runner would have built`;
    return backend.environmentImageProblem(image, projectId, project);
  }

  /** Looks at the image a request names, and says on the socket why it may not be used. Whether to go on. */
  async function imageAllowed(
    socket: Socket,
    request: Extract<RunnerRequest, { kind: 'session' | 'command' | 'engine-command' | 'engine-container' }>,
  ): Promise<boolean> {
    let imageRefused: string | null;
    try {
      imageRefused = await imageProblem(request);
    } catch (error) {
      imageRefused = `the image could not be looked at: ${(error as Error).message}`;
    }
    if (imageRefused) {
      refuseWith(socket, imageRefused);
      return false;
    }
    return !socket.destroyed;
  }

  /** Passes a container's output on to the worker's connection. */
  const outputTo = (socket: Socket): Pick<RunEvents, 'stdout' | 'stderr'> => ({
    stdout: (chunk) => void socket.write(encodeFrame(Frame.stdout, chunk)),
    stderr: (chunk) => void socket.write(encodeFrame(Frame.stderr, chunk)),
  });

  async function serveSession(
    socket: Socket,
    request: Extract<RunnerRequest, { kind: 'session' }>,
    reader: FrameHandler,
  ) {
    // What the worker sends while the image is looked at is kept, and handed on once the container is started.
    const early: [number, Buffer][] = [];
    reader.onFrame = (type, payload) => void early.push([type, payload]);
    const refuse = (message: string) => refuseWith(socket, message);

    // The Project decides the Agent's home and which working copies are its own, so a session without one has none to be given.
    let profile: EngineProfile;
    try {
      profile = profileOf(request.engine);
    } catch (error) {
      return refuse((error as Error).message);
    }
    if (typeof request.project !== 'string' || !PROJECT_CODE_PATTERN.test(request.project)) {
      return refuse('a session must name its Project by its code');
    }
    const problem = cwdProblem(request.cwd, request.project);
    if (problem || !Array.isArray(request.args) || request.args.some((arg) => typeof arg !== 'string')) {
      return refuse(problem ?? 'the arguments must be a list of strings');
    }
    if (!(await imageAllowed(socket, request))) return;

    let ended = false;
    const run = backend.runSession(
      {
        project: request.project,
        image: request.image || undefined,
        cwd: request.cwd,
        env: allowedEnv(request.env ?? {}, profile),
        args: request.args,
        profile,
        readOnly: request.readOnly === true,
      },
      {
        ...outputTo(socket),
        error: (message) => {
          ended = true;
          refuse(message);
        },
        exit: ({ code, signal }) => {
          ended = true;
          socket.end(encodeFrame(Frame.exit, JSON.stringify({ code, signal })));
        },
      },
    );

    const onFrame = (type: number, payload: Buffer) => {
      if (type === Frame.stdin) run.write(payload);
      else if (type === Frame.stdinEnd) run.end();
      else if (type === Frame.kill) run.signal(payload.toString('utf8'));
    };
    for (const [type, payload] of early) onFrame(type, payload);
    reader.onFrame = onFrame;
    // The worker went away, or gave up on the session: its container goes too.
    const onClose = () => {
      if (!ended) {
        log(`${run.name}: the worker went away, removing the container`);
        run.remove();
      }
    };
    if (socket.destroyed) onClose();
    else socket.on('close', onClose);
  }

  /** Runs a Project's command in a container of its own, streaming the output, until it ends or its time is up. */
  async function serveCommand(
    socket: Socket,
    request: Extract<RunnerRequest, { kind: 'command' | 'engine-command' }>,
    reader: FrameHandler,
  ) {
    const early: [number, Buffer][] = [];
    reader.onFrame = (type, payload) => void early.push([type, payload]);
    const refuse = (message: string) => refuseWith(socket, message);
    if (typeof request.project !== 'string' || !PROJECT_CODE_PATTERN.test(request.project))
      return refuse('a command must name its Project by its code');
    const problem =
      cwdProblem(request.cwd, request.project) ??
      commandListsProblem(
        request.kind === 'engine-command'
          ? { ...request, denyWrite: request.denyWrite, readOnly: request.readOnly }
          : request,
      );
    if (problem) return refuse(problem);
    if (!(await imageAllowed(socket, request))) return;

    let ended = false;
    let timer: NodeJS.Timeout | undefined;
    const run = backend.runCommand(
      {
        project: request.project,
        image: request.image || undefined,
        cwd: request.cwd,
        script: request.script,
        allowedDomains: request.allowedDomains,
        denyRead: request.denyRead,
        ...(request.kind === 'engine-command' ? { denyWrite: request.denyWrite, readOnly: request.readOnly } : {}),
      },
      {
        ...outputTo(socket),
        error: (message) => {
          ended = true;
          clearTimeout(timer);
          refuse(message);
        },
        exit: ({ code, signal }) => {
          ended = true;
          clearTimeout(timer);
          socket.end(encodeFrame(Frame.exit, JSON.stringify({ code, signal })));
        },
      },
    );
    // Time is up: the container is removed, which ends the run and so the exit frame.
    timer = setTimeout(() => {
      log(`${run.name}: out of time, removing the container`);
      run.remove();
    }, request.timeoutMs);
    const onFrame = (type: number) => {
      if (type === Frame.kill) run.remove();
    };
    for (const [type] of early) onFrame(type);
    reader.onFrame = onFrame;
    const onClose = () => {
      if (!ended) {
        clearTimeout(timer);
        run.remove();
      }
    };
    if (socket.destroyed) onClose();
    else socket.on('close', onClose);
  }

  // The session containers of the new engine that are alive, by the handle `engine-exec` names them by. A container is
  // here only while the connection that asked for it is open.
  const engineContainers = new Map<
    string,
    { container: EngineContainer; project: string; cwd: string; readOnly: boolean }
  >();

  /**
   * One session's container of the new engine. The connection is its lease: the reply names the handle, and the
   * container is removed when the connection closes (the worker went away, or the session ended).
   */
  async function serveEngineContainer(
    socket: Socket,
    request: Extract<RunnerRequest, { kind: 'engine-container' }>,
    reader: FrameHandler,
  ) {
    reader.onFrame = () => {};
    const refuse = (message: string) => refuseWith(socket, message);
    if (typeof request.project !== 'string' || !PROJECT_CODE_PATTERN.test(request.project))
      return refuse('a container must name its Project by its code');
    const problem =
      cwdProblem(request.cwd, request.project) ??
      (typeof request.readOnly === 'boolean' ? null : 'readOnly must be true or false');
    if (problem) return refuse(problem);
    if (!(await imageAllowed(socket, request))) return;

    const handle = randomBytes(16).toString('hex');
    const abort = new AbortController();
    let container: EngineContainer | undefined;
    // Whatever way the connection ends, the container goes.
    const release = () => {
      abort.abort();
      engineContainers.delete(handle);
      container?.remove();
    };
    socket.on('close', release);
    const started = await backend.startEngineContainer(
      { project: request.project, image: request.image || undefined, cwd: request.cwd, readOnly: request.readOnly },
      abort.signal,
      () => {
        engineContainers.delete(handle);
        socket.end();
      },
    );
    if (started === null) return;
    if ('problem' in started) return refuse(started.problem);
    container = started;
    if (abort.signal.aborted || socket.destroyed) return release();
    engineContainers.set(handle, {
      container,
      project: request.project,
      cwd: request.cwd,
      readOnly: request.readOnly,
    });
    socket.write(encodeFrame(Frame.reply, JSON.stringify({ handle } satisfies EngineContainerReply)));
  }

  /** Runs one command in a session container, streaming the output, until it ends, its time is up or its connection closes. */
  async function serveEngineExec(
    socket: Socket,
    request: Extract<RunnerRequest, { kind: 'engine-exec' }>,
    reader: FrameHandler,
  ) {
    const early: [number, Buffer][] = [];
    reader.onFrame = (type, payload) => void early.push([type, payload]);
    const refuse = (message: string) => refuseWith(socket, message);
    const entry = typeof request.handle === 'string' ? engineContainers.get(request.handle) : undefined;
    if (!entry) return refuse('there is no such container, or its connection has closed');
    // The container's key is fixed when it starts: a command for another Project, directory or mode is not its own.
    if (request.project !== entry.project || request.cwd !== entry.cwd || request.readOnly !== entry.readOnly)
      return refuse("the command's Project, working directory and readOnly must be the container's own");
    const problem = commandListsProblem(request);
    if (problem) return refuse(problem);
    if (socket.destroyed) return;

    let ended = false;
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    const run = entry.container.exec(
      {
        project: request.project,
        cwd: request.cwd,
        script: request.script,
        allowedDomains: request.allowedDomains,
        denyRead: request.denyRead,
        denyWrite: request.denyWrite,
        readOnly: request.readOnly,
      },
      {
        ...outputTo(socket),
        error: (message) => {
          ended = true;
          clearTimeout(timer);
          refuse(message);
        },
        exit: ({ code, signal }) => {
          ended = true;
          clearTimeout(timer);
          // The group's kill shows as an exit code of the shell (9), not as a signal: a command out of time is told as killed.
          socket.end(
            encodeFrame(Frame.exit, JSON.stringify(timedOut ? { code: null, signal: 'SIGKILL' } : { code, signal })),
          );
        },
      },
    );
    timer = setTimeout(() => {
      log(`${entry.container.name}: a command is out of time, killing it`);
      timedOut = true;
      run.kill();
    }, request.timeoutMs);
    const onFrame = (type: number) => {
      if (type === Frame.kill) run.kill();
    };
    for (const [type] of early) onFrame(type);
    reader.onFrame = onFrame;
    const onClose = () => {
      if (!ended) {
        clearTimeout(timer);
        run.kill();
      }
    };
    if (socket.destroyed) onClose();
    else socket.on('close', onClose);
  }

  /**
   * Why a request that makes something may not be served, or null. Requests carry the instance
   * their worker belongs to, so a runner that restarted binds again by itself and never makes
   * anything without the instance label.
   */
  async function instanceProblem(request: RunnerRequest): Promise<string | null> {
    const sent = (request as { instance?: unknown }).instance;
    if (sent !== undefined) {
      const bound = await bindInstance(sent);
      return bound.ok ? null : bound.reason;
    }
    return instance === undefined
      ? 'the runner does not know which DevAILoop instance this worker belongs to; restart the worker'
      : null;
  }

  /** Makes the backend's progress text into log frames, for as long as the worker is there. */
  const logFrames = (socket: Socket) => {
    const abort = new AbortController();
    socket.on('close', () => abort.abort());
    if (socket.destroyed) abort.abort();
    return {
      signal: abort.signal,
      say: (text: string) => {
        if (!socket.destroyed) socket.write(encodeFrame(Frame.log, text));
      },
    };
  };

  /** Makes devailoop-agent-base from the runner's own recipe unless the image of that name already comes from it. */
  async function serveEnsureBase(socket: Socket, request: Extract<RunnerRequest, { kind: 'ensure-base-image' }>) {
    const problem = ensureBaseImageProblem(request);
    if (problem) return refuseWith(socket, problem);
    const input = request as EnsureBaseImageInput;
    const reply = await backend.ensureAgentBase(input, logFrames(socket));
    if (!reply) return;
    log(
      reply.built
        ? `${AGENT_BASE_IMAGE} ${reply.skipped ? 'is already' : 'was built for'} Claude Code ${input.sdkVersion}`
        : `building ${AGENT_BASE_IMAGE} failed: ${reply.reason}`,
    );
    socket.end(encodeFrame(Frame.reply, JSON.stringify(reply)));
  }

  /** Takes the screenshots, telling the worker when a pull begins. The pull is the backend's, so it outlives the worker's wait. */
  async function serveScreenshot(socket: Socket, request: Extract<RunnerRequest, { kind: 'screenshot' }>) {
    const problem = screenshotProblem(request);
    if (problem) return refuseWith(socket, problem);
    const { signal } = logFrames(socket);
    const reply = await backend.screenshot(
      { variants: request.variants.map(({ html }) => ({ html })) },
      {
        signal,
        onPulling: () => {
          if (!socket.destroyed) socket.write(encodeFrame(Frame.log, PULLING_LOG));
        },
      },
    );
    log(reply.ok ? `took ${reply.results.length} screenshot(s)` : `screenshots failed: ${reply.reason}`);
    if (!socket.destroyed) socket.end(encodeFrame(Frame.reply, JSON.stringify(reply)));
  }

  async function serveBuild(socket: Socket, request: Extract<RunnerRequest, { kind: 'build-image' }>) {
    const { projectId, dockerfile } = request;
    if (!isProjectId(projectId)) return refuseWith(socket, 'the build must name a Project by its id');
    const problem = typeof dockerfile === 'string' ? environmentProblem(dockerfile) : 'the Dockerfile must be text';
    if (problem) return refuseWith(socket, problem);

    const reply = await backend.buildEnvironmentImage({ projectId, dockerfile }, logFrames(socket));
    if (reply === null) return;
    if ('refused' in reply) return refuseWith(socket, reply.refused);
    log(`build for Project ${projectId} ${reply.built ? `made ${reply.image}` : `failed: ${reply.reason}`}`);
    socket.end(encodeFrame(Frame.reply, JSON.stringify(reply)));
  }

  return createServer((socket) => {
    socket.on('error', () => {});
    const state: { onFrame?: (type: number, payload: Buffer) => void } = {};
    const reader = new FrameReader((type, payload) => {
      if (state.onFrame) return state.onFrame(type, payload);
      if (type !== Frame.request) {
        socket.destroy();
        return;
      }
      // Until the request is dealt with, nothing else from this connection is taken.
      state.onFrame = () => {};
      let request: RunnerRequest;
      try {
        request = JSON.parse(payload.toString('utf8')) as RunnerRequest;
      } catch {
        socket.end(encodeFrame(Frame.error, JSON.stringify({ message: 'the request is not JSON' })));
        return;
      }
      const failed = (error: Error) => {
        if (!socket.destroyed) socket.end(encodeFrame(Frame.error, JSON.stringify({ message: error.message })));
      };
      if (
        updater.updating() &&
        (request.kind === 'session' ||
          request.kind === 'command' ||
          request.kind === 'engine-command' ||
          request.kind === 'engine-container' ||
          request.kind === 'build-image' ||
          request.kind === 'screenshot' ||
          request.kind === 'ensure-base-image')
      )
        return void socket.end(
          encodeFrame(Frame.error, JSON.stringify({ message: 'the runner is updating itself and takes no new work' })),
        );
      if (
        request.kind === 'session' ||
        request.kind === 'command' ||
        request.kind === 'build-image' ||
        request.kind === 'screenshot' ||
        request.kind === 'ensure-base-image' ||
        request.kind === 'engine-container' ||
        request.kind === 'engine-command'
      ) {
        activeWork++;
        socket.on('close', () => void activeWork--);
      }
      const makes =
        request.kind === 'session' ||
        request.kind === 'command' ||
        request.kind === 'engine-command' ||
        request.kind === 'engine-container' ||
        request.kind === 'build-image' ||
        request.kind === 'check-local-llm';
      if (makes) {
        // What the worker sends while the instance is looked at is held, then handed to whatever serves the request.
        const held: [number, Buffer][] = [];
        state.onFrame = (type, payload) => void held.push([type, payload]);
        instanceProblem(request).then((why) => {
          if (why) return void socket.end(encodeFrame(Frame.error, JSON.stringify({ message: why })));
          dispatch(request);
          for (const [type, payload] of held) state.onFrame?.(type, payload);
        }, failed);
      } else dispatch(request);

      function dispatch(request: RunnerRequest) {
        if (request.kind === 'session') {
          serveSession(socket, request, state).catch(failed);
        } else if (request.kind === 'command' || request.kind === 'engine-command') {
          serveCommand(socket, request, state).catch(failed);
        } else if (request.kind === 'engine-container') {
          serveEngineContainer(socket, request, state).catch(failed);
        } else if (request.kind === 'engine-exec') {
          serveEngineExec(socket, request, state).catch(failed);
        } else if (request.kind === 'hello') {
          updater.takeLastUpdate().then((lastUpdate) => {
            const reply: HelloReply = {
              protocolVersion: RUNNER_PROTOCOL_VERSION,
              runnerVersion: process.env.DEVAILOOP_VERSION?.trim() || 'dev',
              updates: updater.updates(),
              backend: backend.kind,
              ...(lastUpdate ? { lastUpdate } : {}),
              ...(updater.helperRunning() ? { swapping: true } : {}),
            };
            socket.end(encodeFrame(Frame.reply, JSON.stringify(reply)));
          }, failed);
        } else if (request.kind === 'self-update') {
          updater
            .request(request.version, request.digest)
            .then((reply) => socket.end(encodeFrame(Frame.reply, JSON.stringify(reply))), failed);
        } else if (request.kind === 'check-sandbox') {
          backend.checkSandbox().then((reply) => socket.end(encodeFrame(Frame.reply, JSON.stringify(reply))), failed);
        } else if (request.kind === 'check-local-llm') {
          const problem = localLlmCheckProblem(request);
          if (problem) return void socket.end(encodeFrame(Frame.error, JSON.stringify({ message: problem })));
          backend
            .checkLocalLlm(request)
            .then((reply) => socket.end(encodeFrame(Frame.reply, JSON.stringify(reply))), failed);
        } else if (request.kind === 'build-image') {
          serveBuild(socket, request).catch(failed);
        } else if (request.kind === 'prune-images') {
          const problem = keepListProblem(request.keep);
          if (problem) return void socket.end(encodeFrame(Frame.error, JSON.stringify({ message: problem })));
          backend
            .pruneEnvironmentImages(request.keep)
            .then((reply) => socket.end(encodeFrame(Frame.reply, JSON.stringify(reply))), failed);
        } else if (request.kind === 'bind-instance') {
          bindInstance(request.instance).then(
            (reply) => socket.end(encodeFrame(Frame.reply, JSON.stringify(reply))),
            failed,
          );
        } else if (request.kind === 'screenshot') {
          serveScreenshot(socket, request).catch(failed);
        } else if (request.kind === 'ensure-base-image') {
          serveEnsureBase(socket, request).catch(failed);
        } else if (request.kind === 'base-image') {
          backend
            .baseImageId()
            .then(
              (id) => socket.end(encodeFrame(Frame.reply, JSON.stringify({ id } satisfies BaseImageReply))),
              failed,
            );
        } else {
          socket.end(encodeFrame(Frame.error, JSON.stringify({ message: 'the runner does not do that' })));
        }
      }
    });
    socket.on('data', (chunk: Buffer) => {
      try {
        reader.push(chunk);
      } catch {
        socket.destroy();
      }
    });
  });
}
