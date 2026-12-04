/**
 * What the worker and the runner say to each other over one connection: the worker's request
 * first, then, for a session, the Claude Code process's input, output and end, each a frame of
 * one type byte, a four-byte length and the payload.
 */
import type { RunnerUpdateReason } from '@devailoop/runner-shared';

export const Frame = {
  /** Worker to runner, first and once: the request, as JSON. */
  request: 0x01,
  /** Worker to runner: bytes for the process's stdin. */
  stdin: 0x02,
  /** Worker to runner: the process's stdin is closed. */
  stdinEnd: 0x03,
  /** Worker to runner: stop the process, with the signal's name. */
  kill: 0x04,
  /** Runner to worker: bytes the process wrote to stdout. */
  stdout: 0x10,
  /** Runner to worker: bytes the process wrote to stderr. */
  stderr: 0x11,
  /** Runner to worker, last: how the process ended, as JSON `{ code, signal }`. */
  exit: 0x12,
  /** Runner to worker, last: the answer to a request that is not a session, as JSON. */
  reply: 0x13,
  /** Runner to worker, last: why the request was refused, as JSON `{ message }`. */
  error: 0x14,
  /** Runner to worker, during a build: output of the build and of the sandbox check, as text. */
  log: 0x15,
} as const;

/**
 * The version of what the worker and the runner say to each other, counted from 1. The runner is
 * the one component customers update by hand, so the protocol is additive: a new request adds 1
 * here, and the worker raises the minimum it needs (`MIN_RUNNER_PROTOCOL_VERSION` in the worker's
 * runner-check.ts) only when it starts sending a request that older runners do not know.
 * Version 1 is every request below, `hello` included. Version 5 adds `screenshot`.
 */
export const RUNNER_PROTOCOL_VERSION = 5;

export type FrameType = (typeof Frame)[keyof typeof Frame];

