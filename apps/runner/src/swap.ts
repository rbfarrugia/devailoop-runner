// The swap helper: a short-lived container started from the new runner image (bundled as dist/swap.js). It
// recreates the runner's own container from that image through the Docker Engine API, keeping what the
// container was started with, and puts the old container back if anything fails. Its last line of output is
// its result, which the runner that starts afterwards reads (src/self-update.ts).
//
//   node /app/dist/swap.js <container id> <image reference>
import { randomBytes } from 'node:crypto';
import { request } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import type { RunnerUpdateReason } from '@devailoop/runner-shared';
import { type ComposeUpdateInput, type Run, foldersOf, isSplitLayout, isWindowsPath, realRuns } from './compose-update';

type Json = Record<string, unknown>;

/** How the helper talks to the Docker Engine. Replaced in tests. */
export interface EngineApi {
  call(method: string, path: string, body?: unknown): Promise<{ status: number; body: unknown }>;
}

/** What the helper prints last, and the runner reads: `restored` says the old runner is running again. */
export interface SwapResult {
  outcome: 'ok' | 'failed' | 'refused';
  detail: string;
  restored?: boolean;
  /** Only the compose helper's results carry these. */
  reason?: RunnerUpdateReason;
  at?: string;
  /** The release this result is for, so that a later worker can tell it from a newer target. */
  digest?: string;
  version?: string;
}

/** The label on the compose helper container, whose value is the id of the runner it replaces. */
export const COMPOSE_LABEL = 'devailoop.runner-compose';
const SOCKET = '/var/run/docker.sock';
const COMPOSE_HELPER_LIMIT_MS = 17 * 60_000;

/** How a runner started by Compose is laid out, from its labels; null when it was not started by Compose from a compose.yaml. */
export function composeLayoutOf(
  container: Json,
): (Omit<ComposeUpdateInput, 'repository' | 'digest' | 'version'> & { socketSource: string }) | null {
  const labels = ((container.Config as Json | undefined)?.Labels ?? {}) as Record<string, string>;
  const project = labels['com.docker.compose.project'];
  const workingDir = labels['com.docker.compose.project.working_dir'];
  const configFiles = (labels['com.docker.compose.project.config_files'] ?? '').split(',').filter(Boolean);
  if (!project || !workingDir || !isSplitLayout(configFiles)) return null;
  const mounts = (container.Mounts ?? []) as { Destination?: string; Source?: string; Type?: string }[];
  const socket = mounts.find((mount) => mount.Destination === SOCKET && mount.Type === 'bind');
  return {
    project,
    workingDir,
    configFiles,
    environmentFiles: (labels['com.docker.compose.project.environment_file'] ?? '').split(',').filter(Boolean),
    socketSource: socket?.Source ?? SOCKET,
  };
}

const finished = (outcome: SwapResult['outcome'], detail: string, extra: Partial<SwapResult> = {}): SwapResult => ({
  outcome,
  detail,
  ...extra,
  at: new Date().toISOString(),
});

/**
 * Hands the update to the compose helper (src/compose-update.ts), a container of this same image that has the
 * project's folders mounted at their own paths, and returns its result. Nothing is changed by this function.
 */
