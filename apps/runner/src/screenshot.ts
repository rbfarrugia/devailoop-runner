import { OIDC_ISSUER, type Cosign, isTufFetchFailure, signingIdentityRegexp } from './self-update';
import type { ScreenshotReply } from './protocol';

/** The most variants one request may carry: what the brainstorm chat shows (DESIGN_VARIANT_FENCE, 4). */
export const MAX_SCREENSHOT_VARIANTS = 4;
/** The largest HTML of one variant the runner takes. */
export const MAX_VARIANT_HTML_BYTES = 1024 * 1024;
/** What each variant gets to render and be screenshotted. */
export const VARIANT_TIME_LIMIT_MS = 15_000;
/** What starting the browser and the container may take on top of the variants' own time. */
const STARTUP_ALLOWANCE_MS = 30_000;
/** The most output (base64 PNGs) the runner reads from the container. */
export const MAX_SCREENSHOT_OUTPUT_BYTES = 40 * 1024 * 1024;

/** The line the runner tells the worker, as a log frame, when it starts to pull the image (the first use). */
export const PULLING_LOG = 'devailoop-screenshot: pulling\n';

/** The published image: `ghcr.io/<owner>/devailoop-screenshot:<semver>`, optionally pinned by digest. */
const SCREENSHOT_IMAGE =
  /^ghcr\.io\/[a-z0-9][a-z0-9._-]*\/devailoop-screenshot:\d+\.\d+\.\d+(?:@sha256:[0-9a-f]{64})?$/;

/**
 * The image to pull: `DEVAILOOP_SCREENSHOT_IMAGE` when set, otherwise the one published with this runner's own
 * version (`DEVAILOOP_VERSION`) under the owner of the runner's own image (`ownOwner`, as its self-update takes it), else `DEVAILOOP_IMAGE_OWNER`, else rbfarrugia. Null, with
 * the reason, when there is none or it is not one this runner may pull: the name never comes from the worker.
 */
export function screenshotImageOf(
  env: Record<string, string | undefined>,
  ownOwner?: string | null,
): { image: string } | { problem: string } {
  const given = env.DEVAILOOP_SCREENSHOT_IMAGE?.trim();
  const version = env.DEVAILOOP_VERSION?.trim();
  const owner = (ownOwner || env.DEVAILOOP_IMAGE_OWNER?.trim() || 'rbfarrugia').toLowerCase();
  const image =
    given || (version && /^\d+\.\d+\.\d+$/.test(version) ? `ghcr.io/${owner}/devailoop-screenshot:${version}` : '');
  if (!image)
    return { problem: 'this runner has no published version, so it does not know which screenshot image to pull' };
  if (!SCREENSHOT_IMAGE.test(image))
    return { problem: `${image} is not a devailoop-screenshot image from ghcr.io, with a version` };
  return { image };
}

/** Why a request is refused, or null. */
export function screenshotProblem(request: { variants?: unknown }): string | null {
  const { variants } = request;
  if (!Array.isArray(variants) || variants.length === 0 || variants.length > MAX_SCREENSHOT_VARIANTS)
    return `a screenshot request needs 1 to ${MAX_SCREENSHOT_VARIANTS} variants`;
  for (const variant of variants as unknown[]) {
    const html = (variant as { html?: unknown } | null)?.html;
    if (typeof html !== 'string') return 'each variant must have its HTML as text';
    if (Buffer.byteLength(html) > MAX_VARIANT_HTML_BYTES)
      return `a variant's HTML may be at most ${MAX_VARIANT_HTML_BYTES / 1024} KiB`;
  }
  return null;
}

/** How long the whole container may run for this many variants. */
export const screenshotRunLimitMs = (variants: number) => STARTUP_ALLOWANCE_MS + variants * VARIANT_TIME_LIMIT_MS;

/**
 * The `docker run` arguments of one screenshot container: no network, no capabilities, a read-only root with a
 * small scratch area, not root, and limits on memory and processes. The HTML comes on stdin, never as an argument.
 */
export function screenshotRunArgs(image: string, name: string): string[] {
  return [
    'run',
    '--rm',
    '--interactive',
    '--name',
    name,
    '--network',
    'none',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--read-only',
    '--tmpfs',
    '/tmp:rw,nosuid,nodev,size=256m',
    '--user',
    '1001:1001',
    '--memory',
    '2g',
    '--pids-limit',
    '512',
    '--shm-size',
    '256m',
    image,
  ];
}

