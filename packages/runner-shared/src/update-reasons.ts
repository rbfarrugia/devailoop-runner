// Why the runner's update on a Compose install was refused, as the update helper reports it (apps/runner/src/compose-update.ts)
// and the Workers page explains it. A refusal changes nothing on the PC.

export const RUNNER_UPDATE_REASONS = [
  /** compose.yaml was edited, so it is not replaced. */
  'base-edited',
  /** The new compose.yaml asks for more access than the one it replaces, or would run another runner image. */
  'refused-change',
  /** The project folder is a Windows path, which cannot be mounted at the same path. */
  'windows-host',
  /** compose.yaml already pins a newer runner than the update's. */
  'newer-pin',
  /** The project uses a file, env file or build context outside the folders the helper can mount. */
  'outside-folder',
] as const;
export type RunnerUpdateReason = (typeof RUNNER_UPDATE_REASONS)[number];

export const isRunnerUpdateReason = (value: unknown): value is RunnerUpdateReason =>
  typeof value === 'string' && (RUNNER_UPDATE_REASONS as readonly string[]).includes(value);
