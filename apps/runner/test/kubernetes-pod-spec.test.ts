import { describe, expect, it } from 'vitest';
import { DEFAULT_CONTAINER_SETTINGS, SANDBOX_TMPDIR } from '../src/docker-args';
import {
  type PodSettings,
  commandPod,
  engineContainerPod,
  engineExecCommand,
  envSecret,
  labelValue,
  localLlmCheckPod,
  quantityOf,
  sandboxCheckPod,
  screenshotPod,
  sessionPod,
} from '../src/kubernetes/pod-spec';

const settings: PodSettings = {
  namespace: 'devailoop',
  dataClaim: 'worker-data',
  owner: 'worker-data',
  seccompProfile: 'devailoop/agent.json',
  limits: DEFAULT_CONTAINER_SETTINGS,
};
const cwd = '/data/projects/SHOP/working-copies/SHOP-1';
const session = (over: Partial<Parameters<typeof sessionPod>[1]> = {}, with_: Partial<PodSettings> = {}) =>
  sessionPod(
    { ...settings, ...with_ },
    {
      name: 'devailoop-session-1',
      project: 'SHOP',
      image: 'registry.example.com/devailoop-agent-base@sha256:abc',
      instance: 'inst-1',
      cwd,
      args: ['--output-format', 'stream-json'],
      hasEnv: true,
      ...over,
    },
  );
const container = (pod: ReturnType<typeof session>) => pod.spec!.containers[0]!;