/** What goes to the container's stdin. */
export const screenshotInput = (variants: { html: string }[]) =>
  JSON.stringify({ variants, timeoutMs: VARIANT_TIME_LIMIT_MS });

/** Reads the container's output lines into a reply; a variant it printed no line for failed. */
export function screenshotResults(
  stdout: string,
  count: number,
  missing = 'the screenshot tool gave no result for it',
): Extract<ScreenshotReply, { ok: true }>['results'] {
  const results: Extract<ScreenshotReply, { ok: true }>['results'] = Array.from({ length: count }, () => ({
    error: missing,
  }));
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    try {
      const { index, png, error } = JSON.parse(line) as { index?: unknown; png?: unknown; error?: unknown };
      if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= count) continue;
      if (typeof png === 'string' && /^[A-Za-z0-9+/]+=*$/.test(png)) results[index] = { png };
      else
        results[index] = { error: typeof error === 'string' ? error.slice(0, 300) : 'it could not be screenshotted' };
    } catch {
      // A line that is not ours (a warning from the browser): nothing to take from it.
    }
  }
  return results;
}

/** The owner in a reference to the runner's own image (`ghcr.io/<owner>/devailoop-runner...`), or null. */
export const ownerOfRunnerImage = (reference: string): string | null =>
  /^ghcr\.io\/([a-z0-9][a-z0-9._-]*)\/devailoop-runner(?:[:@]|$)/.exec(reference.trim())?.[1] ?? null;

const DIGEST = /^sha256:[0-9a-f]{64}$/;

/**
 * Checks the keyless signature of the screenshot image, as the runner's own update does: made by the `images.yml`
 * workflow of the image's owner, for a runner-v tag. Gives the digest the signature is on, which is what must be
 * pulled (the tag may move after the check), or why the signature is not good.
 */
export async function verifyScreenshotImage(
  cosign: Cosign,
  trustedRoot: string,
  image: string,
): Promise<{ digest: string } | { problem: string }> {
  const owner = /^ghcr\.io\/([^/]+)\//.exec(image)?.[1];
  if (!owner) return { problem: `${image} has no owner to check the signature against` };
  const verify = (extra: string[]) =>
    cosign([
      'verify',
      ...extra,
      '--certificate-oidc-issuer',
      OIDC_ISSUER,
      '--certificate-identity-regexp',
      signingIdentityRegexp(owner),
      image,
    ]);
  let checked = await verify([]);
  if (checked.code !== 0 && isTufFetchFailure(checked.stderr)) checked = await verify(['--trusted-root', trustedRoot]);
  if (checked.code !== 0)
    return {
      problem: `the signature of ${image} could not be verified: ${checked.stderr.trim().split('\n')[0] || `cosign exited with ${checked.code}`}`,
    };
  let digest: unknown;
  try {
    digest = (JSON.parse(checked.stdout) as { critical?: { image?: Record<string, unknown> } }[])[0]?.critical?.image?.[
      'docker-manifest-digest'
    ];
  } catch {
    // Handled below, with the same words as a missing digest.
  }
  if (typeof digest !== 'string' || !DIGEST.test(digest))
    return { problem: `the signature of ${image} was good, but cosign did not say which digest it is on` };
  return { digest };
}

/**
 * An image reference in its parts: the name `repository:tag` it is tagged as, the digest it is pinned to, if any, and
 * what to look for and run it as (`runAs`): the pinned digest when there is one, so that another image that happens to
 * carry the tag is never run in its place.
 */
export function splitScreenshotImage(image: string): { name: string; pinned: string | null; runAs: string } {
  const found = /^([^@]+)(?:@(sha256:[0-9a-f]{64}))?$/.exec(image);
  const name = found?.[1] ?? image;
  const pinned = found?.[2] ?? null;
  return { name, pinned, runAs: pinned ? `${name.replace(/:[^:/]+$/, '')}@${pinned}` : name };
}

/** The repository the runner keeps its copy of the screenshot image in, under the instance's registry path (Kubernetes). */
export const SCREENSHOT_REPOSITORY = 'devailoop-screenshot';

/** The tag of the registry copy of this image: its version, or `pinned-` and the start of its digest when it is pinned. */
export function screenshotCopyTag(image: string): string {
  const { name, pinned } = splitScreenshotImage(image);
  return pinned ? `pinned-${pinned.slice('sha256:'.length, 'sha256:'.length + 12)}` : (name.split(':').pop() ?? name);
}
