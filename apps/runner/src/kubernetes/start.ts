import { createLogger } from '@devailoop/runner-shared';
import type { Server } from 'node:net';
import { fileURLToPath } from 'node:url';
import type { AgentContainerSettings } from '../docker-args';
import { createKubernetesImages } from '../kubernetes-images';
import { createRegistryClient } from '../registry';
import { ownerOfRunnerImage, screenshotImageOf, verifyScreenshotImage } from '../screenshot';
import { createRunnerServer } from '../server';
import { type Cosign, type SelfUpdater, realCosign } from '../self-update';
import { type KubeApi, createKubeApi } from './api';
import { createKubernetesBackend } from './backend';
import { type KubernetesConfig, kubernetesConfig } from './config';

const log = createLogger('runner');

/** A Kubernetes runner is updated with its Helm release, not by itself. */
export const noSelfUpdate = (): SelfUpdater => ({
  updates: () => 'off',
  updating: () => false,
  helperRunning: () => false,
  takeLastUpdate: async () => undefined,
  request: async () => ({
    outcome: 'updates-off',
    detail: 'This runner runs on Kubernetes: upgrade the Helm release to update it.',
  }),
});

/** The runner's server with the Kubernetes backend, and what to say when it listens; or why it cannot start. */
export async function createKubernetesRunner(
  env: Record<string, string | undefined>,
  limits: AgentContainerSettings,
  api: (namespace: string) => KubeApi = createKubeApi,
  signatures: { cosign: Cosign; trustedRoot: string } = {
    cosign: realCosign,
    trustedRoot: fileURLToPath(new URL('../sigstore/trusted_root.json', import.meta.url)),
  },
): Promise<{ server: Server; summary: string; removed: { containers: number; images: number } } | { problem: string }> {
  const found = kubernetesConfig(env, limits);
  if ('problem' in found) return found;
  const config: KubernetesConfig = found.config;
  const kube = api(config.pods.namespace);
  const registry = createRegistryClient(config.registry);
  // The runner's own image says whose screenshot image to use, as the Docker runner reads it from its container.
  const screenshotImage = () => screenshotImageOf(env, ownerOfRunnerImage(env.DEVAILOOP_RUNNER_IMAGE ?? ''));
  const backend = createKubernetesBackend({
    api: kube,
    settings: config.pods,
    screenshotImage,
    images: ({ checkSandbox, imagesInUse, instance }) =>
      createKubernetesImages({
        registry,
        host: config.registry.host,
        path: config.registry.path,
        insecure: config.registry.insecure,
        buildkitAddress: config.buildkitAddress,
        owner: config.pods.owner,
        memoryLimit: limits.memory,
        checkSandbox,
        imagesInUse,
        instance,
        screenshotReference: () => {
          const found = screenshotImage();
          return 'image' in found ? found.image : null;
        },
        verifyScreenshotImage: (image) => verifyScreenshotImage(signatures.cosign, signatures.trustedRoot, image),
        log: (line) => log.info(line),
      }),
  });
  const removed = await backend.removeLeftovers();
  const server = createRunnerServer({ backend, updater: noSelfUpdate });
  const { pods } = config;
  return {
    server,
    removed,
    summary: `sessions run as pods in the namespace ${pods.namespace} (images from ${config.registry.host}${config.registry.path ? `/${config.registry.path}` : ''}, built by BuildKit at ${config.buildkitAddress}) with parts of the claim ${pods.dataClaim} under /data${pods.workerNode ? `, on the node ${pods.workerNode}` : ''}; each pod may take ${limits.memory} of memory${limits.cpus ? ` and ${limits.cpus} CPUs` : ''}, system calls filtered by ${limits.seccomp === 'unconfined' ? 'nothing (DEVAILOOP_AGENT_SECCOMP=unconfined)' : `the profile ${pods.seccompProfile}`}, AppArmor profile ${limits.apparmor}`,
  };
}