export async function updateWithCompose(
  docker: Run,
  layout: NonNullable<ReturnType<typeof composeLayoutOf>>,
  runnerId: string,
  reference: string,
  version: string,
): Promise<SwapResult> {
  const [repository, digest] = reference.split('@') as [string, string];
  if ([layout.workingDir, ...layout.configFiles, ...layout.environmentFiles].some(isWindowsPath))
    return finished(
      'refused',
      'the project folder is a Windows path, which cannot be mounted at the same path in a container. Update the runner by hand.',
      { reason: 'windows-host' },
    );
  const { socketSource, ...rest } = layout;
  const input: ComposeUpdateInput = { ...rest, repository, digest, version };
  const ran = await docker(
    [
      'run',
      '--rm',
      '--name',
      `devailoop-runner-compose-${randomBytes(4).toString('hex')}`,
      '--label',
      `${COMPOSE_LABEL}=${runnerId}`,
      '--user',
      '0:0',
      '--volume',
      `${socketSource}:${SOCKET}`,
      ...foldersOf(layout).flatMap((folder) => ['--volume', `${folder}:${folder}`]),
      '--entrypoint',
      'node',
      reference,
      '/app/dist/compose-update.js',
      JSON.stringify(input),
    ],
    { timeoutMs: COMPOSE_HELPER_LIMIT_MS },
  );
  const last = ran.stdout.trim().split('\n').pop() ?? '';
  try {
    const result = JSON.parse(last) as SwapResult;
    if (result.outcome === 'ok' || result.outcome === 'failed' || result.outcome === 'refused') return result;
  } catch {
    // Falls through.
  }
  return finished(
    'failed',
    `the compose helper ended with exit code ${ran.code} and no result${ran.stderr ? `: ${ran.stderr.trim().slice(0, 200)}` : ''}`,
  );
}

/** Updates the runner `containerId` to `image`: through Compose on a compose.yaml install, otherwise by swapping the container. */
export async function updateRunner(
  api: EngineApi,
  docker: Run,
  containerId: string,
  image: string,
  version: string,
): Promise<SwapResult> {
  let container: Json | undefined;
  try {
    const { status, body } = await api.call('GET', `/containers/${containerId}/json`);
    if (status < 300) container = body as Json;
  } catch {
    // swapContainer reports the failure.
  }
  const layout = container ? composeLayoutOf(container) : null;
  return layout
    ? updateWithCompose(docker, layout, containerId, image, version)
    : swapContainer(api, containerId, image);
}

/** The parts of an image's config the container may only have inherited. */
export interface ImageConfig {
  Env?: string[] | null;
  Labels?: Record<string, string> | null;
  [key: string]: unknown;
}

export interface RecreatePlan {
  /** The runner container's name, which the new one takes. */
  name: string;
  /** The body of `POST /containers/create`. */
  create: Json;
  /** Networks to connect after the first, with their endpoint configs. */
  connect: { network: string; endpoint: Json }[];
}

/** Config keys that an image supplies; a container carrying the old image's value for one takes the new image's. */
const INHERITED_KEYS = [
  'Cmd',
  'Entrypoint',
  'Healthcheck',
  'WorkingDir',
  'User',
  'ExposedPorts',
  'Volumes',
  'StopSignal',
  'Shell',
  'OnBuild',
];

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** What an endpoint keeps when its network is joined again: aliases and options, never the old addresses or ids. */
function endpointConfig(endpoint: Json, oldShortId: string): Json {
  const kept: Json = {};
  const aliases = (endpoint.Aliases as string[] | null | undefined)?.filter((alias) => alias !== oldShortId);
  if (aliases && aliases.length > 0) kept.Aliases = aliases;
  for (const key of ['Links', 'DriverOpts', 'IPAMConfig'])
    if (endpoint[key] !== null && endpoint[key] !== undefined) kept[key] = endpoint[key];
  return kept;
}

/**
 * Plans the new container from the old one's `docker inspect` and the old image's config. `HostConfig` is kept
 * whole (mounts, restart policy, logging driver, security options). The config loses the environment variables,
 * labels and settings that came from the old image, so the new image's own apply; Compose's labels stay.
 */
