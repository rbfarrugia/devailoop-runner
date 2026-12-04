import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import type { V1Pod, V1Secret } from '@kubernetes/client-node';
import { PROJECTS_DIR, agentHomeOf, projectDirOf } from '@devailoop/runner-shared';
import {
  COMMAND_WRAPPER,
  EXEC_WRAPPER,
  INSTANCE_LABEL,
  LOCAL_LLM_CHECK_SCRIPT,
  OWNER_LABEL,
  SANDBOX_CHECK_SCRIPT,
  SANDBOX_TMPDIR,
  SESSION_LABEL,
  type AgentContainerSettings,
  commandSandboxSettings,
  sandboxCheckSettings,
} from '../docker-args';
import { type EngineProfile, profileOf } from '../engines';
import { DATA_DIR } from '../request-checks';

/** The one container of every pod the runner makes. */
export const CONTAINER_NAME = 'agent';

/** The init of the Agent's image (the counterpart of Docker's `--init`): it forwards signals to the program and reaps what it leaves behind. Kubernetes has none, so the program would be PID 1, which the kernel gives no default signal action. */
export const INIT = ['/usr/bin/tini', '--'];

/** The user of the Agent's image (`useradd --uid 1001 agent`); Kubernetes needs the number, not the name. */
export const AGENT_UID = 1001;

/** What the Kubernetes backend is set up with by the runner's own environment, never by a request. */
export interface PodSettings {
  /** The namespace of the runner; every pod is made in it. */
  namespace: string;
  /** The worker's PersistentVolumeClaim, of which each pod mounts only its own parts (subPath). */
  dataClaim: string;
  /** Names the runner on its pods, so that runners sharing a namespace each clean up only their own. */
  owner: string;
  /** The Secret (of type dockerconfigjson) the pods pull their image with; none for a public registry. */
  pullSecret?: string;
  /** The node the worker's pod runs on, for a ReadWriteOnce volume that only one node can mount. */
  workerNode?: string;
  /** The seccomp profile's path under the kubelet's seccomp folder, used when the limits say `devailoop`. */
  seccompProfile: string;
  limits: AgentContainerSettings;
}

export const DEFAULT_SECCOMP_PROFILE = 'devailoop/agent.json';

/** Docker's size (`8g`, `512m`) as a Kubernetes quantity (`8Gi`, `512Mi`). */
export function quantityOf(size: string): string {
  const [, amount, unit] = /^(\d+)([bkmg])$/i.exec(size) ?? [];
  if (!amount || !unit) throw new Error(`"${size}" is not a size`);
  return amount + { b: '', k: 'Ki', m: 'Mi', g: 'Gi' }[unit.toLowerCase() as 'b' | 'k' | 'm' | 'g'];
}

/** A label value is at most 63 characters of letters, digits, `-`, `_` and `.`; anything else is replaced by a digest. */
export const labelValue = (value: string) =>
  /^[A-Za-z0-9]([A-Za-z0-9_.-]{0,61}[A-Za-z0-9])?$/.test(value)
    ? value
    : createHash('sha256').update(value).digest('hex').slice(0, 40);

export const labelsOf = (settings: Pick<PodSettings, 'owner'>, instance?: string): Record<string, string> => ({
  [SESSION_LABEL]: '1',
  [OWNER_LABEL]: labelValue(settings.owner),
  ...(instance ? { [INSTANCE_LABEL]: labelValue(instance) } : {}),
});

/** The label selector for the pods and Secrets of this runner. */
export const ownSelector = (settings: Pick<PodSettings, 'owner'>) =>
  `${SESSION_LABEL}=1,${OWNER_LABEL}=${labelValue(settings.owner)}`;

/**
 * What every Agent pod is started with, whatever the image says: the counterpart of `fixedOptions` in docker-args.ts.
 * The user is the Agent's, with no capability and no privilege escalation; the seccomp profile and the AppArmor profile
 * are the runner's; /proc is not masked (`procMount: Unmasked`, which needs `hostUsers: false`) so the sandbox can mount
 * its own; and the pod has no ServiceAccount token and no Service variables.
 */
