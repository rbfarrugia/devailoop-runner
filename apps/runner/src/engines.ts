import { CLAUDE_CONFIGS_DIR } from '@devailoop/runner-shared';

/**
 * What the runner needs to know to run one agent harness in a container. The runner owns this
 * table: the worker only names a profile, so what a container may be given is decided on the
 * sandbox's side of the boundary.
 */
export interface EngineProfile {
  name: string;
  /** The program run in the container; the request's arguments follow it. */
  program: string;
  /** Environment variables a session may be given, by name, and by prefix. Anything else is dropped. */
  envNames: ReadonlySet<string>;
  envPrefixes: readonly string[];
  /** The directory of the data volume holding each Project's own configuration, and the variable that points the program at it. */
  configDir: string;
  configEnvVar: string;
}

/** The profile a request without an `engine` means: the only one older workers know. */
export const DEFAULT_ENGINE = 'claude-code';

const CLAUDE_CODE: EngineProfile = {
  name: 'claude-code',
  program: 'claude',
  // HOME and CLAUDE_CONFIG_DIR are not among them: the runner sets them to the Project's own.
  envNames: new Set([
    'LANG',
    'ANTHROPIC_API_KEY',
    'CLAUDE_CODE_OAUTH_TOKEN',
    // Where a session on a Local LLM sends its requests, and the model it asks for.
    'ANTHROPIC_BASE_URL',
    'ANTHROPIC_AUTH_TOKEN',
    'ANTHROPIC_DEFAULT_OPUS_MODEL',
    'ANTHROPIC_DEFAULT_SONNET_MODEL',
    'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  ]),
  // Claude Code's and the SDK's own switches, which they set for themselves.
  envPrefixes: ['CLAUDE_CODE_', 'CLAUDE_AGENT_SDK_'],
  configDir: CLAUDE_CONFIGS_DIR,
  configEnvVar: 'CLAUDE_CONFIG_DIR',
};

const PROFILES: ReadonlyMap<string, EngineProfile> = new Map([[CLAUDE_CODE.name, CLAUDE_CODE]]);

export class UnknownEngine extends Error {
  constructor(name: unknown) {
    super(`the runner has no engine profile named ${JSON.stringify(name)}`);
  }
}

/** The profile named by a session request; absent means `claude-code`. Throws `UnknownEngine` for any other name. */
export function profileOf(name?: unknown): EngineProfile {
  const profile = typeof name === 'string' || name === undefined ? PROFILES.get(name ?? DEFAULT_ENGINE) : undefined;
  if (!profile) throw new UnknownEngine(name);
  return profile;
}