/** A request the runner accepts. There is nothing else it will do. */
export type RunnerRequest =
  /** Asked first by the worker: which protocol the runner speaks and which published version of the runner image it is. */
  | { kind: 'hello' }
  /**
   * Run Claude Code for one session of a Project, with these arguments, in the runner's own
   * image or, given `image`, in that Project's Environment image, which the runner must have built.
   * Its home is the Project's own, which the runner chooses.
   */
  | {
      kind: 'session';
      cwd: string;
      args: string[];
      env: Record<string, string>;
      project: string;
      projectId?: number;
      image?: string | null;
      /** The runner's engine profile to run; absent means `claude-code`, which is all an older runner knows. */
      engine?: string;
      /**
       * A code review: the runner mounts the working copy read-only (the home stays writable), under the
       * sandbox's own `denyWrite`. An older runner ignores it, and the sandbox alone holds.
       */
      readOnly?: boolean;
    }
  /**
   * Run a shell script (a Project's Test command) in a working copy of `project`, in its
   * Environment image, under `srt` with the session's sandbox rules and no credentials. Output
   * comes as stdout and stderr frames, then an exit frame; the runner kills it after `timeoutMs`.
   */
  | {
      kind: 'command';
      cwd: string;
      script: string;
      timeoutMs: number;
      project: string;
      projectId?: number;
      image?: string | null;
      allowedDomains: string[];
      denyRead: string[];
    }
  /**
   * Protocol 2. Run one command of the new agent engine (whose loop and file tools stay in the worker) in
   * a working copy of `project`, in its Environment image, under `srt` and with no credential. Unlike
   * `command`, the runner decides where it may write (the home and the working copy, or nowhere when
   * `readOnly`, when the working copy is also mounted read-only); the worker can only add to what is closed: `denyRead` and `denyWrite`. An older runner
   * refuses the kind, so the sandbox is never weaker than asked for.
   */
  | {
      kind: 'engine-command';
      cwd: string;
      script: string;
      timeoutMs: number;
      project: string;
      projectId?: number;
      image?: string | null;
      allowedDomains: string[];
      denyRead: string[];
      denyWrite: string[];
      readOnly: boolean;
    }
  /**
   * Protocol 3. A container of its own for one session of the new agent engine, which runs every
   * command of that session (`engine-exec`) instead of one container for each. The connection stays
   * open after the reply `{ handle }` and is the container's lease: when it closes, for whatever reason,
   * the runner removes the container. Made as an `engine-command` container is (the same mounts, no
   * variable of the worker's, the image the runner checked), and fixed for its life: its Project, working
   * directory, `readOnly` and image. A read-only container has the working copy mounted read-only.
   */
  | {
      kind: 'engine-container';
      cwd: string;
      project: string;
      projectId?: number;
      image?: string | null;
      readOnly: boolean;
    }
  /**
   * Protocol 3. One command in the container `handle` names, on a connection of its own, with the
   * frames and the rules of `engine-command`, worked out afresh for this command. Refused when the
   * handle is not of a container whose connection is still open, or when `cwd`, `project` or `readOnly`
   * are not the container's own. There is no image: the container has its own. Kill, time-out or a
   * dropped connection end only this command's process group; the container stays.
   */
  | {
      kind: 'engine-exec';
      handle: string;
      cwd: string;
      script: string;
      timeoutMs: number;
      project: string;
      allowedDomains: string[];
      denyRead: string[];
      denyWrite: string[];
      readOnly: boolean;
    }
  /** Whether the Agent's sandbox can work in the Agent's image. */
  | { kind: 'check-sandbox' }
  /**
   * Build a Project's Environment image from this Dockerfile, with no build context, and check
   * the sandbox in it. The runner chooses the tag and every option; its output comes as log frames.
   */
  | { kind: 'build-image'; projectId: number; dockerfile: string }
  /**
   * Remove the Environment images the runner built that are not listed here, by Project: all of
   * a Project not listed (the keys are Project ids). Never one a session uses, and never a build's candidate.
   */
  | { kind: 'prune-images'; keep: Record<string, string[]> }
  /** The id of devailoop-agent-base, which every Environment builds on. */
  | { kind: 'base-image' }
  /**
   * Make sure devailoop-agent-base is built from the runner's own recipe, with Claude Code at this
   * version, installed from npm and checked against the integrity of each platform's package
   * (`linux-x64`, `linux-arm64`). Does nothing when the base already comes from that recipe; its
   * output comes as log frames.
   */
  | { kind: 'ensure-base-image'; sdkVersion: string; integrity: Record<string, string> }
  /**
   * Tells the runner which DevAILoop instance its worker belongs to. The runner then labels what it
   * makes with it, and refuses when another instance's containers or images are on this Docker host.
   */
  | { kind: 'bind-instance'; instance: string }
  /**
   * Whether a Local LLM answers a Messages API request from a container started as a session's is
   * (same network path), given as the session would reach it: loopback is already host.docker.internal.
   */
  | { kind: 'check-local-llm'; host: string; port: number; model: string }
  /**
   * Protocol 4. Update the runner to the image `<its own repository>@<digest>`, whose version is `version`:
   * checks the image's signature, pulls it by digest and has a helper container replace the runner. The
   * runner takes no new work from the moment it accepts, and answers `swapping` when the helper has started.
   */
  | { kind: 'self-update'; version: string; digest: string }
  /**
   * Protocol 5. Take a screenshot of each of these standalone HTML pages (design variants a model wrote, so
   * untrusted) in a headless browser, in the devailoop-screenshot image, which the runner pulls the first time
   * (a log frame tells the worker it has begun, and the pull goes on if the worker stops waiting). The container
   * has no network and no capability; each page gets 15 seconds. Nothing is stored: the reply carries the PNGs.
   */
  | { kind: 'screenshot'; variants: { html: string }[] };

/** How a `self-update` ended. `busy` marks a `refused` whose only reason is a container or build still running. */
export interface SelfUpdateReply {
  outcome: 'current' | 'swapping' | 'updates-off' | 'signature-failed' | 'refused' | 'failed';
  detail: string;
  busy?: boolean;
}

/** What the swap helper reported once, as the next `hello` tells it: the runner is now this version, or the swap failed. */
export interface LastUpdate {
  outcome: 'updated' | 'failed' | 'refused';
  detail: string;
  /** Why a `refused` update was refused (a Compose install's update helper). */
  reason?: RunnerUpdateReason;
  /** When the helper finished (ISO time); only the Compose update helper tells it. */
  at?: string;
  /** The release the result is for (the digest of the image the helper started from); absent from older helpers. */
  digest?: string;
  version?: string;
}

/** The runner's answer to `engine-container`: the handle `engine-exec` names the container by. */
export interface EngineContainerReply {
  handle: string;
}

/** How a Local LLM answered the check: it did, or it could not be reached, or it refused with an HTTP status. */
export type LocalLlmCheckReply =
  | { ok: true; ms: number; contextLength?: number }
  | { ok: false; kind: 'unreachable'; detail: string }
  | { ok: false; kind: 'http'; status: number; body: string };

/** The line the Local LLM check prints between the Messages API's answer and Ollama's `/api/ps`. */
export const OLLAMA_PS_MARKER = '---api-ps---';

/**
 * The context window Ollama's `/api/ps` reports for a model, or undefined when the body is not
 * JSON, does not list the model (by `name` or `model`, `:latest` implied) or has no usable number.
 */
