import { describe, expect, it } from 'vitest';
import {
  type EngineApi,
  composeLayoutOf,
  planRecreate,
  swapContainer,
  updateRunner,
  updateWithCompose,
} from '../src/swap';

const ID = 'f'.repeat(64);
const inspect = (extra: Record<string, unknown> = {}) => ({
  Id: ID,
  Name: '/devailoop-runner-1',
  Image: 'sha256:old',
  Config: {
    Hostname: ID.slice(0, 12),
    Image: 'ghcr.io/acme/devailoop-runner:0.4.0',
    Env: ['PATH=/usr/bin', 'NODE_ENV=production', 'DEVAILOOP_VERSION=0.4.0', 'DEVAILOOP_RUNNER_UPDATES=off'],
    Labels: {
      'com.docker.compose.project': 'devailoop',
      'com.docker.compose.service': 'runner',
      'org.opencontainers.image.version': '0.4.0',
    },
    Cmd: ['node', '/app/dist/main.js'],
    Healthcheck: { Test: ['CMD', 'x'] },
    WorkingDir: '/app',
  },
  HostConfig: {
    NetworkMode: 'devailoop_default',
    RestartPolicy: { Name: 'unless-stopped' },
    Binds: ['/var/run/docker.sock:/var/run/docker.sock', 'worker-data:/data'],
    LogConfig: { Type: 'awslogs', Config: { 'awslogs-group': 'g' } },
    SecurityOpt: ['no-new-privileges'],
  },
  NetworkSettings: {
    Networks: {
      devailoop_default: {
        Aliases: ['runner', 'runner-1', ID.slice(0, 12)],
        IPAddress: '172.18.0.4',
        EndpointID: 'e1',
        NetworkID: 'n1',
      },
      other: { Aliases: ['runner'], IPAddress: '10.0.0.2', EndpointID: 'e2' },
    },
  },
  ...extra,
});
const oldImage = {
  Env: ['PATH=/usr/bin', 'NODE_ENV=production', 'DEVAILOOP_VERSION=0.4.0'],
  Labels: { 'org.opencontainers.image.version': '0.4.0' },
  Cmd: ['node', '/app/dist/main.js'],
  Healthcheck: { Test: ['CMD', 'x'] },
  WorkingDir: '/app',
};

describe('planRecreate', () => {
  const plan = planRecreate(inspect(), oldImage, 'ghcr.io/acme/devailoop-runner@sha256:new');
  const create = plan.create as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- inspecting a JSON fixture

  it('keeps HostConfig whole and the name', () => {
    expect(plan.name).toBe('devailoop-runner-1');
    expect(create.HostConfig).toEqual(inspect().HostConfig);
    expect(create.Image).toBe('ghcr.io/acme/devailoop-runner@sha256:new');
  });
  it('drops what the old image supplied, and keeps the rest', () => {
    expect(create.Env).toEqual(['DEVAILOOP_RUNNER_UPDATES=off']);
    expect(create.Labels).toEqual({
      'com.docker.compose.project': 'devailoop',
      'com.docker.compose.service': 'runner',
    });
    for (const key of ['Cmd', 'Healthcheck', 'WorkingDir', 'Hostname']) expect(create).not.toHaveProperty(key);
  });
  it('keeps a Cmd that was set on purpose, and a real hostname', () => {
    const own = planRecreate(
      inspect({ Config: { ...inspect().Config, Cmd: ['other'], Hostname: 'runner-host' } }),
      oldImage,
      'img',
    ).create as Record<string, unknown>;
    expect(own.Cmd).toEqual(['other']);
    expect(own.Hostname).toBe('runner-host');
  });
  it('joins the first network at create and the others after, with aliases and no addresses', () => {
    expect(create.NetworkingConfig).toEqual({
      EndpointsConfig: { devailoop_default: { Aliases: ['runner', 'runner-1'] } },
    });
    expect(plan.connect).toEqual([{ network: 'other', endpoint: { Aliases: ['runner'] } }]);
  });
  it('joins no network for host mode', () => {
    const host = planRecreate(
      inspect({ HostConfig: { NetworkMode: 'host' }, NetworkSettings: { Networks: { host: {} } } }),
      oldImage,
      'img',
    );
    expect(host.create).not.toHaveProperty('NetworkingConfig');
    expect(host.connect).toEqual([]);
  });
});

