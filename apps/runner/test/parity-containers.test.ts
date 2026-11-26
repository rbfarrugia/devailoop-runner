import { describe, expect, it } from 'vitest';
import { allowedEnv, sessionRunArgs } from '../src/docker-args';

// Checklist item 1, 2, 3 and 5 with the runner on (docs/agent-security.md): what a session's container is given,
// whatever engine runs in it. The opt-in end-to-end run is DEVAILOOP_PARITY_RUNNER=1 (apps/worker/test/parity).
describe('what a session container holds, for the checklist', () => {
  const args = sessionRunArgs({
    name: 'devailoop-session-1',
    project: 'SHOP',
    image: 'devailoop-agent-base',
    dataVolume: 'devailoop_worker-data',
    cwd: '/data/projects/SHOP/working-copies/SHOP-1',
    env: { LANG: 'C.UTF-8' },
    args: [],
  });
  const text = args.join(' ');
  const mounts = args.filter((arg, i) => args[i - 1] === '--mount');

  it("mounts only the Project's own directories of the data volume", () => {
    const parts = mounts.filter((m) => m.startsWith('type=volume')).map((m) => /volume-subpath=([^,]+)/.exec(m)![1]);
    expect(parts.sort()).toEqual(['claude-configs/SHOP', 'projects/SHOP']);
  });

  it('holds no other mount of the data volume or the host: no bundle, SDK, credentials, App key, Docker socket', () => {
    for (const closed of [
      'bundle',
      'sdk',
      'worker-credential',
      'github-app',
      'docker.sock',
      'mirrors',
      'relevance-checks',
    ])
      expect(text).not.toContain(closed);
    expect(args).not.toContain('--volume');
    expect(args).not.toContain('-v');
    expect(args).not.toContain('--privileged');
    expect(text).not.toContain('--network host');
    expect(text).not.toContain('seccomp=unconfined');
    expect(text).not.toContain('--pid host');
  });

  it("gives the container the Project's own home and Claude directory only", () => {
    expect(text).toContain('HOME=/data/projects/SHOP/home');
    expect(text).toContain('CLAUDE_CONFIG_DIR=/data/claude-configs/SHOP');
  });

  it('drops every worker secret from the environment, whatever the worker sends', () => {
    const kept = allowedEnv({
      DATABASE_URL: 'postgres://secret',
      DEVAILOOP_WORKER_TOKEN: 'secret',
      GITHUB_APP_PRIVATE_KEY: 'secret',
      GITHUB_APP_PRIVATE_KEY_FILE: '/secret.pem',
      AWS_SECRET_ACCESS_KEY: 'secret',
      LANG: 'C.UTF-8',
    });
    expect(Object.keys(kept)).toEqual(['LANG']);
  });
});
