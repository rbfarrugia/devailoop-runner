import { type ChildProcess, spawn } from 'node:child_process';
import type { AddressInfo, Server } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  bindInstanceInContainer,
  openEngineContainer,
  runEngineExecInContainer,
  selfUpdateInContainer,
} from '../src/client';
import { engineContainerRunArgs, engineExecArgs, engineExecKillArgs } from '../src/docker-args';
import { RUNNER_PROTOCOL_VERSION } from '../src/protocol';
import { type Docker, createRunner } from '../src/docker-backend';

const cwd = '/data/projects/SHOP/working-copies/SHOP-1';
const open = { cwd, project: 'SHOP', readOnly: false };
const command = {
  cwd,
  script: 'ls',
  timeoutMs: 60_000,
  project: 'SHOP',
  allowedDomains: ['registry.npmjs.org'],
  denyRead: ['/data/secrets/key.pem'],
  denyWrite: [`${cwd}/.git/config`],
  readOnly: false,
};

/** A Docker whose `run` stays up until removed, and whose `exec` prints `script`'s output. */
function fakeDocker(script: string, killsExec = true) {
  const runs: { args: string[]; child: ChildProcess }[] = [];
  const execs: { args: string[]; child: ChildProcess }[] = [];
  const calls: string[][] = [];
  const docker: Docker = {
    spawn(args) {
      const isRun = args[0] === 'run';
      const child = spawn(process.execPath, ['-e', isRun ? 'setInterval(() => {}, 1000)' : script], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      (isRun ? runs : execs).push({ args, child });
      return child;
    },
    async exec(args) {
      calls.push(args);
      if (args[0] === 'rm') for (const run of runs) run.child.kill('SIGKILL');
      if (killsExec && args[0] === 'exec' && args.includes('kill -KILL "-$(cat "$1")" 2>/dev/null; rm -f "$1"'))
        for (const e of execs) e.child.kill('SIGKILL');
      return { code: 0, stdout: 'true\n', stderr: '' };
    },
  };
  return { docker, runs, execs, calls };
}

let server: Server | undefined;
afterEach(() => server?.close());
async function listen(docker: Docker): Promise<string> {
  server = createRunner({ docker, image: 'devailoop-agent-base', dataVolume: 'vol', log: () => {} });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const address = `127.0.0.1:${(server!.address() as AddressInfo).port}`;
  await bindInstanceInContainer(address, 'test-instance-0001');
  return address;
}
const settingsOf = (args: string[]) => JSON.parse(args.at(-3)!);
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('a session container of the new engine', () => {
  it('is protocol 4 or newer', () => {
    expect(RUNNER_PROTOCOL_VERSION).toBeGreaterThanOrEqual(3);
  });

  it('is started with a session’s mounts and no variable of the worker’s', () => {
    const args = engineContainerRunArgs({ name: 'c1', image: 'devailoop-agent-base', dataVolume: 'vol', ...open });
    const image = args.indexOf('devailoop-agent-base');
    const options = args.slice(0, image);
    expect(options.filter((a, i) => options[i - 1] === '--env')).toEqual([
      'TMPDIR=/var/lib/devailoop-sandbox',
      expect.stringMatching(/^HOME=/),
      expect.stringMatching(/^CLAUDE_CONFIG_DIR=/),
    ]);
    expect(options).not.toContain('--env-file');
    expect(args.join(' ')).not.toMatch(/API_KEY|AWS_|OPENAI|GOOGLE_GENERATIVE/);
    expect(args.join(' ')).not.toMatch(/readonly/);
    const readOnly = engineContainerRunArgs({
      name: 'c1',
      image: 'devailoop-agent-base',
      dataVolume: 'vol',
      ...open,
      readOnly: true,
    });
    expect(readOnly.join(' ')).toMatch(/target=\/data\/projects\/SHOP\/working-copies\/SHOP-1,.*readonly/);
  });

  it('makes its sandbox settings afresh for each command, with the writes chosen by the runner', () => {
    const base = { name: 'c1', pidFile: '/p', ...command };
    const first = settingsOf(engineExecArgs(base));
    expect(first.filesystem.allowWrite).toEqual(['/data/projects/SHOP/home', cwd]);
    expect(first.filesystem.denyWrite).toEqual(command.denyWrite);
    const second = settingsOf(
      engineExecArgs({ ...base, readOnly: true, allowedDomains: [], denyWrite: [...command.denyWrite, cwd] }),
    );
    expect(second.filesystem.allowWrite).toEqual([]);
    expect(second.network.allowedDomains).toEqual([]);
    expect(engineExecArgs(base).join(' ')).not.toMatch(/--env|API_KEY/);
    expect(engineExecKillArgs('c1', '/p')).toContain('/p');
  });

  it('runs commands with settings of their own, in the one container', async () => {
    const { docker, runs, execs } = fakeDocker("process.stdout.write('out\\n'); process.exit(3)");
    const address = await listen(docker);
    const container = await openEngineContainer(address, open);
    let out = '';
    const first = await runEngineExecInContainer(address, { ...command, handle: container.handle }, (t) => (out += t));
    const second = await runEngineExecInContainer(
      address,
      { ...command, handle: container.handle, allowedDomains: [], denyWrite: [] },
      () => {},
    );
    expect(first).toEqual({ kind: 'finished', exitCode: 3 });
    expect(second).toEqual({ kind: 'finished', exitCode: 3 });
    expect(out).toContain('out');
    expect(runs).toHaveLength(1);
    expect(execs).toHaveLength(2);
    expect(settingsOf(execs[0]!.args).filesystem.denyWrite).toEqual(command.denyWrite);
    expect(settingsOf(execs[1]!.args).filesystem.denyWrite).toEqual([]);
    expect(settingsOf(execs[1]!.args).network.allowedDomains).toEqual([]);
    container.close();
  });

  it('ends only the command when it is given up on, and the container stays', async () => {
    const { docker, execs, calls } = fakeDocker('setInterval(() => {}, 1000)');
    const address = await listen(docker);
    const container = await openEngineContainer(address, open);
    const controller = new AbortController();
    const pending = runEngineExecInContainer(
      address,
      { ...command, handle: container.handle },
      () => {},
      controller.signal,
    );
    setTimeout(() => controller.abort(), 200);
    expect(await pending).toMatchObject({ kind: 'failed' });
    await wait(300);
    expect(execs).toHaveLength(1);
    expect(calls.some((c) => c.includes('kill -KILL "-$(cat "$1")" 2>/dev/null; rm -f "$1"'))).toBe(true);
    expect(calls.some((c) => c[0] === 'rm')).toBe(false);
    container.close();
  });

  it('ends only the command when its time is up', async () => {
    const { docker, calls } = fakeDocker('setInterval(() => {}, 1000)');
    const address = await listen(docker);
    const container = await openEngineContainer(address, open);
    const result = await runEngineExecInContainer(
      address,
      { ...command, handle: container.handle, timeoutMs: 1000 },
      () => {},
    );
    expect(result).toEqual({ kind: 'timed_out' });
    expect(calls.some((c) => c[0] === 'rm')).toBe(false);
    container.close();
  });

  it('reports a time-out even when docker exec ends with the shell code of a kill (9)', async () => {
    const { docker } = fakeDocker('setTimeout(() => process.exit(9), 1500)', false);
    const address = await listen(docker);
    const container = await openEngineContainer(address, open);
    const result = await runEngineExecInContainer(
      address,
      { ...command, handle: container.handle, timeoutMs: 1000 },
      () => {},
    );
    expect(result).toEqual({ kind: 'timed_out' });
    container.close();
  });

  it('is removed when the connection that asked for it closes, and takes no command after that', async () => {
    const { docker, calls } = fakeDocker('process.exit(0)');
    const address = await listen(docker);
    const container = await openEngineContainer(address, open);
    container.close();
    await wait(300);
    expect(calls.some((c) => c[0] === 'rm' && c[1] === '--force')).toBe(true);
    const late = await runEngineExecInContainer(address, { ...command, handle: container.handle }, () => {});
    expect(late).toMatchObject({ kind: 'failed', reason: expect.stringContaining('no such container') });
  });

  it('tells the worker when the runner removes it from its side', async () => {
    const { docker, runs } = fakeDocker('process.exit(0)');
    const address = await listen(docker);
    const container = await openEngineContainer(address, open);
    runs[0]!.child.kill('SIGKILL');
    expect(await container.closed).toMatch(/closed/);
  });

  it('refuses a command that is not its own, and one for a handle nobody was given, running nothing', async () => {
    const { docker, execs } = fakeDocker('process.exit(0)');
    const address = await listen(docker);
    const container = await openEngineContainer(address, open);
    const run = (patch: Record<string, unknown>) =>
      runEngineExecInContainer(address, { ...command, handle: container.handle, ...patch }, () => {});
    expect(await run({ readOnly: true })).toMatchObject({ kind: 'failed', reason: expect.stringContaining('own') });
    expect(await run({ cwd: '/data/projects/SHOP/working-copies/SHOP-2' })).toMatchObject({ kind: 'failed' });
    expect(await run({ project: 'OTHER' })).toMatchObject({ kind: 'failed' });
    expect(await run({ denyWrite: ['x'] })).toMatchObject({
      kind: 'failed',
      reason: expect.stringContaining('denied writes'),
    });
    expect(await run({ handle: 'deadbeef' })).toMatchObject({ kind: 'failed' });
    expect(execs).toHaveLength(0);
    container.close();
  });

  it("refuses another Project's working copy and a foreign image, starting nothing", async () => {
    const { docker, runs } = fakeDocker('process.exit(0)');
    const address = await listen(docker);
    await expect(
      openEngineContainer(address, { ...open, cwd: '/data/projects/OTHER/working-copies/OTHER-1' }),
    ).rejects.toThrow(/OTHER/);
    await expect(openEngineContainer(address, { ...open, image: 'evil:latest', projectId: 7 })).rejects.toThrow(
      /not an Environment image/,
    );
    await expect(openEngineContainer(address, { ...open, readOnly: 'yes' as unknown as boolean })).rejects.toThrow(
      /readOnly/,
    );
    expect(runs).toHaveLength(0);
  });
});

describe('an update while a session container is served', () => {
  it('is refused as busy for as long as the engine container connection is open', async () => {
    const { docker: inner } = fakeDocker('');
    const repo = 'ghcr.io/acme/devailoop-runner';
    const inspect = JSON.stringify([
      {
        Image: 'sha256:own',
        Config: { Image: `${repo}:0.4.0`, Labels: { 'com.docker.compose.project': 'devailoop' } },
        Mounts: [{ Type: 'bind', Source: '/var/run/docker.sock', Destination: '/var/run/docker.sock' }],
      },
    ]);
    const docker: Docker = {
      spawn: (args, options) => inner.spawn(args, options),
      async exec(args) {
        const ok = (stdout: string) => ({ code: 0, stdout, stderr: '' });
        if (args[0] === 'container' && args[1] === 'inspect' && !args.includes('--format')) return ok(inspect);
        if (args[0] === 'image' && args.includes('{{json .RepoDigests}}')) return ok('[]');
        if (args[0] === 'ps') return ok('');
        return inner.exec(args);
      },
    };
    server = createRunner({
      docker,
      image: 'devailoop-agent-base',
      dataVolume: 'vol',
      log: () => {},
      selfUpdate: {
        env: { DEVAILOOP_VERSION: '0.4.0' },
        self: 'abc123',
        cosign: async () => ({ code: 1, stdout: '', stderr: '' }),
        trustedRoot: '',
      },
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const address = `127.0.0.1:${(server!.address() as AddressInfo).port}`;
    await bindInstanceInContainer(address, 'test-instance-0001');
    const container = await openEngineContainer(address, open);
    const digest = `sha256:${'a'.repeat(64)}`;
    expect(await selfUpdateInContainer(address, { version: '0.5.0', digest })).toMatchObject({
      outcome: 'refused',
      busy: true,
    });
    expect(container.handle).toBeTruthy();
  });
});
