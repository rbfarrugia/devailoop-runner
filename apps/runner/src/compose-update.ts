// The compose helper: a short-lived container started by swap.js from the new, verified runner image, on an
// install that uses compose.yaml (the server's file) beside a compose.override.yaml of the user's. It replaces
// compose.yaml with the one this runner release carries, then runs `docker compose up -d` so that the file and
// the running runner arrive together. The trust anchor is the signed image: the file comes from it, never from
// the server. Its last line of output is its result (the same shape as swap.js's), read by the runner that starts afterwards.
//
//   node /app/dist/compose-update.js '<JSON ComposeUpdateInput>'
import { execFile } from 'node:child_process';
import {
  chmodSync,
  chownSync,
  copyFileSync,
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  type RunnerUpdateReason,
  isUneditedBase,
  renderReleaseBase,
  runnerPinOf,
  statedComposeRevision,
} from '@devailoop/runner-shared';

export interface ComposeUpdateInput {
  /** `com.docker.compose.project`. */
  project: string;
  /** `com.docker.compose.project.working_dir`: where the project folder is on the host, and, in this container, at the same path. */
  workingDir: string;
  /** `com.docker.compose.project.config_files`: every file the project was started with, in order. */
  configFiles: string[];
  /** `com.docker.compose.project.environment_file`, when the project was started with `--env-file`. */
  environmentFiles: string[];
  /** The verified image's repository and digest. */
  repository: string;
  digest: string;
  /** The version of that image (its own `DEVAILOOP_VERSION`). */
  version: string;
}

export interface ComposeUpdateResult {
  outcome: 'ok' | 'failed' | 'refused';
  detail: string;
  reason?: RunnerUpdateReason;
  /** Whether the previous compose.yaml was put back (and brought up again) after a failure. */
  restored?: boolean;
  at: string;
}

export type CommandResult = { code: number; stdout: string; stderr: string };
/** Runs `docker` (or `docker compose`, which gets only a minimal environment) with these arguments. Replaced in tests. */
export type Run = (args: string[], options?: { timeoutMs?: number }) => Promise<CommandResult>;

export interface ComposeDeps {
  docker: Run;
  compose: Run;
  /** The compose.yaml this image carries. */
  bundledBase: () => string;
  /** The file system, replaced in tests. */
  fs?: ComposeFs;
  wait?: (ms: number) => Promise<void>;
  now?: () => Date;
}

export interface ComposeFs {
  read(path: string): string;
  exists(path: string): boolean;
  write(path: string, text: string): void;
  copy(from: string, to: string): void;
  rename(from: string, to: string): void;
  remove(path: string): void;
  /** Gives `to` the owner and mode of `from`. */
  matchOwner(from: string, to: string): void;
  /** The age of a file in ms, or null when it is not there. */
  ageMs(path: string): number | null;
  /** Creates the file only if it is not there; false when it is. */
  createExclusive(path: string): boolean;
}

export const realFs: ComposeFs = {
  read: (path) => readFileSync(path, 'utf8'),
  exists: (path) => existsSync(path),
  write: (path, text) => writeFileSync(path, text),
  copy: (from, to) => copyFileSync(from, to),
  rename: (from, to) => renameSync(from, to),
  remove: (path) => rmSync(path, { force: true }),
  matchOwner(from, to) {
    const stat = statSync(from);
    chmodSync(to, stat.mode & 0o7777);
    chownSync(to, stat.uid, stat.gid);
  },
  ageMs: (path) => {
    try {
      return Date.now() - statSync(path).mtimeMs;
    } catch {
      return null;
    }
  },
  createExclusive: (path) => {
    try {
      writeFileSync(path, `${process.pid}\n`, { flag: 'wx' });
      return true;
    } catch {
      return false;
    }
  },
};

export const MIN_COMPOSE = [2, 24];
export const LOCK_STALE_MS = 30 * 60_000;
export interface ComposeTimings {
  /** The forward phase (`up -d` and the wait), after which the previous base is put back. */
  limitMs: number;
  /** The whole update, restore included. swap.js waits 17 minutes and the worker 20, so 15 leaves room for the floor on the restore. */
  totalMs: number;
  /** How long the runner must run when its image has no healthcheck. */
  runningMs: number;
  pollMs: number;
}
const TIMINGS: ComposeTimings = { limitMs: 10 * 60_000, totalMs: 15 * 60_000, runningMs: 10_000, pollMs: 1_000 };

const firstLine = (text: string) => text.trim().split('\n').find(Boolean) ?? '';
const WINDOWS_PATH = /^[A-Za-z]:[\\/]|^\\\\/;
const BASE_FILE = /(^|[\\/])compose\.yaml$/;

