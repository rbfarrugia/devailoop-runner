import { describe, expect, it } from 'vitest';
import { allowedEnv, sessionRunArgs } from '../src/docker-args';
import { DEFAULT_ENGINE, UnknownEngine, profileOf } from '../src/engines';

const input = {
  name: 'devailoop-session-1',
  project: 'SHOP',
  image: 'devailoop-agent-base',
  dataVolume: 'devailoop_worker-data',
  cwd: '/data/projects/SHOP/working-copies/SHOP-1',
  env: { LANG: 'C.UTF-8' },
  args: ['-p'],
};

describe('the runner engine profiles', () => {
  it('means claude-code when no engine is named', () => {
    expect(profileOf()).toBe(profileOf(DEFAULT_ENGINE));
    expect(profileOf().program).toBe('claude');
    expect(profileOf().configDir).toBe('claude-configs');
    expect(profileOf().configEnvVar).toBe('CLAUDE_CONFIG_DIR');
  });

  it.each(['opencode', '', 'CLAUDE-CODE', null, 7])('refuses the unknown engine %j', (name) => {
    expect(() => profileOf(name)).toThrow(UnknownEngine);
  });

  it('gives the same Docker arguments for Claude whether the profile is named or not', () => {
    const args = sessionRunArgs(input);
    expect(sessionRunArgs({ ...input, profile: profileOf('claude-code') })).toEqual(args);
    expect(args.slice(-2)).toEqual(['claude', '-p']);
    expect(args).toContain('CLAUDE_CONFIG_DIR=/data/claude-configs/SHOP');
  });

  it("filters the environment by the profile's names and prefixes", () => {
    const env = { LANG: 'C', ANTHROPIC_API_KEY: 'k', CLAUDE_CODE_X: '1', DATABASE_URL: 'secret' };
    expect(allowedEnv(env, profileOf('claude-code'))).toEqual({
      LANG: 'C',
      ANTHROPIC_API_KEY: 'k',
      CLAUDE_CODE_X: '1',
    });
  });
});