describe('the pod of a session', () => {
  const pod = session();

  it('runs the engine in the image by digest as the agent user, with stdin open', () => {
    expect(container(pod).image).toBe('registry.example.com/devailoop-agent-base@sha256:abc');
    expect(container(pod).command).toEqual(['/usr/bin/tini', '--', 'claude', '--output-format', 'stream-json']);
    expect(container(pod).workingDir).toBe(cwd);
    expect(container(pod).stdin).toBe(true);
    expect(container(pod).stdinOnce).toBe(true);
    expect(pod.spec?.securityContext).toMatchObject({ runAsNonRoot: true, runAsUser: 1001, runAsGroup: 1001 });
    expect(pod.spec?.restartPolicy).toBe('Never');
  });

  it('has no capability, no privilege escalation, an unmasked /proc in a user namespace', () => {
    expect(container(pod).securityContext).toMatchObject({
      allowPrivilegeEscalation: false,
      capabilities: { drop: ['ALL'] },
      procMount: 'Unmasked',
    });
    expect(pod.spec?.hostUsers).toBe(false);
  });

  it('uses the runner’s seccomp profile (Localhost), or none when told', () => {
    expect(pod.spec?.securityContext?.seccompProfile).toEqual({
      type: 'Localhost',
      localhostProfile: 'devailoop/agent.json',
    });
    const open = session({}, { limits: { ...DEFAULT_CONTAINER_SETTINGS, seccomp: 'unconfined' } });
    expect(open.spec?.securityContext?.seccompProfile).toEqual({ type: 'Unconfined' });
  });

  it('has no AppArmor profile that refuses the sandbox’s mounts, unless one is named', () => {
    expect(container(pod).securityContext?.appArmorProfile).toEqual({ type: 'Unconfined' });
    const named = session({}, { limits: { ...DEFAULT_CONTAINER_SETTINGS, apparmor: 'devailoop-agent' } });
    expect(container(named).securityContext?.appArmorProfile).toEqual({
      type: 'Localhost',
      localhostProfile: 'devailoop-agent',
    });
  });

  it('has memory and CPU limits from the settings', () => {
    expect(container(pod).resources?.limits).toEqual({ memory: '8Gi' });
    expect(container(pod).resources?.requests).toEqual({ cpu: '500m' });
    const capped = session({}, { limits: { ...DEFAULT_CONTAINER_SETTINGS, memory: '512m', cpus: '1.5' } });
    expect(container(capped).resources?.limits).toEqual({ memory: '512Mi', cpu: '1.5' });
  });

  it('runs the program under an init, as Docker’s --init does, so signals reach it', () => {
    expect(container(pod).command?.slice(0, 3)).toEqual(['/usr/bin/tini', '--', 'claude']);
  });

  it('never asks for more CPU than the limit allows', () => {
    const small = session({}, { limits: { ...DEFAULT_CONTAINER_SETTINGS, cpus: '0.25' } });
    expect(container(small).resources).toMatchObject({ limits: { cpu: '0.25' }, requests: { cpu: '250m' } });
    const wide = session({}, { limits: { ...DEFAULT_CONTAINER_SETTINGS, cpus: '4' } });
    expect(container(wide).resources?.requests).toEqual({ cpu: '500m' });
  });

  it('mounts only the session’s parts of the volume, at the same paths', () => {
    expect(container(pod).volumeMounts).toEqual([
      { name: 'data', mountPath: '/data/claude-configs/SHOP', subPath: 'claude-configs/SHOP' },
      { name: 'data', mountPath: '/data/projects/SHOP', subPath: 'projects/SHOP' },
    ]);
    expect(pod.spec?.volumes).toEqual([{ name: 'data', persistentVolumeClaim: { claimName: 'worker-data' } }]);
    const mounted = JSON.stringify(container(pod).volumeMounts);
    for (const never of ['bundle', 'sdk', 'credential', 'github-app']) expect(mounted).not.toContain(never);
  });

  it('mounts the working directory of a chat without a working copy, and read-only for a review', () => {
    const chat = session({ cwd: '/data/chats/SHOP-chat-1' });
    expect(container(chat).volumeMounts?.at(-1)).toEqual({
      name: 'data',
      mountPath: '/data/chats/SHOP-chat-1',
      subPath: 'chats/SHOP-chat-1',
    });
    const review = session({ readOnly: true });
    expect(container(review).volumeMounts?.at(-1)).toEqual({
      name: 'data',
      mountPath: cwd,
      subPath: 'projects/SHOP/working-copies/SHOP-1',
      readOnly: true,
    });
    expect(container(review).volumeMounts?.[1]).not.toHaveProperty('readOnly');
  });

  it('sets HOME, the config directory and TMPDIR to its own, and takes the rest from a Secret', () => {
    expect(container(pod).env).toEqual([
      { name: 'TMPDIR', value: SANDBOX_TMPDIR },
      { name: 'HOME', value: '/data/projects/SHOP/home' },
      { name: 'CLAUDE_CONFIG_DIR', value: '/data/claude-configs/SHOP' },
    ]);
    expect(container(pod).envFrom).toEqual([{ secretRef: { name: 'devailoop-session-1' } }]);
    expect(container(session({ hasEnv: false })).envFrom).toBeUndefined();
  });

  it('keeps the values of the environment out of the pod, and puts them in a Secret', () => {
    const secret = envSecret(settings, 'devailoop-session-1', { ANTHROPIC_API_KEY: 'sk-ant-secret' }, 'inst-1');
    expect(JSON.stringify(pod)).not.toContain('sk-ant-secret');
    expect(secret.stringData).toEqual({ ANTHROPIC_API_KEY: 'sk-ant-secret' });
    expect(secret.metadata?.name).toBe('devailoop-session-1');
    expect(secret.metadata?.labels).toEqual(pod.metadata?.labels);
  });

  it('leaves /tmp writable and its own, as a display needs: the root filesystem is not read-only and nothing is mounted there', () => {
    for (const p of [pod, session({}, { limits: { ...DEFAULT_CONTAINER_SETTINGS, seccomp: 'unconfined' } })]) {
      expect(container(p).securityContext?.readOnlyRootFilesystem).toBeUndefined();
      const paths = (container(p).volumeMounts ?? []).map((mount) => mount.mountPath);
      expect(paths.filter((path) => path === '/tmp' || path.startsWith('/tmp/'))).toEqual([]);
    }
    expect(SANDBOX_TMPDIR.startsWith('/tmp')).toBe(false);
  });

  it('has no ServiceAccount token and no Service variables', () => {
    expect(pod.spec?.automountServiceAccountToken).toBe(false);
    expect(pod.spec?.enableServiceLinks).toBe(false);
    expect(pod.spec?.serviceAccountName).toBeUndefined();
  });

  it('carries the session, owner and instance labels, in the runner’s namespace', () => {
    expect(pod.metadata).toMatchObject({
      namespace: 'devailoop',
      labels: { 'devailoop.session': '1', 'devailoop.owner': 'worker-data', 'devailoop.instance': 'inst-1' },
    });
    expect(session({ instance: undefined }).metadata?.labels).not.toHaveProperty('devailoop.instance');
  });

  it('pulls with the pull Secret, and runs on the worker’s node when told', () => {
    expect(pod.spec?.imagePullSecrets).toBeUndefined();
    expect(pod.spec?.nodeSelector).toBeUndefined();
    const placed = session({}, { pullSecret: 'registry-pull', workerNode: 'node-1' });
    expect(placed.spec?.imagePullSecrets).toEqual([{ name: 'registry-pull' }]);
    expect(placed.spec?.nodeSelector).toEqual({ 'kubernetes.io/hostname': 'node-1' });
  });
});

describe('the pod of a command', () => {
  const pod = commandPod(settings, {
    name: 'devailoop-command-1',
    project: 'SHOP',
    image: 'registry.example.com/devailoop-env-3@sha256:def',
    cwd,
    script: 'pnpm test',
    allowedDomains: ['registry.npmjs.org'],
    denyRead: ['/data/projects/SHOP/secrets'],
  });

  it('runs srt with the script and the sandbox settings, and takes no variable of the worker’s', () => {
    const [init, dashes, shell, flag, wrapper, , sandbox, script] = container(pod).command!;
    expect([init, dashes]).toEqual(['/usr/bin/tini', '--']);
    expect([shell, flag]).toEqual(['sh', '-c']);
    expect(wrapper).toContain('srt --settings');
    expect(JSON.parse(sandbox!).network.allowedDomains).toEqual(['registry.npmjs.org']);
    expect(script).toBe('pnpm test');
    expect(container(pod).envFrom).toBeUndefined();
    expect(container(pod).stdin).toBeUndefined();
  });

  it('has the same guarantees as a session’s', () => {
    expect(container(pod).securityContext).toMatchObject({ procMount: 'Unmasked', allowPrivilegeEscalation: false });
    expect(pod.spec).toMatchObject({ hostUsers: false, automountServiceAccountToken: false });
    expect(container(pod).volumeMounts).toHaveLength(2);
  });
});

