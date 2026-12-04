import type { AgentContainerSettings } from './docker-args';
import { type LocalLlmCheckReply, OLLAMA_PS_MARKER, type SandboxCheckReply, contextLengthFromPs } from './protocol';

const firstLine = (text: string) => text.trim().split('\n')[0] ?? '';

/** Why `srt` could not run a command in the Agent's image, from what it wrote: its `apply-seccomp` line if it wrote one. */
function srtFailureReason(stderr: string, limits: AgentContainerSettings): string {
  const lines = stderr.trim().split('\n');
  const said = (lines.find((line) => line.startsWith('apply-seccomp:')) ?? lines[0] ?? '') || 'it wrote nothing';
  const advice = /nested userns|setgroups/i.test(stderr)
    ? 'The host refuses the nested user namespace that the sandbox makes inside the container. See docs/install.md, "Ubuntu 26.04 hosts".'
    : (limits.apparmor === 'unconfined'
        ? ''
        : `The Agent's containers run under the AppArmor profile ${limits.apparmor} (DEVAILOOP_AGENT_APPARMOR), which must allow the sandbox's mounts. `) +
      (limits.seccomp === 'unconfined'
        ? ''
        : "If the host cannot use the runner's system-call profile, set DEVAILOOP_AGENT_SECCOMP=unconfined for the runner. ");
  return `srt, which runs every command of the Agent's sessions in the sandbox, cannot run a command in the Agent's image: ${said}. ${advice}The worker checks again each time it starts, so the runner need not be restarted.`.replace(
    /\. {2}/g,
    '. ',
  );
}

/** Where a failed sandbox check says to look: the Docker host's settings or the runner's and the node's on a cluster. */
export type CheckPlatform = 'docker' | 'kubernetes';

/**
 * What to change on a cluster when the sandbox check fails in a pod. The runner's pods are not the worker pod: they always
 * run with `hostUsers: false` and `procMount: Unmasked`, and take their seccomp and AppArmor profiles from the runner's
 * `DEVAILOOP_AGENT_SECCOMP`, `DEVAILOOP_AGENT_SECCOMP_PROFILE` and `DEVAILOOP_AGENT_APPARMOR`, so the worker's own chart values do not reach them.
 */
function kubernetesAdvice(stderr: string, limits: AgentContainerSettings): string {
  if (/nested userns|setgroups/i.test(stderr))
    return 'The node refuses the nested user namespace that the sandbox makes inside the pod. Ubuntu 26.04 nodes are unsupported for now: use nodes on Ubuntu 24.04. See docs/install.md, "Ubuntu 26.04 hosts".';
  if (/can'?t mount proc/i.test(stderr))
    return 'The pod runs in a user namespace with /proc unmasked already, so there is nothing to switch on: the node or its runtime does not support that. It needs Kubernetes 1.33+, containerd 2.0+ or CRI-O 1.25+, and Linux 6.3+ on the node.';
  if (
    /no permissions to create new namespace|creating new namespace failed|uid map|unshare|apply-seccomp/i.test(stderr)
  )
    return (
      (limits.seccomp === 'unconfined'
        ? ''
        : "The runner's system-call profile (DEVAILOOP_AGENT_SECCOMP_PROFILE) must be on the node (seccompInstaller.enabled=true in the chart puts it there); DEVAILOOP_AGENT_SECCOMP=unconfined for the runner turns the filter off. ") +
      'The node must also allow unprivileged user namespaces: raise user.max_user_namespaces, and on Ubuntu 23.10+ set kernel.apparmor_restrict_unprivileged_userns=0.'
    );
  if (/failed to make .* slave|mount|permission denied/i.test(stderr))
    return (
      (limits.apparmor === 'unconfined'
        ? "The pod's AppArmor profile is unconfined already, so look at SELinux or another security module on the node."
        : `The pod runs under the AppArmor profile ${limits.apparmor} (DEVAILOOP_AGENT_APPARMOR), which must allow the sandbox's mounts.`) +
      ' Its mounts are refused.'
    );
  return "Check the runner's DEVAILOOP_AGENT_SECCOMP, DEVAILOOP_AGENT_SECCOMP_PROFILE and DEVAILOOP_AGENT_APPARMOR, and the node's support for user namespaces.";
}

/** What the sandbox check's script ended with (its exit code and stderr) as the reply to `check-sandbox`; the same for every backend. */
export function sandboxCheckReply(
  code: number | null,
  stderr: string,
  limits: AgentContainerSettings,
  log: (line: string) => void,
  platform: CheckPlatform = 'docker',
): SandboxCheckReply {
  if (code === 0) return { available: true };
  if (platform === 'kubernetes' && code !== 3 && code !== 5) {
    if (code === 6) log(`the sandbox check failed in srt: ${stderr.trim().slice(0, 4000)}`);
    const said =
      (code === 6
        ? stderr
            .trim()
            .split('\n')
            .find((line) => line.startsWith('apply-seccomp:'))
        : undefined) ??
      (firstLine(stderr) || `exit code ${code}`);
    return {
      available: false,
      reason: `${code === 6 ? "srt, which runs every command of the Agent's sessions in the sandbox," : 'bubblewrap, which the sandbox is built on,'} cannot run in a pod of the Agent's image: ${said}. ${kubernetesAdvice(stderr, limits)} The worker checks again each time it starts; the runner need not be restarted unless its settings changed.`,
    };
  }
  if (code === 6) {
    log(`the sandbox check failed in srt: ${stderr.trim().slice(0, 4000)}`);
    return { available: false, reason: srtFailureReason(stderr, limits) };
  }
  const said = firstLine(stderr) || `exit code ${code}`;
  return code === 3 || code === 5
    ? { available: false, reason: `In the Agent's image: ${said}` }
    : {
        available: false,
        reason:
          `bubblewrap, which the sandbox is built on, cannot run in the Agent's image: ${said}.` +
          (limits.apparmor === 'unconfined'
            ? ''
            : ` The Agent's containers run under the AppArmor profile ${limits.apparmor} (DEVAILOOP_AGENT_APPARMOR), which must allow the sandbox's mounts.`) +
          (limits.seccomp === 'unconfined'
            ? ''
            : " If the host cannot use the runner's system-call profile, set DEVAILOOP_AGENT_SECCOMP=unconfined for the runner."),
      };
}

/** What the Local LLM check's script printed as the reply to `check-local-llm`; the same for every backend. */
export function localLlmReply(
  result: { code: number | null; stdout: string; stderr: string },
  model: string,
  started: number,
): LocalLlmCheckReply {
  const { code, stdout, stderr } = result;
  if (code !== 0) {
    return { ok: false, kind: 'unreachable', detail: firstLine(stderr) || `curl ended with exit code ${code}` };
  }
  const marker = stdout.indexOf(`\n${OLLAMA_PS_MARKER}\n`);
  const answer = marker < 0 ? stdout : stdout.slice(0, marker);
  const split = answer.trimEnd().lastIndexOf('\n');
  const status = Number(answer.slice(split + 1));
  const body = split < 0 ? '' : answer.slice(0, split).trim();
  if (status >= 200 && status < 300) {
    const contextLength =
      marker < 0 ? undefined : contextLengthFromPs(stdout.slice(marker + OLLAMA_PS_MARKER.length + 2), model);
    return { ok: true, ms: Date.now() - started, ...(contextLength === undefined ? {} : { contextLength }) };
  }
  return { ok: false, kind: 'http', status: Number.isInteger(status) ? status : 0, body: body.slice(0, 500) };
}
