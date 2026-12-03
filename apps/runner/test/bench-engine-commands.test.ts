import type { AddressInfo, Server } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  bindInstanceInContainer,
  openEngineContainer,
  runEngineCommandInContainer,
  runEngineExecInContainer,
} from '../src/client';
import { createRunner, realDocker } from '../src/docker-backend';

// Opt-in: `DEVAILOOP_BENCH_RUNNER=1`, on a host with Docker, the image and a data volume that holds the working copy.
// DEVAILOOP_BENCH_DATA_VOLUME (the volume), DEVAILOOP_BENCH_CWD (a working copy in it, a git repository, under
// /data/projects/<project>/working-copies/) and DEVAILOOP_BENCH_PROJECT (that Project's key) are required;
// DEVAILOOP_BENCH_IMAGE defaults to devailoop-agent-base and DEVAILOOP_BENCH_RUNS to 30.
const enabled = process.env.DEVAILOOP_BENCH_RUNNER === '1';
const runs = Number(process.env.DEVAILOOP_BENCH_RUNS ?? 30);
const project = process.env.DEVAILOOP_BENCH_PROJECT ?? '';
const cwd = process.env.DEVAILOOP_BENCH_CWD ?? '';

const MIX = ['ls', 'git status --short', 'cat package.json 2>/dev/null || cat README.md'];
const rules = {
  cwd,
  timeoutMs: 60_000,
  project,
  allowedDomains: [] as string[],
  denyRead: [] as string[],
  denyWrite: [] as string[],
  readOnly: false,
};

const percentile = (sorted: number[], p: number) =>
  sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)]!;
const stats = (samples: number[]) => {
  const sorted = [...samples].sort((a, b) => a - b);
  return { p50: percentile(sorted, 0.5), p95: percentile(sorted, 0.95) };
};
const timed = async (run: () => Promise<{ kind: string }>) => {
  const start = performance.now();
  // A refused or failed command returns at once, which would pass for a saving.
  expect(await run()).toEqual({ kind: 'finished', exitCode: 0 });
  return performance.now() - start;
};

describe.skipIf(!enabled)(
  'engine commands: a container per command, or one per session (DEVAILOOP_BENCH_RUNNER=1)',
  () => {
    let server: Server;
    let address = '';
    beforeAll(async () => {
      server = createRunner({
        docker: realDocker,
        image: process.env.DEVAILOOP_BENCH_IMAGE ?? 'devailoop-agent-base',
        dataVolume: process.env.DEVAILOOP_BENCH_DATA_VOLUME ?? '',
        log: () => {},
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      address = `127.0.0.1:${(server.address() as AddressInfo).port}`;
      await bindInstanceInContainer(address, 'bench-instance-0001');
    });
    afterAll(() => server?.close());

    it('prints p50 and p95 for each mode', async () => {
      const sink = () => undefined;
      const perCommand = (script: string) => () => runEngineCommandInContainer(address, { ...rules, script }, sink);
      const container = await openEngineContainer(address, { cwd, project, readOnly: false });
      const inSession = (script: string) => () =>
        runEngineExecInContainer(address, { ...rules, handle: container.handle, script }, sink);

      // The first command of each mode pays for a cold image, so it is not counted (and must succeed).
      for (const warm of [perCommand('true'), inSession('true')])
        expect(await warm()).toEqual({ kind: 'finished', exitCode: 0 });

      const measure = async (make: (script: string) => () => Promise<{ kind: string }>) => {
        const trivial: number[] = [];
        const mix: number[] = [];
        for (let i = 0; i < runs; i++) trivial.push(await timed(make('true')));
        for (let i = 0; i < runs; i++) mix.push(await timed(make(MIX[i % MIX.length]!)));
        // A background job has started once its first output arrives; then it is killed.
        const background: number[] = [];
        for (let i = 0; i < Math.min(runs, 10); i++) {
          const abort = new AbortController();
          const start = performance.now();
          let started = 0;
          const job =
            make === perCommand
              ? runEngineCommandInContainer(
                  address,
                  { ...rules, script: 'echo started; sleep 30', timeoutMs: 40_000 },
                  () => ((started ||= performance.now() - start), abort.abort()),
                  abort.signal,
                )
              : runEngineExecInContainer(
                  address,
                  { ...rules, handle: container.handle, script: 'echo started; sleep 30', timeoutMs: 40_000 },
                  () => ((started ||= performance.now() - start), abort.abort()),
                  abort.signal,
                );
          expect(await job).toMatchObject({ kind: 'failed' });
          expect(started, 'the background job printed nothing').toBeGreaterThan(0);
          background.push(started);
        }
        return { trivial: stats(trivial), mix: stats(mix), background: stats(background) };
      };

      const command = await measure(perCommand);
      const session = await measure(inSession);
      container.close();

      const row = (name: string, a: { p50: number; p95: number }, b: { p50: number; p95: number }) =>
        `${name.padEnd(22)} engine-command p50 ${a.p50.toFixed(0)} ms, p95 ${a.p95.toFixed(0)} ms | ` +
        `session p50 ${b.p50.toFixed(0)} ms, p95 ${b.p95.toFixed(0)} ms | p50 saved ${(a.p50 - b.p50).toFixed(0)} ms`;
      console.log(
        [
          `Engine commands, ${runs} runs each:`,
          row('true', command.trivial, session.trivial),
          row('typical mix', command.mix, session.mix),
          row('background job start', command.background, session.background),
          '',
          'Criteria (DAIL-1249): session containers are worth turning on when BOTH hold:',
          '  1. at least 300 ms saved per command at p50 (the mix row), with a p95 no worse than engine-command;',
          '  2. at least 10% less wall-clock time on one typical Run, timed by hand (docs/agent-containers.md, checklist).',
          'If they do not hold, DAIL-1608 removes the option.',
        ].join('\n'),
      );
    }, 600_000);
  },
);
