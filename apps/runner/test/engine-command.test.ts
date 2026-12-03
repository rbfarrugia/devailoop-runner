import { type ChildProcess, spawn } from 'node:child_process';
import type { AddressInfo, Server } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { bindInstanceInContainer, runEngineCommandInContainer } from '../src/client';
import { commandListsProblem, commandRunArgs, commandSandboxSettings } from '../src/docker-args';
import { RUNNER_PROTOCOL_VERSION } from '../src/protocol';
import { type Docker, createRunner } from '../src/docker-backend';

const input = {
  cwd: '/data/projects/SHOP/working-copies/SHOP-1',
  script: 'ls',
  timeoutMs: 60_000,
  project: 'SHOP',
  allowedDomains: ['registry.npmjs.org'],
  denyRead: ['/data/secrets/key.pem'],
  denyWrite: ['/data/projects/SHOP/working-copies/SHOP-1/.git/config'],
  readOnly: false,
};

describe('the sandbox of an engine command', () => {
  it('lets the runner choose what is writable and adds the worker’s denials', () => {
    const settings = JSON.parse(commandSandboxSettings(input));
    expect(settings.filesystem.allowWrite).toEqual(['/data/projects/SHOP/home', input.cwd]);
    expect(settings.filesystem.denyWrite).toEqual(input.denyWrite);
    expect(settings.filesystem.denyRead).toEqual(['/data/claude-configs/SHOP', '/data/secrets/key.pem']);
  });

  it('does not offer the working directory as writable when the worker denies all of it (a code review)', () => {
    const settings = JSON.parse(commandSandboxSettings({ ...input, denyWrite: [input.cwd] }));
    expect(settings.filesystem.allowWrite).toEqual(['/data/projects/SHOP/home']);
    expect(settings.filesystem.denyWrite).toEqual([input.cwd]);
  });

  it('writes nowhere when read-only, but can still read its home and working copy', () => {
    const settings = JSON.parse(commandSandboxSettings({ ...input, readOnly: true }));
    expect(settings.filesystem.allowWrite).toEqual([]);
    expect(settings.filesystem.allowRead).toEqual(['/data/projects/SHOP/home', input.cwd]);
  });

  it('leaves a plain command without allowRead', () => {
    const { denyWrite: _d, readOnly: _r, ...plain } = input;
    expect(JSON.parse(commandSandboxSettings(plain)).filesystem).not.toHaveProperty('allowRead');
  });

  it('gives the container no environment at all, credentials included', () => {
    const args = commandRunArgs({ name: 'c1', image: 'devailoop-agent-base', dataVolume: 'vol', ...input });
    const image = args.indexOf('devailoop-agent-base');
    const options = args.slice(0, image);
    expect(options).not.toContain('--env-file');
    expect(options.filter((a, i) => options[i - 1] === '--env' || options[i - 1] === '-e')).toEqual([
      'TMPDIR=/var/lib/devailoop-sandbox',
      expect.stringMatching(/^HOME=/),
      expect.stringMatching(/^CLAUDE_CONFIG_DIR=/),
    ]);
    expect(args.join(' ')).not.toMatch(/API_KEY|AWS_|OPENAI|GOOGLE_GENERATIVE/);
  });
});

describe('an engine command request', () => {
  const ok = { script: 'true', allowedDomains: [], denyRead: [], denyWrite: [], readOnly: false, timeoutMs: 5000 };
  it('is refused for bad lists or a flag that is not true or false', () => {
    expect(commandListsProblem(ok)).toBeNull();
    expect(commandListsProblem({ ...ok, denyWrite: ['relative'] })).toMatch(/denied writes/);
    expect(commandListsProblem({ ...ok, denyWrite: undefined })).toMatch(/denied writes/);
    expect(commandListsProblem({ ...ok, readOnly: 'yes' })).toMatch(/readOnly/);
    expect(commandListsProblem({ ...ok, readOnly: undefined })).toMatch(/readOnly/);
  });
});

function fakeDocker(script: string) {
  const spawned: { args: string[]; child: ChildProcess }[] = [];
  const execs: string[][] = [];
  const docker: Docker = {
    spawn(args) {
      const child = spawn(process.execPath, ['-e', script], { stdio: ['pipe', 'pipe', 'pipe'] });
      spawned.push({ args, child });
      return child;
    },
    async exec(args) {
      execs.push(args);
      if (args[0] === 'rm') for (const s of spawned) s.child.kill('SIGKILL');
      return { code: 0, stdout: 'false\n', stderr: '' };
    },
  };
  return { docker, spawned, execs };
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

describe('running an engine command through the runner', () => {
  it('is a protocol that has engine-command (2 or later)', () => {
    expect(RUNNER_PROTOCOL_VERSION).toBeGreaterThanOrEqual(2);
  });

  it('streams the output, reports the exit code and starts the container with the sandbox it was asked for', async () => {
    const { docker, spawned } = fakeDocker(
      "process.stdout.write('out\\n'); process.stderr.write('err\\n'); process.exit(3)",
    );
    const address = await listen(docker);
    let out = '';
    const result = await runEngineCommandInContainer(address, { ...input, readOnly: true }, (t) => (out += t));
    expect(result).toEqual({ kind: 'finished', exitCode: 3 });
    expect(out).toContain('out');
    expect(out).toContain('err');
    expect(spawned).toHaveLength(1);
    const settings = JSON.parse(spawned[0]!.args.at(-2)!);
    expect(settings.filesystem.allowWrite).toEqual([]);
    expect(settings.filesystem.denyWrite).toEqual(input.denyWrite);
  });

  it('kills the container when the time is up', async () => {
    const { docker, execs } = fakeDocker('setInterval(() => {}, 1000)');
    const address = await listen(docker);
    const result = await runEngineCommandInContainer(address, { ...input, timeoutMs: 1000 }, () => {});
    expect(result).toEqual({ kind: 'timed_out' });
    expect(execs.some((e) => e[0] === 'rm')).toBe(true);
  });

  it('removes the container when the signal is aborted', async () => {
    const { docker, execs } = fakeDocker('setInterval(() => {}, 1000)');
    const address = await listen(docker);
    const controller = new AbortController();
    const pending = runEngineCommandInContainer(address, input, () => {}, controller.signal);
    setTimeout(() => controller.abort(), 200);
    expect(await pending).toMatchObject({ kind: 'failed' });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(execs.some((e) => e[0] === 'rm' && e[1] === '--force')).toBe(true);
  });

  it("refuses another Project's working copy, a foreign image and bad lists, starting nothing", async () => {
    const { docker, spawned } = fakeDocker('process.exit(0)');
    const address = await listen(docker);
    const other = await runEngineCommandInContainer(
      address,
      { ...input, cwd: '/data/projects/OTHER/working-copies/OTHER-1' },
      () => {},
    );
    expect(other).toMatchObject({ kind: 'failed', reason: expect.stringContaining('OTHER') });
    const image = await runEngineCommandInContainer(
      address,
      { ...input, image: 'evil:latest', projectId: 7 },
      () => {},
    );
    expect(image).toMatchObject({ kind: 'failed', reason: expect.stringContaining('not an Environment image') });
    const lists = await runEngineCommandInContainer(address, { ...input, denyWrite: ['x'] }, () => {});
    expect(lists).toMatchObject({ kind: 'failed', reason: expect.stringContaining('denied writes') });
    expect(spawned).toHaveLength(0);
  });
});
