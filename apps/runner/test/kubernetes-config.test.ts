import { describe, expect, it } from 'vitest';
import { DEFAULT_CONTAINER_SETTINGS } from '../src/docker-args';
import { kubernetesConfig } from '../src/kubernetes/config';

const env = {
  DEVAILOOP_NAMESPACE: 'devailoop',
  DEVAILOOP_DATA_CLAIM: 'worker-data',
  DEVAILOOP_REGISTRY: 'registry.example.com',
  DEVAILOOP_BUILDKIT_ADDRESS: 'tcp://devailoop-buildkitd:1234',
};

describe('the Kubernetes backend’s settings', () => {
  it('are read from the environment, with the defaults', () => {
    expect(kubernetesConfig(env, DEFAULT_CONTAINER_SETTINGS)).toMatchObject({
      config: {
        pods: { namespace: 'devailoop', dataClaim: 'worker-data', seccompProfile: 'devailoop/agent.json' },
        registry: { host: 'registry.example.com', path: '', insecure: false },
        buildkitAddress: 'tcp://devailoop-buildkitd:1234',
      },
    });
  });

  it('take the namespace from the pod’s own when not given', () => {
    const { DEVAILOOP_NAMESPACE: _unused, ...rest } = env;
    expect(kubernetesConfig(rest, DEFAULT_CONTAINER_SETTINGS, () => 'in-pod')).toMatchObject({
      config: { pods: { namespace: 'in-pod' } },
    });
  });

  it('say which variable is missing or wrong', () => {
    const problem = (change: Record<string, string | undefined>) => {
      const found = kubernetesConfig({ ...env, ...change }, DEFAULT_CONTAINER_SETTINGS, () => undefined);
      return 'problem' in found ? found.problem : null;
    };
    expect(problem({ DEVAILOOP_NAMESPACE: undefined })).toMatch(/DEVAILOOP_NAMESPACE is not set/);
    expect(problem({ DEVAILOOP_DATA_CLAIM: undefined })).toMatch(/DEVAILOOP_DATA_CLAIM is not set/);
    expect(problem({ DEVAILOOP_DATA_CLAIM: 'Bad Name' })).toMatch(/name of a Kubernetes object/);
    expect(problem({ DEVAILOOP_REGISTRY: 'https://x' })).toMatch(/DEVAILOOP_REGISTRY is "https:\/\/x"/);
    expect(problem({ DEVAILOOP_BUILDKIT_ADDRESS: undefined })).toMatch(/DEVAILOOP_BUILDKIT_ADDRESS is not set/);
    expect(problem({ DEVAILOOP_REGISTRY_USERNAME: 'u' })).toMatch(/together/);
    expect(problem({ DEVAILOOP_PULL_SECRET: 'Bad' })).toMatch(/DEVAILOOP_PULL_SECRET/);
  });
});
