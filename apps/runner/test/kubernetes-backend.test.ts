import type { V1Pod, V1Secret } from '@kubernetes/client-node';
import type { Readable, Writable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import type { RunEvents } from '../src/backend';
import { DEFAULT_CONTAINER_SETTINGS } from '../src/docker-args';
import type { KubernetesImages } from '../src/kubernetes-images';
import type { KubeApi, PodStatus } from '../src/kubernetes/api';
import { createKubernetesBackend } from '../src/kubernetes/backend';
import { sessionPod, type PodSettings } from '../src/kubernetes/pod-spec';
import { profileOf } from '../src/engines';

const settings: PodSettings = {
  namespace: 'devailoop',
  dataClaim: 'worker-data',
  owner: 'worker-data',
  seccompProfile: 'devailoop/agent.json',
  limits: DEFAULT_CONTAINER_SETTINGS,
};

/** Whether labels match a selector of `key=value` pairs, as the API server decides it. */
const selects = (selector: string, labels: Record<string, string> = {}) =>
  selector.split(',').every((pair) => labels[pair.split('=')[0]!] === pair.split('=')[1]);

/** A cluster in memory: pods that are created, start at once, and end when the test says. */
function fakeApi(over: Partial<KubeApi> = {}) {
  const pods = new Map<string, V1Pod>();
  const secrets = new Map<string, V1Secret>();
  const status = new Map<string, PodStatus>();
  const attached = new Map<string, { stdin: Readable; stdout: Writable; stderr: Writable; end: () => void }>();
  const execs: { pod: string; command: string[] }[] = [];
  const api: KubeApi = {
    createSecret: async (secret) => void secrets.set(secret.metadata!.name!, secret),
    deleteSecret: async (name) => void secrets.delete(name),
    createPod: async (pod) => {
      pods.set(pod.metadata!.name!, pod);
      status.set(pod.metadata!.name!, { started: true });
    },
    deletePod: async (name) => {
      pods.delete(name);
      status.delete(name);
      attached.get(name)?.end();
    },
    podStatus: async (name) => status.get(name) ?? null,
    listPods: async (selector) =>
      [...pods.values()]
        .filter((pod) => selects(selector, pod.metadata!.labels))
        .map((pod) => ({
          name: pod.metadata!.name!,
          images: [pod.spec!.containers[0]!.image!],
          ...(pod.metadata!.labels?.['devailoop.instance']
            ? { instance: pod.metadata!.labels['devailoop.instance'] }
            : {}),
        })),
    listSecrets: async (selector) =>
      [...secrets.values()]
        .filter((secret) => selects(selector, secret.metadata!.labels))
        .map((secret) => secret.metadata!.name!),
    attach: async (pod, io, onClose) => {
      const end = () => {
        io.stdout.end();
        onClose();
      };
      attached.set(pod, { ...io, end });
      return { close: end };
    },
    logs: async (pod, out) => {
      out.write(Buffer.from(`log of ${pod}\n`));
    },
    exec: async (pod, command) => {
      execs.push({ pod, command });
      return { exit: Promise.resolve(0), close: () => {} };
    },
    ...over,
  };
  return { api, pods, secrets, status, attached, execs };
}

const images = (reference: string | null = 'registry.example.com/devailoop-agent-base@sha256:abc'): KubernetesImages =>
  ({
    reference: async () => reference,
    environmentImageProblem: async () => null,
    buildEnvironmentImage: async () => null,
    ensureAgentBase: async () => null,
    baseImageId: async () => 'sha256:abc',
    pruneEnvironmentImages: async () => ({ removed: [] }),
    removeLeftoverCandidates: async () => 0,
    otherInstances: async () => [],
    screenshotImage: async () => ({
      reference: 'registry.example.com/devailoop-screenshot@sha256:abc',
      pulledMs: null,
    }),
  }) as KubernetesImages;

function backendOf(
  cluster: ReturnType<typeof fakeApi>,
  reference?: string | null,
  extra: Partial<Parameters<typeof createKubernetesBackend>[0]> = {},
) {
  return createKubernetesBackend({
    api: cluster.api,
    settings,
    screenshotImage: () => ({ image: 'ghcr.io/acme/devailoop-screenshot:1.2.3' }),
    ...extra,
    images: () => images(reference),
    log: () => {},
    pollMs: 1,
    endTimeoutMs: 200,
    startTimeoutMs: 200,
  });
}

function recorder() {
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  type Done = Parameters<RunEvents['exit']>[0] | { error: string };
  let resolve: (value: Done) => void = () => {};
  const done = { promise: new Promise<Done>((r) => (resolve = r)), resolve: (value: Done) => resolve(value) };
  const events: RunEvents = {
    stdout: (chunk) => out.push(chunk),
    stderr: (chunk) => err.push(chunk),
    error: (message) => done.resolve({ error: message }),
    exit: (result) => done.resolve(result),
  };
  return {
    events,
    done: done.promise,
    out: () => Buffer.concat(out).toString(),
    err: () => Buffer.concat(err).toString(),
  };
}

const spec = {
  project: 'SHOP',
  cwd: '/data/projects/SHOP/working-copies/SHOP-1',
  env: { ANTHROPIC_API_KEY: 'sk-ant-secret' },
  args: ['--print'],
  profile: profileOf(),
  readOnly: false,
};

describe('the Kubernetes backend', () => {
  it('says it is the Kubernetes backend', () => {
    expect(backendOf(fakeApi()).kind).toBe('kubernetes');
  });

  it('runs a session as a pod with its environment in a Secret, passing stdio and the exit', async () => {
    const cluster = fakeApi();
    const run = recorder();
    const container = backendOf(cluster).runSession(spec, run.events);
    await vi.waitFor(() => expect(cluster.attached.has(container.name)).toBe(true));

    const pod = cluster.pods.get(container.name)!;
    expect(pod.spec!.containers[0]!.image).toBe('registry.example.com/devailoop-agent-base@sha256:abc');
    expect(JSON.stringify(pod)).not.toContain('sk-ant-secret');
    expect(cluster.secrets.get(container.name)?.stringData).toEqual({ ANTHROPIC_API_KEY: 'sk-ant-secret' });

    const io = cluster.attached.get(container.name)!;
    const input: Buffer[] = [];
    io.stdin.on('data', (chunk: Buffer) => input.push(chunk));
    container.write(Buffer.from('hello'));
    io.stdout.write(Buffer.from('answer'));
    io.stderr.write(Buffer.from('warning'));
    await vi.waitFor(() => expect(Buffer.concat(input).toString()).toBe('hello'));
    expect(run.out()).toBe('answer');
    expect(run.err()).toBe('warning');

    cluster.status.set(container.name, { started: true, terminated: { exitCode: 3, signal: null, oomKilled: false } });
    io.end();
    expect(await run.done).toEqual({ code: 3, signal: null, outOfMemory: false });
    // The pod and its Secret are gone once it ended.
    expect(cluster.pods.size).toBe(0);
    expect(cluster.secrets.size).toBe(0);
  });

  it('reports a pod killed at its memory limit as out of memory', async () => {
    const cluster = fakeApi();
    const run = recorder();
    const container = backendOf(cluster).runSession(spec, run.events);
    await vi.waitFor(() => expect(cluster.attached.has(container.name)).toBe(true));
    cluster.status.set(container.name, { started: true, terminated: { exitCode: 137, signal: 9, oomKilled: true } });
    cluster.attached.get(container.name)!.end();
    expect(await run.done).toEqual({ code: 137, signal: null, outOfMemory: true });
    expect(run.err()).toContain('ran out of memory at its limit of 8g');
  });

  it('deletes the pod and its Secret when the connection drops (the server removes the container)', async () => {
    const cluster = fakeApi();
    const run = recorder();
    const container = backendOf(cluster).runSession(spec, run.events);
    await vi.waitFor(() => expect(cluster.attached.has(container.name)).toBe(true));
    container.remove();
    await vi.waitFor(() => expect(cluster.pods.size + cluster.secrets.size).toBe(0));
    await run.done;
  });

  it('deletes a pod whose removal was asked for before it was made', async () => {
    const cluster = fakeApi();
    const run = recorder();
    const container = backendOf(cluster).runSession(spec, run.events);
    container.remove();
    expect(await run.done).toEqual({ code: null, signal: 'SIGKILL', outOfMemory: false });
    expect(cluster.pods.size).toBe(0);
    expect(cluster.secrets.size).toBe(0);
  });

  it('reports one exit when a run is removed while its pod is pending, or its image is looked up', async () => {
    const cluster = fakeApi();
    cluster.api.createPod = async (pod) => {
      cluster.pods.set(pod.metadata!.name!, pod);
      cluster.status.set(pod.metadata!.name!, {
        started: false,
        waiting: { reason: 'ContainerCreating', message: '' },
      });
    };
    const run = recorder();
    const exits = vi.fn();
    const container = backendOf(cluster).runCommand(
      { project: 'SHOP', cwd: spec.cwd, script: 'sleep 99', allowedDomains: [], denyRead: [] },
      { ...run.events, exit: (result) => (exits(result), run.events.exit(result)) },
    );
    await vi.waitFor(() => expect(cluster.pods.has(container.name)).toBe(true));
    container.remove();
    expect(await run.done).toEqual({ code: null, signal: 'SIGKILL', outOfMemory: false });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(exits).toHaveBeenCalledTimes(1);
    expect(cluster.pods.size).toBe(0);
  });

  it('reports one exit when the removal comes during the image lookup', async () => {
    const cluster = fakeApi();
    let release: (image: string) => void = () => {};
    const backend = createKubernetesBackend({
      api: cluster.api,
      settings,
      images: () => ({ ...images(), reference: () => new Promise<string>((resolve) => (release = resolve)) }),
      log: () => {},
      pollMs: 1,
    });
    const run = recorder();
    const container = backend.runSession(spec, run.events);
    container.remove();
    release('img');
    expect(await run.done).toEqual({ code: null, signal: 'SIGKILL', outOfMemory: false });
    expect(cluster.pods.size).toBe(0);
  });

  it('passes on the output and exit of a session whose program ended before attach', async () => {
    const cluster = fakeApi({
      attach: async () => {
        throw new Error('cannot attach to a container in a completed pod');
      },
    });
    const create = cluster.api.createPod;
    cluster.api.createPod = async (pod) => {
      await create(pod);
      cluster.status.set(pod.metadata!.name!, {
        started: true,
        terminated: { exitCode: 2, signal: null, oomKilled: false },
      });
    };
    const run = recorder();
    const container = backendOf(cluster).runSession(spec, run.events);
    expect(await run.done).toEqual({ code: 2, signal: null, outOfMemory: false });
    expect(run.err()).toBe(`log of ${container.name}\n`);
    expect(cluster.pods.size + cluster.secrets.size).toBe(0);
  });

  it('does the same when the program ends between the pod’s start and the attach', async () => {
    const cluster = fakeApi();
    cluster.api.attach = async (pod) => {
      cluster.status.set(pod, { started: true, terminated: { exitCode: 2, signal: null, oomKilled: false } });
      throw new Error('cannot attach to a container in a completed pod');
    };
    const run = recorder();
    backendOf(cluster).runSession(spec, run.events);
    expect(await run.done).toEqual({ code: 2, signal: null, outOfMemory: false });
  });

  it('kills with the pod’s deletion, and tells other signals to the program', async () => {
    const cluster = fakeApi();
    const run = recorder();
    const container = backendOf(cluster).runSession(spec, run.events);
    await vi.waitFor(() => expect(cluster.attached.has(container.name)).toBe(true));
    container.signal('SIGTERM');
    await vi.waitFor(() => expect(cluster.execs).toEqual([{ pod: container.name, command: ['kill', '-TERM', '1'] }]));
    container.signal('SIGKILL');
    await vi.waitFor(() => expect(cluster.pods.size).toBe(0));
    await run.done;
  });

  it('runs a command to its end, with its log as output', async () => {
    const cluster = fakeApi();
    const run = recorder();
    const container = backendOf(cluster).runCommand(
      { project: 'SHOP', cwd: spec.cwd, script: 'pnpm test', allowedDomains: [], denyRead: [] },
      run.events,
    );
    await vi.waitFor(() => expect(cluster.pods.has(container.name)).toBe(true));
    cluster.status.set(container.name, { started: true, terminated: { exitCode: 1, signal: null, oomKilled: false } });
    expect(await run.done).toEqual({ code: 1, signal: null, outOfMemory: false });
    expect(run.out()).toBe(`log of ${container.name}\n`);
    expect(cluster.secrets.size).toBe(0);
    expect(cluster.pods.size).toBe(0);
  });

  it('says why when the image is not in the registry, and makes no pod', async () => {
    const cluster = fakeApi();
    const run = recorder();
    backendOf(cluster, null).runSession(spec, run.events);
    expect(await run.done).toEqual({ error: 'the image is not in the registry' });
    expect(cluster.pods.size).toBe(0);
  });

  it('says why when the image cannot be pulled, and deletes the pod', async () => {
    const cluster = fakeApi();
    cluster.api.createPod = async (pod) => {
      cluster.pods.set(pod.metadata!.name!, pod);
      cluster.status.set(pod.metadata!.name!, {
        started: false,
        waiting: { reason: 'ImagePullBackOff', message: 'unauthorized\nmore' },
      });
    };
    const run = recorder();
    backendOf(cluster).runSession(spec, run.events);
    const result = await run.done;
    expect(result).toMatchObject({ error: expect.stringContaining('ImagePullBackOff: unauthorized') });
    await vi.waitFor(() => expect(cluster.pods.size).toBe(0));
    expect(cluster.secrets.size).toBe(0);
  });

  it('removes the pods and Secrets a stopped runner left, and is busy while one runs', async () => {
    const cluster = fakeApi();
    const backend = backendOf(cluster);
    const labels = { 'devailoop.session': '1', 'devailoop.owner': 'worker-data' };
    await cluster.api.createPod({
      metadata: { name: 'left', labels },
      spec: { containers: [{ name: 'agent', image: 'x' }] },
    });
    await cluster.api.createSecret({ metadata: { name: 'left', labels } });
    expect(await backend.busyReason()).toMatch(/still running/);
    expect(await backend.removeLeftovers()).toEqual({ containers: 1, images: 0, baseImages: 0 });
    expect(cluster.pods.size + cluster.secrets.size).toBe(0);
    expect(await backend.busyReason()).toBeNull();
  });

  it('runs commands of the new engine in one pod, and ends the lease when the pod goes', async () => {
    const cluster = fakeApi();
    const backend = backendOf(cluster);
    const ended = vi.fn();
    const lease = await backend.startEngineContainer(
      { project: 'SHOP', cwd: spec.cwd, readOnly: false },
      new AbortController().signal,
      ended,
    );
    if (!lease || 'problem' in lease) throw new Error('no pod');
    const run = recorder();
    const command = lease.exec(
      {
        project: 'SHOP',
        cwd: spec.cwd,
        script: 'ls',
        allowedDomains: [],
        denyRead: [],
        denyWrite: [],
        readOnly: false,
      },
      run.events,
    );
    expect(await run.done).toEqual({ code: 0, signal: null, outOfMemory: false });
    command.kill();
    await vi.waitFor(() => expect(cluster.execs.some((e) => e.command[2]?.includes('kill -KILL'))).toBe(true));
    cluster.status.delete(lease.name);
    await vi.waitFor(() => expect(ended).toHaveBeenCalled(), { timeout: 4000 });
  });

  it('removes the engine pod when the worker goes away', async () => {
    const cluster = fakeApi();
    const abort = new AbortController();
    const lease = await backendOf(cluster).startEngineContainer(
      { project: 'SHOP', cwd: spec.cwd, readOnly: true },
      abort.signal,
      () => {},
    );
    expect(lease).not.toBeNull();
    abort.abort();
    await vi.waitFor(() => expect(cluster.pods.size).toBe(0));
  });

  const failingCheck = (code: number, log: string) => {
    const cluster = fakeApi();
    cluster.api.createPod = async (pod) => {
      cluster.pods.set(pod.metadata!.name!, pod);
      cluster.status.set(pod.metadata!.name!, {
        started: true,
        terminated: { exitCode: code, signal: null, oomKilled: false },
      });
    };
    cluster.api.logs = async (_pod, out) => void out.write(Buffer.from(log));
    return cluster;
  };

  it('runs the sandbox check in a pod set up as a session’s is, without the data volume, and removes it', async () => {
    const cluster = fakeApi();
    let checkPod: V1Pod | undefined;
    cluster.api.createPod = async (pod) => {
      cluster.pods.set(pod.metadata!.name!, pod);
      cluster.status.set(pod.metadata!.name!, {
        started: true,
        terminated: { exitCode: 0, signal: null, oomKilled: false },
      });
      checkPod = pod;
    };
    expect(await backendOf(cluster).checkSandbox()).toEqual({ available: true });
    expect(cluster.pods.size).toBe(0);
    const session = sessionPod(settings, {
      name: 's',
      project: 'SHOP',
      image: 'img',
      cwd: spec.cwd,
      args: [],
      profile: profileOf(),
      readOnly: false,
      hasEnv: false,
    });
    expect(JSON.stringify(checkPod)).not.toContain('/data');
    expect(checkPod!.spec!.volumes ?? []).toEqual([]);
    expect(checkPod!.spec!.hostUsers).toBe(false);
    expect(checkPod!.spec!.hostUsers).toBe(session.spec!.hostUsers);
    const context = checkPod!.spec!.containers[0]!.securityContext;
    expect(context).toMatchObject({ procMount: 'Unmasked', capabilities: { drop: ['ALL'] } });
    expect(context).toEqual(session.spec!.containers[0]!.securityContext);
    expect(context!.seccompProfile ?? checkPod!.spec!.securityContext?.seccompProfile).toBeDefined();
  });

  it('runs the sandbox check again after a failure, but remembers a pass', async () => {
    const created: string[] = [];
    const checked = (code: number) => {
      const cluster = failingCheck(code, 'bwrap: No permissions to create new namespace\n');
      const create = cluster.api.createPod;
      cluster.api.createPod = async (pod) => (created.push(pod.metadata!.name!), create(pod));
      return backendOf(cluster);
    };
    const failing = checked(4);
    expect(await failing.checkSandbox()).toMatchObject({ available: false });
    expect(await failing.checkSandbox()).toMatchObject({ available: false });
    expect(created).toHaveLength(2);
    created.length = 0;
    const passing = checked(0);
    expect(await passing.checkSandbox()).toEqual({ available: true });
    expect(await passing.checkSandbox()).toEqual({ available: true });
    expect(created).toHaveLength(1);
  });

  it('says what controls the runner’s pods when the sandbox check fails, not the worker’s chart values', async () => {
    const proc = await backendOf(
      failingCheck(4, "bwrap: Can't mount proc on /newroot/proc: Operation not permitted\n"),
    ).checkSandbox();
    expect(proc).toMatchObject({ available: false, reason: expect.stringContaining('nothing to switch on') });
    const seccomp = await backendOf(failingCheck(4, 'bwrap: No permissions to create new namespace\n')).checkSandbox();
    expect(seccomp).toMatchObject({
      available: false,
      reason: expect.stringContaining('DEVAILOOP_AGENT_SECCOMP_PROFILE'),
    });
    for (const reply of [proc, seccomp]) {
      expect(JSON.stringify(reply)).not.toMatch(/userNamespaces\.enabled|appArmor\.type|seccomp\.type|docker compose/);
    }
  });

  it('runs the Local LLM check in a pod at the host it is given', async () => {
    const cluster = failingCheck(7, 'curl: (7) Failed to connect to ollama.llm.svc port 11434\n');
    let url = '';
    const create = cluster.api.createPod;
    cluster.api.createPod = async (pod) => {
      url = JSON.stringify(pod.spec!.containers[0]!.command);
      await create(pod);
    };
    const reply = await backendOf(cluster).checkLocalLlm({ host: 'ollama.llm.svc', port: 11434, model: 'qwen' });
    expect(url).toContain('http://ollama.llm.svc:11434');
    expect(reply).toMatchObject({
      ok: false,
      kind: 'unreachable',
      detail: expect.stringContaining('Failed to connect'),
    });
    expect(cluster.pods.size).toBe(0);
  });

  describe('binding to an instance', () => {
    const podOf = (name: string, instance: string) =>
      ({
        metadata: { name, labels: { 'devailoop.session': '1', 'devailoop.instance': instance } },
        spec: { containers: [{ name: 'agent', image: 'x' }] },
      }) as V1Pod;

    it('refuses when another instance’s pods are in the namespace', async () => {
      const cluster = fakeApi();
      await cluster.api.createPod(podOf('other-pod', 'other-instance'));
      const reason = await backendOf(cluster).bindInstance('my-instance');
      expect(reason).toContain('other-instance');
    });

    it('refuses when another instance’s images are in the registry path', async () => {
      const backend = createKubernetesBackend({
        api: fakeApi().api,
        settings,
        images: () => ({ ...images(), otherInstances: async () => ['image-instance'] }),
        log: () => {},
      });
      expect(await backend.bindInstance('my-instance')).toContain('image-instance');
    });

    it('accepts its own pods and an empty namespace', async () => {
      const cluster = fakeApi();
      await cluster.api.createPod(podOf('my-pod', 'my-instance'));
      expect(await backendOf(cluster).bindInstance('my-instance')).toBeNull();
    });
  });

  it('removes the leftover pods and Secrets of its owner only', async () => {
    const cluster = fakeApi();
    const labelled = (name: string, labels: Record<string, string>) => ({
      metadata: { name, labels },
      spec: { containers: [{ name: 'agent', image: 'x' }] },
    });
    const own = { 'devailoop.session': '1', 'devailoop.owner': 'worker-data' };
    await cluster.api.createPod(labelled('mine', own));
    await cluster.api.createPod(labelled('other-owner', { ...own, 'devailoop.owner': 'someone-else' }));
    await cluster.api.createPod(labelled('not-ours', { 'devailoop.owner': 'worker-data' }));
    await cluster.api.createSecret({ metadata: { name: 'mine', labels: own } });
    await cluster.api.createSecret({ metadata: { name: 'other-owner', labels: { ...own, 'devailoop.owner': 'x' } } });
    const result = await backendOf(cluster).removeLeftovers();
    expect(result.containers).toBe(1);
    expect([...cluster.pods.keys()].sort()).toEqual(['not-ours', 'other-owner']);
    expect([...cluster.secrets.keys()]).toEqual(['other-owner']);
  });

  describe('screenshots', () => {
    const variants = [{ html: '<p>a</p>' }, { html: '<p>b</p>' }];
    const png = Buffer.from('png').toString('base64');
    const lines = (...results: object[]) => results.map((r) => JSON.stringify(r)).join('\n') + '\n';
    const podOf = (cluster: ReturnType<typeof fakeApi>) => [...cluster.pods.keys()][0]!;
    const noBackendSignal = new AbortController().signal;

    it('runs the pages in a pod of their own, sent on stdin, and reads its output lines', async () => {
      const cluster = fakeApi();
      let received = '';
      const attach = cluster.api.attach;
      cluster.api.attach = (pod, io, onClose) => {
        io.stdin.on('data', (chunk: Buffer) => (received += chunk.toString()));
        return attach(pod, io, onClose);
      };
      const pulling = vi.fn();
      const reply = backendOf(cluster).screenshot({ variants }, { onPulling: pulling, signal: noBackendSignal });
      await vi.waitFor(() => expect(cluster.attached.size).toBe(1));
      const name = podOf(cluster);
      const pod = cluster.pods.get(name)!;
      expect(pod.metadata!.labels).toMatchObject({ 'devailoop.screenshot': '1', 'devailoop.owner': 'worker-data' });
      expect(pod.metadata!.labels).not.toHaveProperty('devailoop.session');
      expect(pod.spec!.containers[0]!.image).toBe('registry.example.com/devailoop-screenshot@sha256:abc');
      const io = cluster.attached.get(name)!;
      io.stdout.write(lines({ index: 0, png }, { index: 1, error: 'too tall' }));
      cluster.status.set(name, { started: true, terminated: { exitCode: 0, signal: null, oomKilled: false } });
      io.end();
      expect(await reply).toEqual({
        ok: true,
        pulledMs: null,
        results: [{ png }, { error: 'too tall' }],
      });
      expect(JSON.parse(received)).toEqual({ variants, timeoutMs: 15_000 });
      await vi.waitFor(() => expect(cluster.pods.size).toBe(0));
    });

    it('keeps what was screenshotted when the time limit comes, and removes the pod', async () => {
      const cluster = fakeApi();
      const reply = backendOf(cluster, undefined, { screenshotLimitMs: 300 }).screenshot(
        { variants },
        { onPulling: () => {}, signal: noBackendSignal },
      );
      await vi.waitFor(() => expect(cluster.attached.size).toBe(1));
      cluster.attached.get(podOf(cluster))!.stdout.write(lines({ index: 0, png }));
      expect(await reply).toMatchObject({
        ok: true,
        results: [{ png }, { error: 'the screenshot tool took too long and was stopped before it' }],
      });
      await vi.waitFor(() => expect(cluster.pods.size).toBe(0));
    });

    it('removes the pod when the request is given up on', async () => {
      const cluster = fakeApi();
      const controller = new AbortController();
      const reply = backendOf(cluster).screenshot({ variants }, { onPulling: () => {}, signal: controller.signal });
      await vi.waitFor(() => expect(cluster.attached.size).toBe(1));
      controller.abort();
      expect(await reply).toEqual({ ok: false, reason: 'The request was given up on.' });
      await vi.waitFor(() => expect(cluster.pods.size).toBe(0));
    });

    it('removes the pod when the request is given up on while it is being created', async () => {
      const cluster = fakeApi();
      const controller = new AbortController();
      const create = cluster.api.createPod;
      let createdNow: () => void = () => {};
      const created = new Promise<void>((resolve) => (createdNow = resolve));
      cluster.api.createPod = async (pod) => {
        controller.abort();
        await new Promise((resolve) => setTimeout(resolve, 20));
        await create(pod);
        createdNow();
      };
      const backend = backendOf(cluster);
      const reply = await backend.screenshot({ variants }, { onPulling: () => {}, signal: controller.signal });
      expect(reply).toEqual({ ok: false, reason: 'The request was given up on.' });
      // The pod only exists from here on: it is what the runner deletes afterwards that is checked.
      await created;
      await vi.waitFor(() => expect(cluster.pods.size).toBe(0));
      expect(await backend.busyReason()).toBeNull();
    });

    it('removes the pod when the request is given up on before its container has started', async () => {
      const cluster = fakeApi();
      const controller = new AbortController();
      cluster.api.createPod = async (pod) => {
        cluster.pods.set(pod.metadata!.name!, pod);
        cluster.status.set(pod.metadata!.name!, { started: false });
        setTimeout(() => controller.abort(), 20);
      };
      const backend = backendOf(cluster);
      const reply = await backend.screenshot({ variants }, { onPulling: () => {}, signal: controller.signal });
      expect(reply).toEqual({ ok: false, reason: 'The request was given up on.' });
      await vi.waitFor(() => expect(cluster.pods.size).toBe(0));
      expect(await backend.busyReason()).toBeNull();
    });

    it('reads the log of a program that ended before the attach', async () => {
      const cluster = fakeApi();
      cluster.api.createPod = async (pod) => {
        cluster.pods.set(pod.metadata!.name!, pod);
        cluster.status.set(pod.metadata!.name!, {
          started: true,
          terminated: { exitCode: 0, signal: null, oomKilled: false },
        });
      };
      cluster.api.logs = async (_pod, out) => void out.write(Buffer.from(lines({ index: 0, png }, { index: 1, png })));
      expect(
        await backendOf(cluster).screenshot({ variants }, { onPulling: () => {}, signal: noBackendSignal }),
      ).toMatchObject({ ok: true, results: [{ png }, { png }] });
    });

    it('says why when the pod fails or the image is not to be had', async () => {
      const cluster = fakeApi();
      const reply = backendOf(cluster).screenshot({ variants }, { onPulling: () => {}, signal: noBackendSignal });
      await vi.waitFor(() => expect(cluster.attached.size).toBe(1));
      const name = podOf(cluster);
      cluster.status.set(name, { started: true, terminated: { exitCode: 1, signal: null, oomKilled: false } });
      cluster.attached.get(name)!.end();
      expect(await reply).toEqual({ ok: false, reason: 'The screenshot tool failed: exit 1' });
      const refused = createKubernetesBackend({
        api: fakeApi().api,
        settings,
        images: () => images(),
        log: () => {},
        screenshotImage: () => ({ problem: 'no version' }),
      });
      expect(await refused.screenshot({ variants }, { onPulling: () => {}, signal: noBackendSignal })).toEqual({
        ok: false,
        reason: 'no version',
      });
    });

    it('counts a screenshot pod in what the runner removes and in being busy', async () => {
      const cluster = fakeApi();
      const backend = backendOf(cluster);
      void backend.screenshot({ variants }, { onPulling: () => {}, signal: noBackendSignal });
      await vi.waitFor(() => expect(cluster.pods.size).toBe(1));
      expect(await backend.busyReason()).toMatch(/screenshot pod/);
      expect((await backend.removeLeftovers()).containers).toBe(1);
      expect(cluster.pods.size).toBe(0);
    });
  });
});