describe('the pod of a session of the new engine, and its commands', () => {
  it('keeps the pod alive with the mounts of a command’s', () => {
    const pod = engineContainerPod(settings, {
      name: 'devailoop-engine-1',
      project: 'SHOP',
      image: 'img',
      cwd,
      readOnly: false,
    });
    expect(container(pod).command).toEqual(['/usr/bin/tini', '--', 'sleep', 'infinity']);
    expect(container(pod).volumeMounts).toHaveLength(2);
  });

  it('runs a command in the working directory with settings made for it', () => {
    const command = engineExecCommand({
      project: 'SHOP',
      cwd,
      script: 'ls',
      allowedDomains: [],
      denyRead: [],
      denyWrite: [],
      readOnly: true,
      pidFile: `${SANDBOX_TMPDIR}/exec-1.pid`,
    });
    expect(command.slice(0, 2)).toEqual(['sh', '-c']);
    expect(command[2]).toMatch(/^cd "\$4" && exec setsid/);
    expect(command.slice(-3)).toEqual(['ls', `${SANDBOX_TMPDIR}/exec-1.pid`, cwd]);
  });
});

describe('the pods of the checks', () => {
  it('give the sandbox check no part of the volume', () => {
    const pod = sandboxCheckPod(settings, { name: 'devailoop-check-1', image: 'img' });
    expect(container(pod).volumeMounts).toBeUndefined();
    expect(pod.spec?.volumes).toBeUndefined();
    expect(container(pod).command?.[2]).toContain('bwrap');
    expect(container(pod).securityContext).toMatchObject({ procMount: 'Unmasked' });
  });

  it('pass the Local LLM’s address and body as arguments, not in the script', () => {
    const pod = localLlmCheckPod(settings, {
      name: 'devailoop-llm-check-1',
      image: 'img',
      host: '10.0.0.5',
      port: 11434,
      model: 'qwen',
    });
    const command = container(pod).command!;
    expect(command[4]).toBe('http://10.0.0.5:11434');
    expect(JSON.parse(command[5]!)).toMatchObject({ model: 'qwen', max_tokens: 1 });
    expect(command[2]).not.toContain('qwen');
  });
});

describe('quantities and labels', () => {
  it('turns Docker sizes into Kubernetes quantities', () => {
    expect(quantityOf('8g')).toBe('8Gi');
    expect(quantityOf('512M')).toBe('512Mi');
    expect(quantityOf('64k')).toBe('64Ki');
    expect(quantityOf('1000b')).toBe('1000');
    expect(() => quantityOf('lots')).toThrow();
  });

  it('keeps a label value valid', () => {
    expect(labelValue('worker-data')).toBe('worker-data');
    expect(labelValue('postgres://user@host/db?x=1')).toMatch(/^[0-9a-f]{40}$/);
  });
});

describe('the pod of a screenshot run', () => {
  const pod = screenshotPod(
    { ...settings, pullSecret: 'pull' },
    { name: 'devailoop-screenshot-1', image: 'img@sha256:a' },
  );
  const spec = pod.spec!;
  const main = spec.containers[0]!;

  it('is not a session, and has its own label and the runner as its owner', () => {
    expect(pod.metadata!.labels).toEqual({ 'devailoop.screenshot': '1', 'devailoop.owner': 'worker-data' });
  });

  it('has no privilege, no token, no data volume, no environment and a read-only root', () => {
    expect(main.securityContext).toMatchObject({
      allowPrivilegeEscalation: false,
      readOnlyRootFilesystem: true,
      capabilities: { drop: ['ALL'] },
    });
    expect(spec).toMatchObject({
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      hostUsers: false,
      securityContext: { runAsNonRoot: true, runAsUser: 1001, seccompProfile: { type: 'RuntimeDefault' } },
      imagePullSecrets: [{ name: 'pull' }],
    });
    expect(main.env).toBeUndefined();
    expect(main.command).toBeUndefined();
    expect(spec.volumes!.every((volume) => volume.emptyDir?.medium === 'Memory')).toBe(true);
    expect(JSON.stringify(spec)).not.toContain('persistentVolumeClaim');
  });

  it('takes the HTML on stdin and is limited to 2Gi', () => {
    expect(main).toMatchObject({ stdin: true, stdinOnce: true, resources: { limits: { memory: '2Gi' } } });
  });
});
