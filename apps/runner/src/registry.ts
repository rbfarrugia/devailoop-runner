import { createHash } from 'node:crypto';

/** What a client of the OCI distribution API (a registry) needs: the images the runner pushed, read and removed by name. */

export interface RegistryAuth {
  username: string;
  password: string;
}

export interface Manifest {
  digest: string;
  mediaType: string;
  body: Buffer;
}

export type RegistryFetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface RegistryClient {
  /** The manifest a tag or digest names in a repository, or null when there is none. */
  manifest(repository: string, reference: string): Promise<Manifest | null>;
  /** The labels of the image a manifest describes (of its first platform, for an index). Empty when it has none. */
  labels(repository: string, manifest: Manifest): Promise<Record<string, string>>;
  tags(repository: string): Promise<string[]>;
  /** Stores a manifest again under another tag; its blobs are already in the repository. */
  tag(repository: string, reference: string, manifest: Manifest): Promise<void>;
  /** Deletes a manifest by digest. `unsupported` when the registry does not allow deleting. */
  remove(repository: string, digest: string): Promise<'removed' | 'unsupported'>;
  /** The repositories the registry lists, or null when it does not list them. */
  repositories(): Promise<string[] | null>;
}

const MANIFEST_TYPES = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.docker.distribution.manifest.v2+json',
];

const DIGEST = /^sha256:[0-9a-f]{64}$/;

export const digestOf = (body: Buffer) => `sha256:${createHash('sha256').update(body).digest('hex')}`;

/** The parameters of a `WWW-Authenticate: Bearer` challenge. */
function challenge(header: string | null): { realm: string; service?: string; scope?: string } | null {
  if (!header || !/^Bearer\s/i.test(header)) return null;
  const params: Record<string, string> = {};
  for (const [, key, value] of header.matchAll(/(\w+)="([^"]*)"/g)) params[key!] = value!;
  return params.realm ? { realm: params.realm, service: params.service, scope: params.scope } : null;
}

/** The path (under /v2) and query of the next page a `Link` header names, whether the link is relative or absolute. */
function pageOf(link: string | null, root: string): string | null {
  const target = link ? /<([^>]+)>/.exec(link)?.[1] : undefined;
  if (!target) return null;
  const url = new URL(target, `${root}/`);
  return url.pathname.replace(/^\/v2/, '') + url.search;
}

export function createRegistryClient(options: {
  /** `host[:port]` of the registry. */
  host: string;
  insecure?: boolean;
  auth?: RegistryAuth;
  fetch?: RegistryFetch;
}): RegistryClient {
  const doFetch: RegistryFetch = options.fetch ?? ((url, init) => fetch(url, init));
  const base = `${options.insecure ? 'http' : 'https'}://${options.host}/v2`;
  const basic = options.auth
    ? `Basic ${Buffer.from(`${options.auth.username}:${options.auth.password}`).toString('base64')}`
    : null;
  const root = `${options.insecure ? 'http' : 'https'}://${options.host}`;
  const nextPage = (link: string | null) => pageOf(link, root);
  const tokens = new Map<string, string>();

  async function request(path: string, init: RequestInit = {}, scopeHint = ''): Promise<Response> {
    const withAuth = (authorization: string | null): RequestInit => ({
      ...init,
      headers: { ...(init.headers as Record<string, string> | undefined), ...(authorization ? { authorization } : {}) },
    });
    const cached = tokens.get(scopeHint);
    let response = await doFetch(`${base}${path}`, withAuth(cached ? `Bearer ${cached}` : basic));
    if (response.status !== 401) return response;
    const wanted = challenge(response.headers.get('www-authenticate'));
    if (!wanted) return response;
    const url = new URL(wanted.realm);
    if (wanted.service) url.searchParams.set('service', wanted.service);
    if (wanted.scope) url.searchParams.set('scope', wanted.scope);
    const answered = await doFetch(url.toString(), { headers: basic ? { authorization: basic } : {} });
    if (!answered.ok) return response;
    const { token, access_token } = (await answered.json()) as { token?: string; access_token?: string };
    const given = token ?? access_token;
    if (!given) return response;
    tokens.set(scopeHint, given);
    response = await doFetch(`${base}${path}`, withAuth(`Bearer ${given}`));
    return response;
  }

  async function readManifest(repository: string, reference: string): Promise<Manifest | null> {
    const response = await request(
      `/${repository}/manifests/${reference}`,
      { headers: { accept: MANIFEST_TYPES.join(', ') } },
      repository,
    );
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`the registry answered ${response.status} for ${repository}:${reference}`);
    const body = Buffer.from(await response.arrayBuffer());
    const mediaType = response.headers.get('content-type')?.split(';')[0]?.trim() ?? MANIFEST_TYPES[1]!;
    // Tags move, so the digest is worked out from the bytes, which is what a digest names.
    return { digest: DIGEST.test(reference) ? reference : digestOf(body), mediaType, body };
  }

  return {
    manifest: readManifest,

    async labels(repository, manifest) {
      let image = manifest;
      const parsed = JSON.parse(manifest.body.toString('utf8')) as {
        manifests?: { digest: string; platform?: { os?: string } }[];
        config?: { digest: string };
      };
      if (parsed.manifests) {
        const first = parsed.manifests.find((entry) => entry.platform?.os !== 'unknown') ?? parsed.manifests[0];
        const inner = first ? await readManifest(repository, first.digest) : null;
        if (!inner) return {};
        image = inner;
      }
      const config = (JSON.parse(image.body.toString('utf8')) as { config?: { digest: string } }).config;
      if (!config || !DIGEST.test(config.digest)) return {};
      const blob = await request(`/${repository}/blobs/${config.digest}`, {}, repository);
      if (!blob.ok) return {};
      const content = (await blob.json()) as { config?: { Labels?: Record<string, string> | null } };
      return content.config?.Labels ?? {};
    },

    async tags(repository) {
      const found: string[] = [];
      let next: string | null = `/${repository}/tags/list?n=1000`;
      while (next) {
        const response: Response = await request(next, {}, repository);
        if (response.status === 404) return found;
        if (!response.ok) throw new Error(`the registry answered ${response.status} listing the tags of ${repository}`);
        found.push(...(((await response.json()) as { tags?: string[] | null }).tags ?? []));
        next = nextPage(response.headers.get('link'));
      }
      return found;
    },

    async tag(repository, reference, manifest) {
      const response = await request(
        `/${repository}/manifests/${reference}`,
        { method: 'PUT', headers: { 'content-type': manifest.mediaType }, body: new Uint8Array(manifest.body) },
        repository,
      );
      if (!response.ok) throw new Error(`the registry answered ${response.status} tagging ${repository}:${reference}`);
    },

    async remove(repository, digest) {
      const response = await request(`/${repository}/manifests/${digest}`, { method: 'DELETE' }, repository);
      if (response.ok || response.status === 404) return 'removed';
      // 405 (or 400/401/403) is how a registry says deleting is switched off or not allowed to this account.
      if ([400, 401, 403, 405].includes(response.status)) return 'unsupported';
      throw new Error(`the registry answered ${response.status} deleting ${repository}@${digest}`);
    },

    async repositories() {
      const found: string[] = [];
      let next: string | null = '/_catalog?n=1000';
      while (next) {
        const response: Response = await request(next, {}, 'catalog');
        if (!response.ok) return null;
        found.push(...(((await response.json()) as { repositories?: string[] | null }).repositories ?? []));
        next = nextPage(response.headers.get('link'));
      }
      return found;
    },
  };
}