/** The compose files a container started by Compose has, from its labels. */
export function isSplitLayout(configFiles: string[]): boolean {
  return configFiles.some((file) => BASE_FILE.test(file));
}
export const isWindowsPath = (path: string) => WINDOWS_PATH.test(path);

/** Whether `a` is a newer `major.minor.patch` than `b`. */
const newerThan = (a: string, b: string) => {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! > y[i]!;
  return false;
};

type Json = Record<string, unknown>;
interface ComposeConfig {
  services?: Record<string, Json>;
}

const asList = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const key = (value: unknown) => JSON.stringify(value);
const bindSources = (service: Json): string[] =>
  asList(service.volumes).flatMap((volume) => {
    if (typeof volume === 'string') return volume.startsWith('/') ? [volume.split(':')[0]!] : [];
    const entry = volume as { type?: string; source?: string };
    return entry.type === 'bind' && entry.source ? [entry.source] : [];
  });
const HOST_MODES = ['network_mode', 'pid', 'ipc', 'userns_mode', 'uts'] as const;
const isHost = (value: unknown) => value === 'host';

/** What the new project would be allowed that the old one is not: a short sentence for each. Empty when nothing. */
export function refusedChanges(before: ComposeConfig, after: ComposeConfig): string[] {
  const found: string[] = [];
  const old = before.services ?? {};
  for (const [name, service] of Object.entries(after.services ?? {})) {
    const was = old[name];
    if (!was) {
      found.push(`it adds the service ${name}`);
      continue;
    }
    if (service.privileged === true && was.privileged !== true) found.push(`${name} becomes privileged`);
    const caps = new Set(asList(was.cap_add).map(String));
    for (const cap of asList(service.cap_add).map(String))
      if (!caps.has(cap)) found.push(`${name} gets the capability ${cap}`);
    const devices = new Set(asList(was.devices).map(key));
    for (const device of asList(service.devices))
      if (!devices.has(key(device)))
        found.push(`${name} gets the device ${typeof device === 'string' ? device : key(device)}`);
    const mounted = new Set(bindSources(was));
    for (const source of bindSources(service))
      if (!mounted.has(source)) found.push(`${name} mounts ${source} from the host`);
    for (const mode of HOST_MODES)
      if (isHost(service[mode]) && !isHost(was[mode]))
        found.push(`${name} uses the host's ${mode.replace('_mode', '')} mode`);
  }
  return found;
}