function podOf(
  settings: PodSettings,
  input: {
    name: string;
    instance?: string;
    image: string;
    command: string[];
    workingDir?: string;
    env?: { name: string; value: string }[];
    secretName?: string;
    mounts?: { path: string; subPath: string; readOnly?: boolean }[];
    stdin?: boolean;
  },
): V1Pod {
  const { limits } = settings;
  return {
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: { name: input.name, namespace: settings.namespace, labels: labelsOf(settings, input.instance) },
    spec: {
      restartPolicy: 'Never',
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      hostUsers: false,
      terminationGracePeriodSeconds: 5,
      ...(settings.workerNode ? { nodeSelector: { 'kubernetes.io/hostname': settings.workerNode } } : {}),
      ...(settings.pullSecret ? { imagePullSecrets: [{ name: settings.pullSecret }] } : {}),
      securityContext: {
        runAsNonRoot: true,
        runAsUser: AGENT_UID,
        runAsGroup: AGENT_UID,
        seccompProfile:
          limits.seccomp === 'unconfined'
            ? { type: 'Unconfined' }
            : { type: 'Localhost', localhostProfile: settings.seccompProfile },
      },
      containers: [
        {
          name: CONTAINER_NAME,
          image: input.image,
          imagePullPolicy: 'IfNotPresent',
          command: input.command,
          ...(input.workingDir ? { workingDir: input.workingDir } : {}),
          ...(input.stdin ? { stdin: true, stdinOnce: true } : {}),
          env: [{ name: 'TMPDIR', value: SANDBOX_TMPDIR }, ...(input.env ?? [])],
          ...(input.secretName ? { envFrom: [{ secretRef: { name: input.secretName } }] } : {}),
          securityContext: {
            allowPrivilegeEscalation: false,
            capabilities: { drop: ['ALL'] },
            procMount: 'Unmasked',
            appArmorProfile:
              limits.apparmor === 'unconfined'
                ? { type: 'Unconfined' }
                : { type: 'Localhost', localhostProfile: limits.apparmor },
          },
          resources: {
            // The memory limit is the whole of what the pod may take, swap included (a node without swap gives none).
            limits: { memory: quantityOf(limits.memory), ...(limits.cpus ? { cpu: limits.cpus } : {}) },
            // The weight against other pods when CPUs are contended: Docker's shares, 1024 being one CPU.
            // Never above the limit, which the API server refuses.
            requests: {
              cpu: `${Math.max(1, Math.min(Math.round((limits.cpuShares * 1000) / 1024), limits.cpus ? Math.floor(Number(limits.cpus) * 1000) : Infinity))}m`,
            },
          },
          ...(input.mounts?.length
            ? {
                volumeMounts: input.mounts.map((mount) => ({
                  name: 'data',
                  mountPath: mount.path,
                  subPath: mount.subPath,
                  ...(mount.readOnly ? { readOnly: true } : {}),
                })),
              }
            : {}),
        },
      ],
      ...(input.mounts?.length
        ? { volumes: [{ name: 'data', persistentVolumeClaim: { claimName: settings.dataClaim } }] }
        : {}),
    },
  };
}

/**
 * What a session sees of the data volume: only the Project's own Claude Code directory and the Project's own directory
 * (and the working directory of a chat that has none in it), each a subPath of the worker's volume at the same path as
 * in the worker. Never the bundle, the SDK cache, the worker's credential or the GitHub App's key. HOME and the config
 * variable are the Project's own and are set here, so the worker cannot choose others. Read-only (a code review), the
 * working directory is a mount of its own over the Project's, read-only.
 */