function fakeApi(
  failOn?: string,
  newState: Record<string, unknown> = { Running: true, Health: { Status: 'healthy' } },
) {
  const calls: string[] = [];
  const api: EngineApi = {
    async call(method, path) {
      calls.push(`${method} ${path}`);
      if (failOn && `${method} ${path}`.includes(failOn)) return { status: 500, body: { message: 'boom' } };
      if (method === 'GET' && path === `/containers/${ID}/json`) return { status: 200, body: inspect() };
      if (method === 'GET' && path.startsWith('/images/')) return { status: 200, body: { Config: oldImage } };
      if (path.startsWith('/containers/create')) return { status: 201, body: { Id: 'new1' } };
      if (method === 'GET' && path === '/containers/new1/json')
        return { status: 200, body: { Config: { Healthcheck: {} }, State: newState } };
      return { status: 204, body: null };
    },
  };
  return { api, calls };
}
const timings = { runningMs: 0, healthyMs: 0, stopSeconds: 1, pollMs: 0 };

describe('swapContainer', () => {
  it('stops, renames, creates, connects, starts and removes the old one', async () => {
    const { api, calls } = fakeApi();
    const result = await swapContainer(api, ID, 'img', timings, async () => {});
    expect(result.outcome).toBe('ok');
    expect(calls.filter((c) => !c.startsWith('GET'))).toEqual([
      `POST /containers/${ID}/stop?t=1`,
      `POST /containers/${ID}/rename?name=devailoop-runner-1-previous`,
      'POST /containers/create?name=devailoop-runner-1',
      'POST /networks/other/connect',
      'POST /containers/new1/start',
      `DELETE /containers/${ID}`,
    ]);
  });
  it('rolls back when the new container is unhealthy', async () => {
    const { api, calls } = fakeApi(undefined, { Running: true, Health: { Status: 'unhealthy' } });
    const result = await swapContainer(api, ID, 'img', timings, async () => {});
    expect(result).toMatchObject({ outcome: 'failed', restored: true });
    expect(calls.slice(-3)).toEqual([
      'DELETE /containers/new1?force=true',
      `POST /containers/${ID}/rename?name=devailoop-runner-1`,
      `POST /containers/${ID}/start`,
    ]);
  });
  it('rolls back when create fails, without removing a container that was never made', async () => {
    const { api, calls } = fakeApi('/containers/create');
    const result = await swapContainer(api, ID, 'img', timings, async () => {});
    expect(result).toMatchObject({ outcome: 'failed', restored: true });
    expect(calls.some((c) => c.startsWith('DELETE'))).toBe(false);
    expect(calls.at(-1)).toBe(`POST /containers/${ID}/start`);
  });
  it('says so when the old runner cannot be put back', async () => {
    const { api } = fakeApi('/start');
    const result = await swapContainer(api, ID, 'img', timings, async () => {});
    expect(result.restored).toBe(false);
    expect(result.detail).toContain('could not be put back');
  });
});

const withLabels = (labels: Record<string, string>) => {
  const container = inspect();
  container.Config.Labels = { ...container.Config.Labels, ...labels };
  return {
    ...container,
    Mounts: [{ Type: 'bind', Source: '/run/user/1/docker.sock', Destination: '/var/run/docker.sock' }],
  };
};
const SPLIT = {
  'com.docker.compose.project': 'devailoop-worker',
  'com.docker.compose.project.working_dir': '/home/me/dl',
  'com.docker.compose.project.config_files': '/home/me/dl/compose.yaml,/home/me/dl/compose.override.yaml',
};
const REF = `ghcr.io/acme/devailoop-runner@sha256:${'c'.repeat(64)}`;

