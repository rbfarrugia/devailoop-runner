import { readFileSync } from 'node:fs';
import { DEFAULT_SECCOMP_PROFILE, type PodSettings } from './pod-spec';
import type { AgentContainerSettings } from '../docker-args';

/** What the runner's Kubernetes backend is set up with, from its environment. */
export interface KubernetesConfig {
  pods: PodSettings;
  registry: {
    host: string;
    path: string;
    insecure: boolean;
    auth?: { username: string; password: string };
  };
  buildkitAddress: string;
}

const NAMESPACE_FILE = '/var/run/secrets/kubernetes.io/serviceaccount/namespace';

/** The name of a Kubernetes object: lowercase letters, digits, `-` and `.`. */
const OBJECT_NAME = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/;

/** Reads the Kubernetes settings from the runner's environment, or says which variable is wrong or missing. */
export function kubernetesConfig(
  env: Record<string, string | undefined>,
  limits: AgentContainerSettings,
  readNamespace: () => string | undefined = () => {
    try {
      return readFileSync(NAMESPACE_FILE, 'utf8').trim();
    } catch {
      return undefined;
    }
  },
): { config: KubernetesConfig } | { problem: string } {
  const value = (name: string) => env[name]?.trim() || undefined;
  const named = (name: string, found: string | undefined): { problem: string } | { value: string } => {
    if (!found) return { problem: `${name} is not set.` };
    if (!OBJECT_NAME.test(found))
      return { problem: `${name} is "${found}". It must be the name of a Kubernetes object.` };
    return { value: found };
  };
  const namespace = named('DEVAILOOP_NAMESPACE', value('DEVAILOOP_NAMESPACE') ?? readNamespace());
  if ('problem' in namespace) return namespace;
  const claim = named('DEVAILOOP_DATA_CLAIM', value('DEVAILOOP_DATA_CLAIM'));
  if ('problem' in claim)
    return {
      problem: `${claim.problem} It names the worker's PersistentVolumeClaim, of which each session's pod mounts its own parts.`,
    };
  const pullSecret = value('DEVAILOOP_PULL_SECRET');
  if (pullSecret !== undefined && !OBJECT_NAME.test(pullSecret))
    return { problem: `DEVAILOOP_PULL_SECRET is "${pullSecret}". It must be the name of a Secret.` };
  const registryHost = value('DEVAILOOP_REGISTRY');
  if (!registryHost || !/^[A-Za-z0-9][A-Za-z0-9.-]*(:[0-9]+)?$/.test(registryHost))
    return {
      problem: `DEVAILOOP_REGISTRY is ${registryHost ? `"${registryHost}"` : 'not set'}. It must be the host (and port) of the registry that holds the images, such as registry.example.com.`,
    };
  const path = (value('DEVAILOOP_REGISTRY_PATH') ?? '').replace(/^\/+|\/+$/g, '');
  if (path && !/^[a-z0-9]+([._/-][a-z0-9]+)*$/.test(path))
    return { problem: `DEVAILOOP_REGISTRY_PATH is "${path}". It must be a repository path such as devailoop/acme.` };
  const username = value('DEVAILOOP_REGISTRY_USERNAME');
  const password = value('DEVAILOOP_REGISTRY_PASSWORD');
  if ((username === undefined) !== (password === undefined))
    return { problem: 'DEVAILOOP_REGISTRY_USERNAME and DEVAILOOP_REGISTRY_PASSWORD are set together or not at all.' };
  const buildkitAddress = value('DEVAILOOP_BUILDKIT_ADDRESS');
  if (!buildkitAddress || !/^tcp:\/\/[^\s/]+$/.test(buildkitAddress))
    return {
      problem: `DEVAILOOP_BUILDKIT_ADDRESS is ${buildkitAddress ? `"${buildkitAddress}"` : 'not set'}. It must be where BuildKit listens, such as tcp://devailoop-buildkitd:1234.`,
    };
  const workerNode = value('DEVAILOOP_WORKER_NODE');
  return {
    config: {
      pods: {
        namespace: namespace.value,
        dataClaim: claim.value,
        owner: claim.value,
        ...(pullSecret ? { pullSecret } : {}),
        ...(workerNode ? { workerNode } : {}),
        seccompProfile: value('DEVAILOOP_AGENT_SECCOMP_PROFILE') ?? DEFAULT_SECCOMP_PROFILE,
        limits,
      },
      registry: {
        host: registryHost,
        path,
        insecure: value('DEVAILOOP_REGISTRY_INSECURE')?.toLowerCase() === 'true',
        ...(username !== undefined && password !== undefined ? { auth: { username, password } } : {}),
      },
      buildkitAddress,
    },
  };
}