function sessionData(project: string, cwd: string, profile: EngineProfile, readOnly: boolean) {
  const part = (path: string, ro = false) => ({
    path: `${DATA_DIR}/${path}`,
    subPath: path,
    ...(ro ? { readOnly: true } : {}),
  });
  const inProjectDir = cwd.startsWith(`${projectDirOf(DATA_DIR, project)}/`);
  return {
    mounts: [
      part(`${profile.configDir}/${project}`),
      part(`${PROJECTS_DIR}/${project}`),
      ...(inProjectDir && !readOnly ? [] : [part(cwd.slice(DATA_DIR.length + 1), readOnly)]),
    ],
    env: [
      { name: 'HOME', value: agentHomeOf(DATA_DIR, project) },
      { name: profile.configEnvVar, value: posix.join(DATA_DIR, profile.configDir, project) },
    ],
  };
}

/** The Secret holding a session's environment, so that its values are never in the pod's spec. Owned by the runner like the pod, and deleted with it. */
export function envSecret(
  settings: PodSettings,
  name: string,
  env: Record<string, string>,
  instance?: string,
): V1Secret {
  return {
    apiVersion: 'v1',
    kind: 'Secret',
    metadata: { name, namespace: settings.namespace, labels: labelsOf(settings, instance) },
    type: 'Opaque',
    stringData: env,
  };
}

/** The pod of one session: the engine's program in the Agent's image, talking over stdio (attach). The environment comes from `envSecret`. */
export function sessionPod(
  settings: PodSettings,
  input: {
    name: string;
    project: string;
    image: string;
    instance?: string;
    cwd: string;
    args: string[];
    profile?: EngineProfile;
    readOnly?: boolean;
    /** Whether there is a Secret of the same name with the session's environment. */
    hasEnv: boolean;
  },
): V1Pod {
  const profile = input.profile ?? profileOf();
  const data = sessionData(input.project, input.cwd, profile, input.readOnly ?? false);
  return podOf(settings, {
    name: input.name,
    instance: input.instance,
    image: input.image,
    command: [...INIT, profile.program, ...input.args],
    workingDir: input.cwd,
    env: data.env,
    mounts: data.mounts,
    secretName: input.hasEnv ? input.name : undefined,
    stdin: true,
  });
}

/** The pod of a Project's command: `srt` runs the script with a session's mounts and sandbox settings, and no variable of the worker's. */
export function commandPod(
  settings: PodSettings,
  input: {
    name: string;
    project: string;
    image: string;
    instance?: string;
    cwd: string;
    script: string;
    allowedDomains: string[];
    denyRead: string[];
    denyWrite?: string[];
    readOnly?: boolean;
  },
): V1Pod {
  const data = sessionData(input.project, input.cwd, profileOf(), input.readOnly ?? false);
  return podOf(settings, {
    name: input.name,
    instance: input.instance,
    image: input.image,
    command: [...INIT, 'sh', '-c', COMMAND_WRAPPER, 'sh', commandSandboxSettings(input), input.script],
    workingDir: input.cwd,
    env: data.env,
    mounts: data.mounts,
  });
}

/** The pod of a session of the new engine: the mounts of a command's pod, kept alive for the commands run in it. */
export function engineContainerPod(
  settings: PodSettings,
  input: { name: string; project: string; image: string; instance?: string; cwd: string; readOnly: boolean },
): V1Pod {
  const data = sessionData(input.project, input.cwd, profileOf(), input.readOnly);
  return podOf(settings, {
    name: input.name,
    instance: input.instance,
    image: input.image,
    command: [...INIT, 'sleep', 'infinity'],
    workingDir: input.cwd,
    env: data.env,
    mounts: data.mounts,
  });
}

/** What an `exec` in an engine pod runs for one command (the counterpart of `engineExecArgs`): the wrapper in the working directory. */
export function engineExecCommand(input: {
  project: string;
  cwd: string;
  script: string;
  allowedDomains: string[];
  denyRead: string[];
  denyWrite: string[];
  readOnly: boolean;
  pidFile: string;
}): string[] {
  return [
    'sh',
    '-c',
    `cd "$4" && ${EXEC_WRAPPER}`,
    'sh',
    commandSandboxSettings(input),
    input.script,
    input.pidFile,
    input.cwd,
  ];
}