describe('composeLayoutOf', () => {
  it('reads the project, folder and files of a compose.yaml install, and the socket the runner mounts', () => {
    expect(composeLayoutOf(withLabels(SPLIT))).toEqual({
      project: 'devailoop-worker',
      workingDir: '/home/me/dl',
      configFiles: ['/home/me/dl/compose.yaml', '/home/me/dl/compose.override.yaml'],
      environmentFiles: [],
      socketSource: '/run/user/1/docker.sock',
    });
  });
  it('is null for the single file and for a container Compose did not start', () => {
    expect(
      composeLayoutOf(
        withLabels({ ...SPLIT, 'com.docker.compose.project.config_files': '/home/me/dl/docker-compose.worker.yml' }),
      ),
    ).toBeNull();
    expect(composeLayoutOf(inspect({ Config: { Labels: {} } }))).toBeNull();
  });
});

describe('updating through the compose helper', () => {
  const layout = composeLayoutOf(
    withLabels({ ...SPLIT, 'com.docker.compose.project.environment_file': '/srv/my.env' }),
  )!;
  it('runs the new image as root with the socket and each folder mounted at its own path, and returns its result', async () => {
    const calls: string[][] = [];
    const result = await updateWithCompose(
      async (args) => {
        calls.push(args);
        return {
          code: 0,
          stdout: 'noise\n{"outcome":"ok","detail":"done","at":"2026-01-01T00:00:00.000Z"}\n',
          stderr: '',
        };
      },
      layout,
      ID,
      REF,
      '0.5.0',
    );
    expect(result).toEqual({ outcome: 'ok', detail: 'done', at: '2026-01-01T00:00:00.000Z' });
    const run = calls[0]!;
    expect(run.slice(0, 2)).toEqual(['run', '--rm']);
    expect(run).toContain(`devailoop.runner-compose=${ID}`);
    expect(run).toContain('0:0');
    expect(run).toContain('/run/user/1/docker.sock:/var/run/docker.sock');
    expect(run).toContain('/home/me/dl:/home/me/dl');
    expect(run).toContain('/srv:/srv');
    expect(run).toContain(REF);
    expect(JSON.parse(run.at(-1)!)).toMatchObject({
      project: 'devailoop-worker',
      repository: 'ghcr.io/acme/devailoop-runner',
      digest: `sha256:${'c'.repeat(64)}`,
      version: '0.5.0',
      environmentFiles: ['/srv/my.env'],
    });
  });
  it('refuses a Windows project folder without starting anything', async () => {
    let started = false;
    const windows = { ...layout, workingDir: 'C:\\dl', configFiles: ['C:\\dl\\compose.yaml'] };
    const result = await updateWithCompose(
      async () => ((started = true), { code: 0, stdout: '', stderr: '' }),
      windows,
      ID,
      REF,
      '0.5.0',
    );
    expect(result).toMatchObject({ outcome: 'refused', reason: 'windows-host' });
    expect(started).toBe(false);
  });
  it('fails with the exit code when the helper printed no result', async () => {
    const result = await updateWithCompose(
      async () => ({ code: 125, stdout: '', stderr: 'no such image' }),
      layout,
      ID,
      REF,
      '0.5.0',
    );
    expect(result.outcome).toBe('failed');
    expect(result.detail).toContain('125');
  });
  it('is chosen only for a compose.yaml install; the other one is swapped', async () => {
    const calls: string[] = [];
    const api = (labels: Record<string, string>): EngineApi => ({
      call: async (method, path) => {
        calls.push(`${method} ${path}`);
        return path.endsWith('/json') && path.includes('/containers/')
          ? { status: 200, body: withLabels(labels) }
          : { status: 500, body: { message: 'stop' } };
      },
    });
    let composed = false;
    const docker = async () => ((composed = true), { code: 0, stdout: '{"outcome":"ok","detail":"x"}', stderr: '' });
    await updateRunner(api(SPLIT), docker, ID, REF, '0.5.0');
    expect(composed).toBe(true);
    composed = false;
    const single = await updateRunner(
      api({ 'com.docker.compose.project.config_files': '/a/docker-compose.worker.yml' }),
      docker,
      ID,
      REF,
      '0.5.0',
    );
    expect(composed).toBe(false);
    expect(single.outcome).toBe('failed');
  });
});
