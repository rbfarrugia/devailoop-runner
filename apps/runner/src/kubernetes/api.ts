import { PassThrough, type Readable, type Writable } from 'node:stream';
import {
  Attach,
  CoreV1Api,
  Exec,
  KubeConfig,
  Log,
  type V1ContainerStatus,
  type V1Pod,
  type V1Secret,
  type V1Status,
} from '@kubernetes/client-node';
import { INSTANCE_LABEL } from '../docker-args';
import { CONTAINER_NAME } from './pod-spec';

/** How a pod stands, as far as the backend needs to know. */
export interface PodStatus {
  /** The container is running (it may have ended since). */
  started: boolean;
  /** Why it cannot start (an image that cannot be pulled, a profile the node does not have), when the kubelet says. */
  waiting?: { reason: string; message: string };
  /** How the container ended. `oomKilled` is the kubelet's own word for a kill at the memory limit. */
  terminated?: { exitCode: number; signal: number | null; oomKilled: boolean };
}

/** An open stream to a container, ended with `close`. */
export interface Stream {
  close(): void;
}

/** The part of the Kubernetes API the backend uses, in the runner's namespace. Replaced in tests, which have no cluster. */
export interface KubeApi {
  createSecret(secret: V1Secret): Promise<void>;
  /** Deleting what is not there is not an error. */
  deleteSecret(name: string): Promise<void>;
  createPod(pod: V1Pod): Promise<void>;
  /** Deleting at once (no grace period); what is not there is not an error. */
  deletePod(name: string): Promise<void>;
  /** The pod's status; null when there is no such pod. */
  podStatus(name: string): Promise<PodStatus | null>;
  /** `instance` is the value of the pod's instance label, when it has one. */
  listPods(selector: string): Promise<{ name: string; images: string[]; instance?: string }[]>;
  listSecrets(selector: string): Promise<string[]>;
  /** Attaches to the container's standard streams, once it is running; `onClose` is called when the stream ends. */
  attach(
    pod: string,
    io: { stdin: Readable; stdout: Writable; stderr: Writable },
    onClose: () => void,
  ): Promise<Stream>;
  /** The container's log (stdout and stderr together), from its start; resolves when the container has ended. */
  logs(pod: string, out: Writable): Promise<void>;
  /** Runs a command in the container; `exit` is its exit code, null when the connection broke first. */
  exec(
    pod: string,
    command: string[],
    io: { stdout: Writable; stderr: Writable },
  ): Promise<Stream & { exit: Promise<number | null> }>;
}

const notFound = (error: unknown) => (error as { code?: number }).code === 404;

function statusOf(pod: V1Pod): PodStatus {
  const container: V1ContainerStatus | undefined = pod.status?.containerStatuses?.find(
    (status) => status.name === CONTAINER_NAME,
  );
  const state = container?.state;
  const ended = state?.terminated;
  return {
    started: Boolean(state?.running ?? ended),
    ...(state?.waiting
      ? { waiting: { reason: state.waiting.reason ?? '', message: state.waiting.message ?? '' } }
      : {}),
    ...(ended
      ? {
          terminated: {
            exitCode: ended.exitCode,
            signal: ended.signal ?? null,
            oomKilled: ended.reason === 'OOMKilled',
          },
        }
      : {}),
  };
}

/** The exit code a `V1Status` of an exec tells: 0 on success, the cause `ExitCode` on failure, null when it says neither. */
export function exitCodeOf(status: V1Status): number | null {
  if (status.status === 'Success') return 0;
  const cause = status.details?.causes?.find((c) => c.reason === 'ExitCode');
  const code = Number(cause?.message);
  return Number.isInteger(code) ? code : null;
}

/** The Kubernetes API of the cluster the runner is in (its ServiceAccount) or of `KUBECONFIG`, for one namespace. */
export function createKubeApi(namespace: string): KubeApi {
  const config = new KubeConfig();
  config.loadFromDefault();
  const core = config.makeApiClient(CoreV1Api);
  const attacher = new Attach(config);
  const executor = new Exec(config);
  const logger = new Log(config);

  return {
    async createSecret(body) {
      await core.createNamespacedSecret({ namespace, body });
    },
    async deleteSecret(name) {
      await core.deleteNamespacedSecret({ namespace, name }).catch((error: unknown) => {
        if (!notFound(error)) throw error;
      });
    },
    async createPod(body) {
      await core.createNamespacedPod({ namespace, body });
    },
    async deletePod(name) {
      await core.deleteNamespacedPod({ namespace, name, gracePeriodSeconds: 0 }).catch((error: unknown) => {
        if (!notFound(error)) throw error;
      });
    },
    async podStatus(name) {
      try {
        return statusOf(await core.readNamespacedPod({ namespace, name }));
      } catch (error) {
        if (notFound(error)) return null;
        throw error;
      }
    },
    async listPods(labelSelector) {
      const listed = await core.listNamespacedPod({ namespace, labelSelector });
      return listed.items.map((pod) => ({
        name: pod.metadata?.name ?? '',
        images: (pod.spec?.containers ?? []).map((container) => container.image ?? ''),
        ...(pod.metadata?.labels?.[INSTANCE_LABEL] ? { instance: pod.metadata.labels[INSTANCE_LABEL] } : {}),
      }));
    },
    async listSecrets(labelSelector) {
      const listed = await core.listNamespacedSecret({ namespace, labelSelector });
      return listed.items.map((secret) => secret.metadata?.name ?? '');
    },
    async attach(pod, io, onClose) {
      const socket = await attacher.attach(namespace, pod, CONTAINER_NAME, io.stdout, io.stderr, io.stdin, false);
      socket.on('close', onClose);
      return { close: () => socket.close() };
    },
    async logs(pod, out) {
      await new Promise<void>((resolve, reject) => {
        logger
          .log(namespace, pod, CONTAINER_NAME, out, (error: unknown) => (error ? reject(error) : resolve()), {
            follow: true,
          })
          .catch(reject);
      });
    },
    async exec(pod, command, io) {
      let settle: (code: number | null) => void = () => {};
      const exit = new Promise<number | null>((resolve) => (settle = resolve));
      const socket = await executor.exec(
        namespace,
        pod,
        CONTAINER_NAME,
        command,
        io.stdout,
        io.stderr,
        new PassThrough(),
        false,
        (status) => settle(exitCodeOf(status)),
      );
      socket.on('close', () => settle(null));
      return { exit, close: () => socket.close() };
    },
  };
}