/** The pod of the sandbox check: nothing of the data volume, and the check's script. */
export function sandboxCheckPod(
  settings: PodSettings,
  input: { name: string; image: string; instance?: string },
): V1Pod {
  return podOf(settings, {
    name: input.name,
    instance: input.instance,
    image: input.image,
    command: ['sh', '-c', SANDBOX_CHECK_SCRIPT, 'sh', sandboxCheckSettings()],
  });
}

/** The pod that asks a Local LLM for one token, set up as a session's is. */
export function localLlmCheckPod(
  settings: PodSettings,
  input: { name: string; image: string; instance?: string; host: string; port: number; model: string },
): V1Pod {
  const bare = input.host.replace(/^\[|\]$/g, '');
  const url = `http://${bare.includes(':') ? `[${bare}]` : bare}:${input.port}`;
  const body = JSON.stringify({ model: input.model, max_tokens: 1, messages: [{ role: 'user', content: 'Hi' }] });
  return podOf(settings, {
    name: input.name,
    instance: input.instance,
    image: input.image,
    command: ['sh', '-c', LOCAL_LLM_CHECK_SCRIPT, 'sh', url, body],
  });
}

/** The label of a screenshot pod. It has no session label: it is not a session, so no policy or selector of sessions reaches it. */
export const SCREENSHOT_LABEL = 'devailoop.screenshot';

/** The label selector for the screenshot pods of this runner. */
export const screenshotSelector = (settings: Pick<PodSettings, 'owner'>) =>
  `${SCREENSHOT_LABEL}=1,${OWNER_LABEL}=${labelValue(settings.owner)}`;

/**
 * The pod of one screenshot run (the counterpart of `screenshotRunArgs`): the screenshot image with its own entrypoint, the
 * pages on stdin, nothing of the data volume, no service account, no variable and no init. A read-only root with the two
 * places the browser writes to, in memory; the memory limit holds those too. Chromium runs without its own sandbox, so
 * the pod's seccomp and AppArmor profiles are the runtime's, not the Agent's. Its network is shut by a NetworkPolicy
 * that selects the screenshot label (docs/kubernetes-worker.md).
 */
export function screenshotPod(
  settings: Pick<PodSettings, 'namespace' | 'owner' | 'pullSecret' | 'workerNode'>,
  input: { name: string; image: string; instance?: string },
): V1Pod {
  return {
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: {
      name: input.name,
      namespace: settings.namespace,
      labels: {
        [SCREENSHOT_LABEL]: '1',
        [OWNER_LABEL]: labelValue(settings.owner),
        ...(input.instance ? { [INSTANCE_LABEL]: labelValue(input.instance) } : {}),
      },
    },
    spec: {
      restartPolicy: 'Never',
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      hostUsers: false,
      terminationGracePeriodSeconds: 5,
      ...(settings.pullSecret ? { imagePullSecrets: [{ name: settings.pullSecret }] } : {}),
      securityContext: {
        runAsNonRoot: true,
        runAsUser: AGENT_UID,
        runAsGroup: AGENT_UID,
        seccompProfile: { type: 'RuntimeDefault' },
      },
      containers: [
        {
          name: CONTAINER_NAME,
          image: input.image,
          imagePullPolicy: 'IfNotPresent',
          stdin: true,
          stdinOnce: true,
          securityContext: {
            allowPrivilegeEscalation: false,
            readOnlyRootFilesystem: true,
            capabilities: { drop: ['ALL'] },
            appArmorProfile: { type: 'RuntimeDefault' },
          },
          resources: { limits: { memory: '2Gi' }, requests: { cpu: '500m', memory: '1Gi' } },
          volumeMounts: [
            { name: 'tmp', mountPath: '/tmp' },
            { name: 'shm', mountPath: '/dev/shm' },
          ],
        },
      ],
      volumes: [
        { name: 'tmp', emptyDir: { medium: 'Memory', sizeLimit: '256Mi' } },
        { name: 'shm', emptyDir: { medium: 'Memory', sizeLimit: '256Mi' } },
      ],
    },
  };
}