/** The paths the project reads at start: build contexts and env files. Relative ones are taken from `base`. */
export function readPaths(config: ComposeConfig, base: string): string[] {
  const paths: string[] = [];
  for (const service of Object.values(config.services ?? {})) {
    const build = service.build as { context?: string } | string | undefined;
    const context = typeof build === 'string' ? build : build?.context;
    if (context && !/^[a-z][a-z0-9+.-]*:\/\//i.test(context)) paths.push(context);
    for (const entry of asList(service.env_file)) {
      const path = typeof entry === 'string' ? entry : (entry as { path?: string }).path;
      if (path) paths.push(path);
    }
  }
  return paths.map((path) => (isAbsolute(path) ? path : resolve(base, path)));
}

const inside = (path: string, folder: string) => {
  const from = relative(folder, path);
  return from === '' || (!from.startsWith('..') && !isAbsolute(from));
};

/** The folders the helper has to mount, at the same path: the project folder and those of its files. */
export function foldersOf(
  input: Pick<ComposeUpdateInput, 'workingDir' | 'configFiles' | 'environmentFiles'>,
): string[] {
  const all = [
    input.workingDir,
    ...input.configFiles.map((file) => dirname(file)),
    ...input.environmentFiles.map((file) => dirname(file)),
  ];
  const unique = [...new Set(all)];
  // A folder inside another one is already mounted with it.
  return unique.filter((folder) => !unique.some((other) => other !== folder && inside(folder, other)));
}

const compareVersions = (output: string): boolean => {
  const match = /(\d+)\.(\d+)/.exec(output.replace(/^v/, ''));
  if (!match) return false;
  const [major, minor] = [Number(match[1]), Number(match[2])];
  return major > MIN_COMPOSE[0]! || (major === MIN_COMPOSE[0] && minor >= MIN_COMPOSE[1]!);
};

/** Replaces compose.yaml with the release's, brings the project up, and puts the old file back if that fails. */
export async function runComposeUpdate(
  deps: ComposeDeps,
  input: ComposeUpdateInput,
  timings: ComposeTimings = TIMINGS,
): Promise<ComposeUpdateResult> {
  const fs = deps.fs ?? realFs;
  const wait = deps.wait ?? ((ms: number) => sleep(ms));
  const now = deps.now ?? (() => new Date());
  const done = (outcome: ComposeUpdateResult['outcome'], detail: string, extra: Partial<ComposeUpdateResult> = {}) => ({
    outcome,
    detail,
    ...extra,
    at: now().toISOString(),
  });
  const refused = (reason: RunnerUpdateReason, detail: string) => done('refused', detail, { reason });
  const image = `${input.repository}:${input.version}@${input.digest}`;

  if ([input.workingDir, ...input.configFiles, ...input.environmentFiles].some(isWindowsPath))
    return refused(
      'windows-host',
      'the project folder is a Windows path, which cannot be mounted at the same path in a container. Update the runner by hand.',
    );
  const basePath = input.configFiles.find((file) => BASE_FILE.test(file));
  if (!basePath) return done('failed', 'compose.yaml is not among the files the project was started with');

  const lock = `${basePath}.lock`;
  const age = fs.ageMs(lock);
  if (age !== null && age > LOCK_STALE_MS) fs.remove(lock);
  if (!fs.createExclusive(lock))
    return done('failed', 'another compose update is under way (compose.yaml.lock exists)');
  try {
    return await update();
  } catch (error) {
    return done('failed', error instanceof Error ? error.message : String(error));
  } finally {
    fs.remove(lock);
  }

  async function update(): Promise<ComposeUpdateResult> {
    const started = Date.now();
    const tooLong = () => Date.now() - started > timings.limitMs;
    const version = await deps.compose(['version', '--short']);
    if (version.code !== 0 || !compareVersions(version.stdout))
      return done(
        'failed',
        `Docker Compose ${MIN_COMPOSE.join('.')} or later is needed here (found: ${firstLine(version.stdout) || firstLine(version.stderr) || 'none'})`,
      );

    const old = fs.read(basePath!);
    if (!isUneditedBase(old))
      return refused(
        'base-edited',
        `${basePath} was edited (its content does not match its revision ${statedComposeRevision(old) ?? 'none'}), so it is not replaced`,
      );
    const pin = runnerPinOf(old);
    if (pin && newerThan(pin.version, input.version))
      return refused('newer-pin', `${basePath} already pins runner ${pin.version}, newer than ${input.version}`);
    const next = renderReleaseBase(deps.bundledBase(), input.version, input.digest);
    if (next === null) return done('failed', 'the compose file in this image has no runner image line');

    const projectArgs = [
      '-p',
      input.project,
      '--project-directory',
      input.workingDir,
      ...input.environmentFiles.flatMap((file) => ['--env-file', file]),
    ];
    const files = (base: string) => input.configFiles.flatMap((file) => ['-f', file === basePath ? base : file]);
    const configOf = async (base: string): Promise<ComposeConfig> => {
      const shown = await deps.compose([...projectArgs, ...files(base), 'config', '--format', 'json']);
      if (shown.code !== 0) throw new Error(`docker compose config failed: ${firstLine(shown.stderr)}`);
      return JSON.parse(shown.stdout) as ComposeConfig;
    };

    const staged = `${basePath}.new`;
    const previous = `${basePath}.previous`;
    let replaced = false;
    try {
      fs.write(staged, next);
      let before: ComposeConfig;
      let after: ComposeConfig;
      try {
        before = await configOf(basePath!);
        after = await configOf(staged);
      } catch (error) {
        return done('failed', `${(error as Error).message}. Nothing was changed.`);
      }
      const resolved = after.services?.runner?.image;
      if (resolved !== image)
        return refused(
          'refused-change',
          `the runner image would be ${String(resolved)}, not the verified ${image} (check DEVAILOOP_IMAGE_OWNER and the override)`,
        );
      const changes = refusedChanges(before, after);
      if (changes.length > 0)
        return refused('refused-change', `the new compose.yaml is refused: ${changes.join('; ')}`);
      const folders = foldersOf(input);
      const outside = readPaths(after, input.workingDir).filter(
        (path) => !folders.some((folder) => inside(path, folder)),
      );
      if (outside.length > 0)
        return refused(
          'outside-folder',
          `the project reads ${outside.join(', ')}, outside the folders this helper can mount (${folders.join(', ')})`,
        );

      // Keep the previous base, then put the new one in place in one rename.
      if (old !== next) {
        fs.copy(basePath!, previous);
        fs.matchOwner(basePath!, staged);
        fs.rename(staged, basePath!);
        replaced = true;
      }
      const up = await deps.compose([...projectArgs, ...files(basePath!), 'up', '-d'], {
        timeoutMs: Math.max(60_000, timings.limitMs - (Date.now() - started)),
      });
      if (up.code !== 0) throw new Error(`docker compose up -d failed: ${firstLine(up.stderr)}`);
      await waitForProject(tooLong);
      return done(
        'ok',
        `replaced compose.yaml and started ${image}${old === next ? ' (compose.yaml already had it)' : ''}`,
      );
    } catch (error) {
      const reason = (error instanceof Error ? error.message : String(error)).replace(/[.\s]+$/, '');
      if (!replaced) return done('failed', `${reason}. Nothing was changed.`);
      try {
        fs.copy(previous, basePath!);
        const again = await deps.compose([...projectArgs, ...files(basePath!), 'up', '-d'], {
          timeoutMs: Math.max(60_000, timings.totalMs - (Date.now() - started)),
        });
        if (again.code !== 0) throw new Error(firstLine(again.stderr));
        return done('failed', `${reason}. The previous compose.yaml was restored`, { restored: true });
      } catch (rollback) {
        return done(
          'failed',
          `${reason}. The previous compose.yaml could not be put back: ${(rollback as Error).message}`,
          {
            restored: false,
          },
        );
      }
    } finally {
      fs.remove(staged);
    }

    /** The runner runs the verified image (healthy, or running for a while) and the worker is running. */
    async function waitForProject(tooLong: () => boolean): Promise<void> {
      let steady = 0;
      for (;;) {
        const listed = await deps.docker([
          'ps',
          '--all',
          '--no-trunc',
          '--filter',
          `label=com.docker.compose.project=${input.project}`,
          '--format',
          '{{.ID}} {{.Label "com.docker.compose.service"}}',
        ]);
        const ids = new Map(
          listed.stdout
            .split('\n')
            .map((line) => line.trim().split(' '))
            .filter(([id, service]) => id && service)
            .map(([id, service]) => [service!, id!] as const),
        );
        let ready = true;
        for (const [service, wanted] of [
          ['runner', true],
          ['worker', false],
        ] as const) {
          const id = ids.get(service);
          if (!id) {
            if (service === 'runner') throw new Error('no runner container is running after docker compose up -d');
            continue; // an install without a worker service has nothing more to wait for
          }
          const inspected = await deps.docker([
            'inspect',
            '--format',
            '{{.Config.Image}}|{{.State.Running}}|{{.State.Restarting}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}',
            id,
          ]);
          const [configured, running, restarting, health] = inspected.stdout.trim().split('|');
          if (wanted && configured !== image) throw new Error(`the runner container runs ${configured}, not ${image}`);
          if (running !== 'true' || restarting === 'true')
            throw new Error(`the ${service} stopped after docker compose up -d`);
          if (health === 'unhealthy') throw new Error(`the ${service} is unhealthy`);
          if (health === 'starting') ready = false;
        }
        steady = ready ? steady + timings.pollMs : 0;
        if (ready && steady >= timings.runningMs) return;
        if (tooLong()) throw new Error('the project did not settle in time');
        await wait(timings.pollMs);
      }
    }
  }
}

/** `docker` and `docker compose` as the helper runs them: compose only sees PATH, HOME and the socket, never this container's environment. */
export function realRuns(): { docker: Run; compose: Run } {
  const run =
    (prefix: string[], env: Record<string, string>): Run =>
    (args, options) =>
      new Promise((resolveRun) => {
        execFile(
          'docker',
          [...prefix, ...args],
          { timeout: options?.timeoutMs ?? 120_000, maxBuffer: 16 * 1024 * 1024, env },
          (error, stdout, stderr) => {
            const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
            resolveRun({ code, stdout, stderr: error && !stderr ? error.message : stderr });
          },
        );
      });
  const env = { PATH: process.env.PATH ?? '', HOME: tmpdir() };
  return { docker: run([], env), compose: run(['compose'], env) };
}

// Run as the helper's entry; importing it for its functions does nothing.
if (process.argv[1]?.endsWith('compose-update.js')) {
  let result: ComposeUpdateResult;
  try {
    const input = JSON.parse(process.argv[2] ?? '') as ComposeUpdateInput;
    const bundled = join(dirname(process.argv[1]), '..', 'compose', 'compose.yaml');
    result = await runComposeUpdate({ ...realRuns(), bundledBase: () => readFileSync(bundled, 'utf8') }, input);
  } catch (error) {
    result = {
      outcome: 'failed',
      detail: error instanceof Error ? error.message : String(error),
      at: new Date().toISOString(),
    };
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exit(result.outcome === 'ok' ? 0 : 1);
}
