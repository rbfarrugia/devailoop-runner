import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isRunnerUpdateReason } from '@devailoop/runner-shared';
import type { LastUpdate, SelfUpdateReply } from './protocol';
import type { Docker } from './docker-cli';

/** The label on the swap helper container, whose value is the id of the runner it replaces. */
export const SWAP_LABEL = 'devailoop.runner-swap';
const PROJECT_LABEL = 'com.docker.compose.project';
const VERSION_LABEL = 'org.opencontainers.image.version';
const SOCKET = '/var/run/docker.sock';
export const OIDC_ISSUER = 'https://token.actions.githubusercontent.com';
const SEMVER = /^\d+\.\d+\.\d+$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
/** The published runner image: `ghcr.io/<owner>/devailoop-runner`, with a tag or digest or neither. */
const OWN_IMAGE = /^(ghcr\.io\/([a-z0-9][a-z0-9._-]*)\/devailoop-runner)(?::[\w.-]+)?(?:@sha256:[0-9a-f]{64})?$/;

export type CosignResult = { code: number; stdout: string; stderr: string };
/** Runs `cosign` with these arguments. Replaced in tests. */
export type Cosign = (args: string[]) => Promise<CosignResult>;

export const realCosign: Cosign = (args) =>
  new Promise((resolve) => {
    execFile(
      'cosign',
      args,
      {
        timeout: 120_000,
        maxBuffer: 8 * 1024 * 1024,
        // Only what cosign needs; its TUF cache goes where the runner may write.
        env: { PATH: process.env.PATH ?? '', HOME: tmpdir(), TUF_ROOT: join(tmpdir(), 'devailoop-tuf') },
      },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
        resolve({ code, stdout, stderr: error && !stderr ? error.message : stderr });
      },
    );
  });

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The signing identity the image must have: the `images.yml` workflow of any repository of the image's
 * owner, run for a `runner-v<semver>` tag. The owner is escaped, compared without regard to case (ghcr
 * names are lower case, the certificate keeps GitHub's casing) and both ends are anchored.
 */
export function signingIdentityRegexp(owner: string): string {
  return `^https://github\\.com/(?i:${escapeRegExp(owner)})/[^/]+/\\.github/workflows/images\\.yml@refs/tags/runner-v\\d+\\.\\d+\\.\\d+$`;
}

/** Whether cosign failed because its TUF repository could not be fetched, not because the check failed. */
export function isTufFetchFailure(stderr: string): boolean {
  const names = /\btuf\b|tuf-repo|root\.json|sigstore\.dev|updating local metadata/i.test(stderr);
  const network =
    /dial tcp|no such host|i\/o timeout|timed out|timeout|connection refused|network is unreachable|TLS handshake|EOF|temporary failure|lookup /i.test(
      stderr,
    );
  return names && network;
}

/** Whether version `a` is older than `b`, both `major.minor.patch`. */
export function isOlderVersion(a: string, b: string): boolean {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! < y[i]!;
  return false;
}

export interface SelfUpdateDeps {
  docker: Docker;
  /** `DEVAILOOP_RUNNER_UPDATES`, `DOCKER_HOST` and `DEVAILOOP_VERSION`. */
  env: Record<string, string | undefined>;
  /** The runner's own container id (its host name). */
  self: string;
  cosign: Cosign;
  /** The built-in Sigstore root, used only when the online one cannot be fetched. */
  trustedRoot: string;
  /** Why work is under way (a session, command or build), or null. */
  busy: () => Promise<string | null>;
  log?: (line: string) => void;
}

export interface SelfUpdater {
  updates(): 'on' | 'off';
  /** True from the moment an update is accepted until it is refused or fails: the runner starts no new work. */
  updating(): boolean;
  /** The result of the last swap, until the next `self-update` starts a helper; undefined when there is none, or the helper is still running. */
  takeLastUpdate(): Promise<LastUpdate | undefined>;
  /** Whether an update helper is still working, as of the last `takeLastUpdate`. */
  helperRunning(): boolean;
  request(version: string, digest: string): Promise<SelfUpdateReply>;
}

/** Updates are on unless `DEVAILOOP_RUNNER_UPDATES` is `off` (any case). */
export const updatesFrom = (env: Record<string, string | undefined>): 'on' | 'off' =>
  env.DEVAILOOP_RUNNER_UPDATES?.trim().toLowerCase() === 'off' ? 'off' : 'on';

const firstLine = (text: string) => text.trim().split('\n').find(Boolean) ?? '';

/** What the swap helper's last line of output says, as a result for `hello`. */
export function parseSwapResult(logs: string, exitCode: number): LastUpdate {
  const last = logs.trim().split('\n').pop() ?? '';
  try {
    const result = JSON.parse(last) as {
      outcome?: string;
      detail?: string;
      restored?: boolean;
      reason?: unknown;
      at?: unknown;
      digest?: unknown;
      version?: unknown;
    };
    const at = {
      ...(typeof result.at === 'string' && !Number.isNaN(Date.parse(result.at)) ? { at: result.at } : {}),
      ...(typeof result.digest === 'string' ? { digest: result.digest } : {}),
      ...(typeof result.version === 'string' ? { version: result.version } : {}),
    };
    if (result.outcome === 'ok') return { outcome: 'updated', detail: result.detail ?? 'updated', ...at };
    if (result.outcome === 'refused')
      return {
        outcome: 'refused',
        detail: result.detail ?? 'the update was refused',
        ...(isRunnerUpdateReason(result.reason) ? { reason: result.reason } : {}),
        ...at,
      };
    if (result.outcome === 'failed')
      return {
        outcome: 'failed',
        detail: `${(result.detail ?? 'the swap failed').replace(/[.\s]+$/, '')}${result.restored ? '. The old runner was restored.' : ''}`,
        ...at,
      };
  } catch {
    // Falls through to the exit code.
  }
  return {
    outcome: 'failed',
    detail: `the update helper ended with exit code ${exitCode} and no result${last ? `: ${last.slice(0, 200)}` : ''}`,
  };
}

export function createSelfUpdater(deps: SelfUpdateDeps): SelfUpdater {
  const { docker, env } = deps;
  const log = deps.log ?? (() => {});
  let updating = false;

  /** A refusal, which also lets the runner serve again. */
  const refuse = (detail: string, extra: Partial<SelfUpdateReply> = {}): SelfUpdateReply => {
    updating = false;
    return { outcome: 'refused', detail, ...extra };
  };
  const fail = (outcome: 'failed' | 'signature-failed', detail: string): SelfUpdateReply => {
    updating = false;
    return { outcome, detail };
  };

  async function helpers(): Promise<{ id: string; state: string }[]> {
    const listed = await docker.exec([
      'ps',
      '--all',
      '--no-trunc',
      '--filter',
      `label=${SWAP_LABEL}`,
      '--format',
      '{{.ID}} {{.State}}',
    ]);
    if (listed.code !== 0) throw new Error(`the containers could not be listed: ${firstLine(listed.stderr)}`);
    return listed.stdout
      .split('\n')
      .map((line) => line.trim().split(' '))
      .filter(([id]) => Boolean(id))
      .map(([id, state]) => ({ id: id!, state: state ?? '' }));
  }

  let lastUpdate: LastUpdate | undefined;
  let helperUnderWay = false;
  async function takeLastUpdate(): Promise<LastUpdate | undefined> {
    try {
      helperUnderWay = false;
      for (const { id, state } of await helpers()) {
        if (state === 'running' || state === 'created' || state === 'restarting') {
          helperUnderWay = true;
          continue;
        }
        const logs = await docker.exec(['logs', '--tail', '5', id]);
        const exit = await docker.exec(['inspect', '--format', '{{.State.ExitCode}}', id]);
        // The helper wrote its result to stdout; Docker keeps both streams apart.
        lastUpdate = parseSwapResult(logs.stdout || logs.stderr, Number(exit.stdout.trim()) || 0);
        // This process is still alive, so the swap did not replace it: it serves again.
        updating = false;
        await docker.exec(['rm', '--force', id]);
      }
    } catch (error) {
      log(`could not read the swap helper's result: ${(error as Error).message}`);
    }
    return lastUpdate;
  }

  async function request(version: string, digest: string): Promise<SelfUpdateReply> {
    if (updatesFrom(env) === 'off')
      return { outcome: 'updates-off', detail: 'DEVAILOOP_RUNNER_UPDATES=off is set for this runner' };
    if (updating) return { outcome: 'refused', detail: 'an update is already under way', busy: true };
    if (typeof version !== 'string' || !SEMVER.test(version) || typeof digest !== 'string' || !DIGEST.test(digest))
      return { outcome: 'refused', detail: 'the version must be major.minor.patch and the digest sha256:<64 hex>' };
    if (env.DOCKER_HOST && env.DOCKER_HOST !== `unix://${SOCKET}`)
      return { outcome: 'refused', detail: `DOCKER_HOST is ${env.DOCKER_HOST}, not the local socket ${SOCKET}` };
    const own = (env.DEVAILOOP_VERSION ?? '').trim();
    if (!SEMVER.test(own)) return { outcome: 'refused', detail: 'not a published runner image (a development build)' };

    // 1. The own repository, from the container's image reference, under Compose.
    const inspected = await docker.exec(['container', 'inspect', deps.self]);
    let container: {
      Image: string;
      Config: { Image: string; Labels?: Record<string, string> | null };
      Mounts?: { Destination: string; Source: string; Type: string }[];
    };
    try {
      if (inspected.code !== 0) throw new Error(firstLine(inspected.stderr));
      container = (JSON.parse(inspected.stdout) as (typeof container)[])[0]!;
    } catch (error) {
      return {
        outcome: 'refused',
        detail: `the runner's own container could not be inspected: ${(error as Error).message}`,
      };
    }
    const match = OWN_IMAGE.exec(container.Config.Image);
    if (!match) return { outcome: 'refused', detail: 'not a published runner image' };
    const [, repository, owner] = match as unknown as [string, string, string];
    if (!container.Config.Labels?.[PROJECT_LABEL])
      return { outcome: 'refused', detail: 'not started by Docker Compose' };
    const socket = container.Mounts?.find((mount) => mount.Destination === SOCKET && mount.Type === 'bind');
    if (!socket) return { outcome: 'refused', detail: `the runner has no ${SOCKET} mounted from the host` };
    const reference = `${repository}@${digest}`;

    // 2. Already on this digest.
    const ownDigests = await docker.exec(['image', 'inspect', '--format', '{{json .RepoDigests}}', container.Image]);
    if (ownDigests.code === 0) {
      try {
        if ((JSON.parse(ownDigests.stdout) as string[] | null)?.includes(reference))
          return { outcome: 'current', detail: `already running ${reference}` };
      } catch {
        // Not readable: the checks below go on.
      }
    }

    // 3. No helper from before.
    try {
      const present = await helpers();
      if (present.length > 0)
        return { outcome: 'refused', detail: 'an update helper container already exists', busy: true };
    } catch (error) {
      return { outcome: 'refused', detail: (error as Error).message };
    }

    // 4. From here on the runner starts no new work, until it is refused or fails.
    updating = true;
    // 5. Nothing running.
    const busy = await deps.busy().catch((error: Error) => `could not tell what is running: ${error.message}`);
    if (busy) return refuse(busy, { busy: true });

    // 6. The signature, online first.
    const verify = (extra: string[]) =>
      deps.cosign([
        'verify',
        ...extra,
        '--certificate-oidc-issuer',
        OIDC_ISSUER,
        '--certificate-identity-regexp',
        signingIdentityRegexp(owner),
        reference,
      ]);
    let checked = await verify([]);
    if (checked.code !== 0 && isTufFetchFailure(checked.stderr)) {
      log("Sigstore's root could not be fetched; checking against the built-in root");
      checked = await verify(['--trusted-root', deps.trustedRoot]);
    }
    if (checked.code !== 0)
      return fail(
        'signature-failed',
        `the signature of ${reference} could not be verified: ${firstLine(checked.stderr) || `cosign exited with ${checked.code}`}. The runner needs a manual update.`,
      );

    // 7. Pull by digest.
    const pulled = await docker.exec(['pull', reference], { timeoutMs: 10 * 60_000 });
    if (pulled.code !== 0) return fail('failed', `${reference} could not be pulled: ${firstLine(pulled.stderr)}`);

    // 8. The label of the signed image, not the request, says which version it is.
    const labelled = await docker.exec([
      'image',
      'inspect',
      '--format',
      `{{ index .Config.Labels "${VERSION_LABEL}" }}`,
      reference,
    ]);
    const target = labelled.stdout.trim();
    if (labelled.code !== 0 || !SEMVER.test(target))
      return refuse(`${reference} has no version label, so it cannot be told whether it is older`);
    if (isOlderVersion(target, own))
      return refuse(`${reference} is version ${target}, older than this runner (${own})`);

    // 9. The helper.
    const user = await docker.exec([
      'inspect',
      '--format',
      '{{.Config.User}}\t{{range .HostConfig.GroupAdd}}{{.}} {{end}}',
      deps.self,
    ]);
    const [runAs = '', groups = ''] = user.stdout.replace(/\n$/, '').split('\t');
    const started = await docker.exec([
      'run',
      '--detach',
      '--name',
      `devailoop-runner-swap-${randomBytes(4).toString('hex')}`,
      '--label',
      `${SWAP_LABEL}=${deps.self}`,
      '--volume',
      `${socket.Source}:${SOCKET}`,
      ...(runAs ? ['--user', runAs] : []),
      ...groups
        .split(' ')
        .filter(Boolean)
        .flatMap((group) => ['--group-add', group]),
      '--entrypoint',
      'node',
      reference,
      '/app/dist/swap.js',
      deps.self,
      reference,
    ]);
    if (started.code !== 0)
      return fail('failed', `the update helper could not be started: ${firstLine(started.stderr)}`);
    // The last swap's result is told on every `hello` until here, so that no one's `hello` takes it from the others.
    lastUpdate = undefined;
    log(`updating to ${target} (${reference})`);
    return { outcome: 'swapping', detail: `replacing this runner with version ${target}` };
  }

  return {
    updates: () => updatesFrom(env),
    updating: () => updating,
    takeLastUpdate,
    helperRunning: () => helperUnderWay,
    request,
  };
}