export function contextLengthFromPs(body: string, model: string): number | undefined {
  let models: unknown;
  try {
    models = (JSON.parse(body) as { models?: unknown }).models;
  } catch {
    return undefined;
  }
  if (!Array.isArray(models)) return undefined;
  const tagged = (name: string) => (name.includes(':') ? name : `${name}:latest`);
  const wanted = tagged(model);
  for (const entry of models as Record<string, unknown>[]) {
    if (!entry || typeof entry !== 'object') continue;
    const names = [entry.name, entry.model].filter((n): n is string => typeof n === 'string');
    const length = entry.context_length;
    if (names.some((n) => tagged(n) === wanted) && typeof length === 'number' && Number.isFinite(length) && length > 0)
      return length;
  }
  return undefined;
}

export type SandboxCheckReply = { available: true } | { available: false; reason: string };

/** How a build ended: the new image's tag and the id of the base it was built on, or why there is none. */
export type BuildImageReply =
  { built: true; image: string; baseImageId: string | null } | { built: false; reason: string };

/** The runner's answer to `hello`: `runnerVersion` is the image's published version (`DEVAILOOP_VERSION`), `dev` when built from source. */
export interface HelloReply {
  protocolVersion: number;
  runnerVersion: string;
  /** Protocol 4: whether the runner may update itself (`DEVAILOOP_RUNNER_UPDATES` is not `off`). Absent from an older runner. */
  updates?: 'on' | 'off';
  /** Which platform the runner runs sessions on (`docker`, `kubernetes`). Absent from a runner that has only Docker. The worker need not act on it, so the protocol version stays. */
  backend?: 'docker' | 'kubernetes';
  /** Protocol 4: the result of the last swap, told once, by the runner that started after it. */
  lastUpdate?: LastUpdate;
  /** An update helper is still working: the runner that answers is not the final verdict yet. */
  swapping?: boolean;
}

/** Whether the runner took the instance, or why it will not serve it. */
export type BindInstanceReply = { ok: true } | { ok: false; reason: string };

/** The images a cleanup removed, by name, or by id for one that had lost its tag. */
export type PruneImagesReply = { removed: string[] };

/** How ensuring devailoop-agent-base ended: it is there (`skipped` when it already was), or why it is not. */
export type EnsureBaseImageReply = { built: true; image: string; skipped: boolean } | { built: false; reason: string };

/**
 * How a `screenshot` ended. `ok` carries one result for each variant, in order: a PNG (base64) or why that variant has
 * none; `pulledMs` is how long the pull this request waited for took, null when the image was already there.
 * Otherwise `reason` says why no variant could be screenshotted (the image could not be pulled, or the browser could not run).
 */
export type ScreenshotReply =
  | { ok: true; pulledMs: number | null; results: ({ png: string } | { error: string })[] }
  | { ok: false; reason: string };

/** The id of devailoop-agent-base, or null when it is not there. */
export type BaseImageReply = { id: string | null };

export function encodeFrame(type: FrameType, payload: Buffer | string = Buffer.alloc(0)): Buffer {
  const body = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;
  const header = Buffer.alloc(5);
  header.writeUInt8(type, 0);
  header.writeUInt32BE(body.length, 1);
  return Buffer.concat([header, body]);
}

/** Frames bigger than this are refused: nothing legitimate comes near it. */
const MAX_FRAME_BYTES = 64 * 1024 * 1024;

/** Turns a stream of bytes back into frames, however they were split on the way. */
export class FrameReader {
  private pending: Buffer = Buffer.alloc(0);

  constructor(private readonly onFrame: (type: number, payload: Buffer) => void) {}

  push(chunk: Buffer): void {
    this.pending = this.pending.length === 0 ? chunk : Buffer.concat([this.pending, chunk]);
    while (this.pending.length >= 5) {
      const length = this.pending.readUInt32BE(1);
      if (length > MAX_FRAME_BYTES) throw new Error(`a frame of ${length} bytes is too big`);
      if (this.pending.length < 5 + length) return;
      const type = this.pending.readUInt8(0);
      const payload = this.pending.subarray(5, 5 + length);
      this.pending = this.pending.subarray(5 + length);
      this.onFrame(type, payload);
    }
  }
}

/** Where the runner listens: `host:port`, or the path of a Unix socket. */
export function connectionOptions(address: string): { host: string; port: number } | { path: string } {
  if (address.startsWith('/')) return { path: address };
  const match = /^(.+):(\d+)$/.exec(address);
  if (!match)
    throw new Error(`"${address}" is not a runner address: write it as host:port or as the path of a socket.`);
  return { host: match[1]!, port: Number(match[2]) };
}