export function planRecreate(container: Json, oldImage: ImageConfig, image: string): RecreatePlan {
  const config = { ...(container.Config as Json) };
  const id = String(container.Id ?? '');
  const shortId = id.slice(0, 12);
  const name = String(container.Name ?? '').replace(/^\//, '');
  if (!name) throw new Error('the runner container has no name');

  const imageEnv = new Set(oldImage.Env ?? []);
  config.Env = ((config.Env as string[] | null) ?? []).filter((entry) => !imageEnv.has(entry));
  const imageLabels = oldImage.Labels ?? {};
  config.Labels = Object.fromEntries(
    Object.entries((config.Labels as Record<string, string> | null) ?? {}).filter(
      ([key, value]) => imageLabels[key] !== value,
    ),
  );
  for (const key of INHERITED_KEYS) if (sameJson(config[key], oldImage[key])) delete config[key];
  if (config.Hostname === shortId) delete config.Hostname;
  config.Image = image;

  const hostConfig = container.HostConfig as Json;
  const mode = String(hostConfig.NetworkMode ?? 'default');
  const endpoints = ((container.NetworkSettings as Json | undefined)?.Networks ?? {}) as Record<string, Json>;
  const joined = Object.keys(endpoints);
  const create: Json = { ...config, HostConfig: hostConfig };
  const connect: RecreatePlan['connect'] = [];
  // host, none and container:<id> have no network to join or address to give.
  if (mode !== 'host' && mode !== 'none' && !mode.startsWith('container:') && joined.length > 0) {
    const first = joined.includes(mode) ? mode : joined[0]!;
    create.NetworkingConfig = { EndpointsConfig: { [first]: endpointConfig(endpoints[first]!, shortId) } };
    for (const network of joined)
      if (network !== first) connect.push({ network, endpoint: endpointConfig(endpoints[network]!, shortId) });
  }
  return { name, create, connect };
}

export interface SwapTimings {
  /** How long the new container must run, when its image has no healthcheck. */
  runningMs: number;
  /** How long a healthcheck may take to pass. */
  healthyMs: number;
  stopSeconds: number;
  pollMs: number;
}

const DEFAULT_TIMINGS: SwapTimings = { runningMs: 10_000, healthyMs: 120_000, stopSeconds: 30, pollMs: 1_000 };

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

async function expectOk(api: EngineApi, method: string, path: string, body?: unknown): Promise<unknown> {
  const { status, body: reply } = await api.call(method, path, body);
  if (status >= 300) {
    const said = (reply as { message?: string } | null)?.message;
    throw new Error(`${method} ${path} answered ${status}${said ? `: ${said}` : ''}`);
  }
  return reply;
}

/** Waits for the new container to be healthy, or, without a healthcheck, to have run for `runningMs`. */
async function waitForNew(api: EngineApi, id: string, timings: SwapTimings, wait: (ms: number) => Promise<void>) {
  const started = await expectOk(api, 'GET', `/containers/${id}/json`);
  const hasHealthcheck = Boolean(((started as Json).Config as Json | undefined)?.Healthcheck);
  const limit = hasHealthcheck ? timings.healthyMs : timings.runningMs;
  for (let waited = 0; ; waited += timings.pollMs) {
    const state = ((await expectOk(api, 'GET', `/containers/${id}/json`)) as { State: Json }).State;
    if (!state.Running || state.Restarting) throw new Error(`the new runner stopped (exit code ${state.ExitCode})`);
    const health = (state.Health as { Status?: string } | undefined)?.Status;
    if (health === 'unhealthy') throw new Error('the new runner is unhealthy');
    if (hasHealthcheck ? health === 'healthy' : waited >= limit) return;
    if (waited >= limit) throw new Error('the new runner did not become healthy in time');
    await wait(timings.pollMs);
  }
}

/**
 * Replaces the container `containerId` with one made from `image`: stops the old one and renames it aside,
 * makes and starts the new one under the old name and waits for it. On any failure the new container is
 * removed, the old one gets its name back and is started again.
 */
export async function swapContainer(
  api: EngineApi,
  containerId: string,
  image: string,
  timings: SwapTimings = DEFAULT_TIMINGS,
  wait: (ms: number) => Promise<void> = (ms) => sleep(ms),
): Promise<SwapResult> {
  let plan: RecreatePlan;
  let oldName = '';
  let renamed = false;
  let stopped = false;
  let newId: string | undefined;
  try {
    const container = (await expectOk(api, 'GET', `/containers/${containerId}/json`)) as Json;
    const oldImage = (await expectOk(api, 'GET', `/images/${encodeURIComponent(String(container.Image))}/json`)) as {
      Config: ImageConfig;
    };
    plan = planRecreate(container, oldImage.Config, image);
    oldName = `${plan.name}-previous`;

    await expectOk(api, 'POST', `/containers/${containerId}/stop?t=${timings.stopSeconds}`);
    stopped = true;
    await expectOk(api, 'POST', `/containers/${containerId}/rename?name=${encodeURIComponent(oldName)}`);
    renamed = true;
    const created = (await expectOk(
      api,
      'POST',
      `/containers/create?name=${encodeURIComponent(plan.name)}`,
      plan.create,
    )) as { Id: string };
    newId = created.Id;
    for (const { network, endpoint } of plan.connect)
      await expectOk(api, 'POST', `/networks/${encodeURIComponent(network)}/connect`, {
        Container: newId,
        EndpointConfig: endpoint,
      });
    await expectOk(api, 'POST', `/containers/${newId}/start`);
    await waitForNew(api, newId, timings, wait);
  } catch (error) {
    const reason = message(error);
    // Put the old runner back: remove the new container, return the name, start it again.
    let restored = false;
    try {
      if (newId) await expectOk(api, 'DELETE', `/containers/${newId}?force=true`);
      if (renamed)
        await expectOk(api, 'POST', `/containers/${containerId}/rename?name=${encodeURIComponent(plan!.name)}`);
      if (stopped) await expectOk(api, 'POST', `/containers/${containerId}/start`);
      restored = true;
    } catch (rollback) {
      return {
        outcome: 'failed',
        detail: `${reason}. The old runner could not be put back: ${message(rollback)}`,
        restored: false,
      };
    }
    return { outcome: 'failed', detail: reason, restored };
  }
  try {
    await expectOk(api, 'DELETE', `/containers/${containerId}`);
  } catch {
    // The new runner serves; a leftover stopped container is harmless.
  }
  return { outcome: 'ok', detail: `replaced ${plan.name} with ${image}` };
}

/** The Engine API over a Unix socket. */
export function socketApi(socketPath: string): EngineApi {
  return {
    call: (method, path, body) =>
      new Promise((resolve, reject) => {
        const payload = body === undefined ? undefined : JSON.stringify(body);
        const req = request(
          {
            socketPath,
            method,
            path,
            headers: payload
              ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
              : {},
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk: Buffer) => chunks.push(chunk));
            res.on('end', () => {
              const text = Buffer.concat(chunks).toString('utf8');
              let parsed: unknown = null;
              try {
                parsed = text ? JSON.parse(text) : null;
              } catch {
                parsed = { message: text };
              }
              resolve({ status: res.statusCode ?? 0, body: parsed });
            });
          },
        );
        req.on('error', reject);
        if (payload) req.write(payload);
        req.end();
      }),
  };
}

// Run as the helper's entry; importing it for its functions does nothing.
if (process.argv[1]?.endsWith('swap.js')) {
  const [containerId, image] = process.argv.slice(2);
  const result: SwapResult =
    containerId && image
      ? await updateRunner(
          socketApi(SOCKET),
          realRuns().docker,
          containerId,
          image,
          process.env.DEVAILOOP_VERSION?.trim() ?? '',
        )
      : { outcome: 'failed', detail: 'the helper needs a container and an image' };
  const digest = image?.split('@')[1];
  if (digest) {
    result.digest = digest;
    if (process.env.DEVAILOOP_VERSION) result.version = process.env.DEVAILOOP_VERSION.trim();
  }
  // The last line is the result, which the next runner reads from the container's logs.
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exit(result.outcome === 'ok' ? 0 : 1);
}
