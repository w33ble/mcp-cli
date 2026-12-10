import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SdkErrorCode, SdkHttpError } from '@modelcontextprotocol/client';
import { $ } from 'bun';

import { createConfiguredFetch } from '../src/client';
import { masterKeyHandoff, writeBundle } from '../src/credential-store';
import { ErrorCode } from '../src/errors';
import {
  createNonInteractiveOAuthProvider,
  getOAuthIdentity,
  login,
  logout,
  normalizeMissingOAuthCredentialsError,
  oauthStatus,
  sanitizeOAuthLoginError,
} from '../src/oauth';

const config = { url: 'https://mcp.example.test/mcp' };
const identity = getOAuthIdentity('/tmp/oauth-test', 'test', config);
const savedEnv = {
  dir: process.env.MCP_OAUTH_DIR,
  keyStore: process.env.MCP_OAUTH_KEY_STORE,
};
let oauthDir = '';
let credentialFile = '';

beforeAll(async () => {
  oauthDir = await mkdtemp(join(tmpdir(), 'mcp-cli-oauth-'));
  credentialFile = join(oauthDir, `${identity}.json`);
  process.env.MCP_OAUTH_DIR = oauthDir;
  process.env.MCP_OAUTH_KEY_STORE = 'file';
});

afterAll(async () => {
  for (const [name, value] of [
    ['MCP_OAUTH_DIR', savedEnv.dir],
    ['MCP_OAUTH_KEY_STORE', savedEnv.keyStore],
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await rm(oauthDir, { recursive: true, force: true });
});

afterEach(async () => {
  await rm(credentialFile, { force: true });
});

async function writeLegacyCredentials(bundle: object): Promise<void> {
  await mkdir(oauthDir, { recursive: true });
  await writeFile(credentialFile, JSON.stringify(bundle));
}

describe('OAuth login', () => {
  test('completes against an authorization server that requires the iss callback parameter', async () => {
    // RFC 9207: an AS advertising iss support makes the SDK reject callbacks without `iss`
    const as = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        const base = url.origin;

        if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) {
          return Response.json({ resource: `${base}/mcp`, authorization_servers: [base] });
        }
        if (url.pathname.startsWith('/.well-known/oauth-authorization-server')) {
          return Response.json({
            issuer: base,
            authorization_endpoint: `${base}/authorize`,
            token_endpoint: `${base}/token`,
            registration_endpoint: `${base}/register`,
            response_types_supported: ['code'],
            code_challenge_methods_supported: ['S256'],
            authorization_response_iss_parameter_supported: true,
          });
        }
        if (url.pathname === '/register') {
          // Fake AS: echo the SDK's own registration body back as the client record
          const metadata = (await request.json()) as Record<string, unknown>;
          return Response.json({ ...metadata, client_id: 'test-client' }, { status: 201 });
        }
        if (url.pathname === '/authorize') {
          const callback = new URL(url.searchParams.get('redirect_uri') ?? '');
          callback.searchParams.set('code', 'test-code');
          callback.searchParams.set('state', url.searchParams.get('state') ?? '');
          callback.searchParams.set('iss', base);
          return Response.redirect(callback.toString(), 302);
        }
        if (url.pathname === '/token') {
          return Response.json({ access_token: 'access', token_type: 'Bearer', expires_in: 3600 });
        }
        return new Response('Not found', { status: 404 });
      },
    });
    const server = { url: `http://127.0.0.1:${as.port}/mcp` };
    const configPath = '/tmp/oauth-login-test';

    // login() prints the authorization URL for the user; play the browser by following it
    const authorizeUrl = Promise.withResolvers<string>();
    const stderr = spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      const match = String(chunk).match(/^http\S+/m);
      if (match) authorizeUrl.resolve(match[0]);
      return true;
    });

    try {
      const loggedIn = login('iss-test', server, configPath);
      await fetch(await authorizeUrl.promise);
      await loggedIn;

      expect(await oauthStatus('iss-test', server, configPath)).toBe(true);
    } finally {
      stderr.mockRestore();
      await logout('iss-test', server, configPath);
      as.stop(true);
    }
  });
});

describe('OAuth', () => {
  test('uses the redirect URI stored by dynamic registration', async () => {
    await writeLegacyCredentials({
      clientInformation: {
        client_id: 'client-id',
        redirect_uris: ['http://127.0.0.1:43821/oauth/callback'],
      },
    });

    const provider = await createNonInteractiveOAuthProvider('test', config, '/tmp/oauth-test');

    if (!provider) throw new Error('expected an OAuth provider');
    expect(provider.clientMetadata.redirect_uris).toEqual([
      'http://127.0.0.1:43821/oauth/callback',
    ]);
  });

  test('invalidates only OAuth tokens when requested', async () => {
    await writeLegacyCredentials({
      clientInformation: {
        client_id: 'client-id',
        redirect_uris: ['http://127.0.0.1:43821/oauth/callback'],
      },
      tokens: { access_token: 'access', token_type: 'bearer' },
      codeVerifier: 'verifier',
    });

    const provider = await createNonInteractiveOAuthProvider('test', config, '/tmp/oauth-test');
    if (!provider?.invalidateCredentials) {
      throw new Error('expected an OAuth provider with invalidation support');
    }

    await provider.invalidateCredentials('tokens');

    expect(await provider.clientInformation()).toMatchObject({
      client_id: 'client-id',
    });
    expect(await provider.tokens()).toBeUndefined();
    expect(await provider.codeVerifier()).toBe('verifier');
  });

  test('encrypts plaintext credentials from older versions on first read', async () => {
    await writeLegacyCredentials({
      clientInformation: {
        client_id: 'client-id',
        redirect_uris: ['http://127.0.0.1:43821/oauth/callback'],
      },
      tokens: { access_token: 'plaintext_access_token', token_type: 'bearer' },
    });

    const provider = await createNonInteractiveOAuthProvider('test', config, '/tmp/oauth-test');

    expect(await provider?.tokens()).toMatchObject({ access_token: 'plaintext_access_token' });
    const stored = await readFile(credentialFile, 'utf8');
    expect(stored).not.toContain('plaintext_access_token');
    expect(JSON.parse(stored)).toMatchObject({ version: 1, key: 'file', cipher: 'aes-256-gcm' });
    expect(await oauthStatus('test', config, '/tmp/oauth-test')).toBe(true);
  });

  test("refuses to decrypt one server's credentials as another's", async () => {
    await writeLegacyCredentials({ tokens: { access_token: 'access', token_type: 'bearer' } });
    expect(await oauthStatus('test', config, '/tmp/oauth-test')).toBe(true);

    const other = { url: 'https://other.example.test/mcp' };
    const otherFile = join(oauthDir, `${getOAuthIdentity('/tmp/oauth-test', 'other', other)}.json`);
    await copyFile(credentialFile, otherFile);

    try {
      await expect(oauthStatus('other', other, '/tmp/oauth-test')).rejects.toThrow(
        'OAuth credential storage is corrupt'
      );
    } finally {
      await rm(otherFile, { force: true });
    }
  });

  test('a daemon decrypts with only the key handed over by the CLI', async () => {
    await writeBundle(identity, { tokens: { access_token: 'handed_over', token_type: 'bearer' } });
    const handoff = await masterKeyHandoff(identity);
    expect(handoff?.store).toBe('file');

    // The daemon's credential dir has the encrypted file but no master key to read
    const daemonDir = await mkdtemp(join(tmpdir(), 'mcp-cli-daemon-oauth-'));
    await copyFile(credentialFile, join(daemonDir, `${identity}.json`));
    const store = join(import.meta.dir, '..', 'src', 'credential-store.ts');
    const script = `
      import { readBundle, useHandedOverKey } from ${JSON.stringify(store)};
      useHandedOverKey(JSON.parse(await Bun.stdin.text()));
      console.log((await readBundle(${JSON.stringify(identity)}))?.tokens?.access_token);
    `;

    try {
      const daemon = Bun.spawn({
        cmd: [process.execPath, '-e', script],
        stdin: new Blob([JSON.stringify(handoff)]),
        env: { ...process.env, MCP_OAUTH_DIR: daemonDir, MCP_OAUTH_KEY_STORE: 'file' },
        stdout: 'pipe',
        stderr: 'pipe',
      });

      expect(await daemon.exited).toBe(0);
      expect((await new Response(daemon.stdout).text()).trim()).toBe('handed_over');
      expect(await Bun.file(join(daemonDir, 'master.key')).exists()).toBe(false);
    } finally {
      await rm(daemonDir, { recursive: true, force: true });
    }
  });

  test('a daemon without a handed-over key never reads the OS secure store', async () => {
    // Encrypted with an OS store key the CLI did not hand over; a read here would prompt
    const daemonDir = await mkdtemp(join(tmpdir(), 'mcp-cli-daemon-oauth-'));
    await writeFile(
      join(daemonDir, `${identity}.json`),
      JSON.stringify({
        version: 1,
        key: 'os',
        cipher: 'aes-256-gcm',
        iv: 'AA==',
        ciphertext: 'AA==',
      })
    );
    const store = join(import.meta.dir, '..', 'src', 'credential-store.ts');
    const script = `
      import { readBundle, useHandedOverKey } from ${JSON.stringify(store)};
      let reads = 0;
      Object.defineProperty(Bun, 'secrets', {
        value: { get: async () => (reads++, 'c2VjcmV0'), set: async () => {}, delete: async () => false },
      });
      useHandedOverKey(undefined);
      const stored = await readBundle(${JSON.stringify(identity)}).catch((error) => error.message);
      const legacy = await readBundle('no-credentials-file');
      console.log(JSON.stringify({ stored, legacy: legacy ?? null, reads }));
    `;

    try {
      const daemon = Bun.spawn({
        cmd: [process.execPath, '-e', script],
        env: { ...process.env, MCP_OAUTH_DIR: daemonDir, MCP_OAUTH_KEY_STORE: 'os' },
        stdout: 'pipe',
        stderr: 'pipe',
      });

      expect(await daemon.exited).toBe(0);
      expect(JSON.parse(await new Response(daemon.stdout).text())).toEqual({
        stored: 'OAuth encryption key was not handed to this daemon',
        legacy: null,
        reads: 0,
      });
    } finally {
      await rm(daemonDir, { recursive: true, force: true });
    }
  });

  test('turns an unauthorized response without stored OAuth credentials into an auth error', () => {
    const error = normalizeMissingOAuthCredentialsError(
      Object.assign(new Error('Unauthorized'), { name: 'UnauthorizedError' }),
      'test',
      false
    );

    expect((error as Error & { code?: ErrorCode }).code).toBe(ErrorCode.AUTH_ERROR);
    expect(error.message).toContain('mcp-cli auth login test');
  });

  test('turns OAuth invalid_token responses into an auth error', () => {
    const error = normalizeMissingOAuthCredentialsError(
      new Error('{"error":"invalid_token","error_description":"Missing or invalid access token"}'),
      'notion',
      false
    );

    expect((error as Error & { code?: ErrorCode }).code).toBe(ErrorCode.AUTH_ERROR);
    expect(error.message).toContain('mcp-cli auth login notion');
  });

  test('turns an SDK HTTP 401 with an empty body into an auth error', () => {
    const error = normalizeMissingOAuthCredentialsError(
      new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, 'Error POSTing to endpoint: ', {
        status: 401,
      }),
      'linear',
      false
    );

    expect((error as Error & { code?: ErrorCode }).code).toBe(ErrorCode.AUTH_ERROR);
    expect(error.message).toContain('mcp-cli auth login linear');
  });

  test('preserves static authorization errors', () => {
    const error = new Error('Unauthorized');
    const normalized = normalizeMissingOAuthCredentialsError(error, 'test', false, true);

    expect(normalized).toBe(error);
  });

  test('sanitizes OAuth login errors', () => {
    const secret =
      'error_description=attacker-controlled&code=authorization-code&state=state&token=token';
    const error = sanitizeOAuthLoginError(new Error(secret));

    expect(error.message).toBe(
      'OAuth login failed. Verify the server OAuth configuration and try again.'
    );
    expect(error.message).not.toContain(secret);
  });

  test('only adds configured headers to the MCP resource endpoint', async () => {
    const originalFetch = globalThis.fetch;
    const requests: Array<{ url: string; headers: Headers }> = [];
    globalThis.fetch = (async (input, init) => {
      requests.push({
        url: input.toString(),
        headers: new Headers(init?.headers),
      });
      return new Response();
    }) as typeof fetch;

    try {
      const configuredFetch = createConfiguredFetch(new URL(config.url), {
        'X-Configured': 'value',
      });
      await configuredFetch(config.url, {
        headers: { 'X-OAuth': 'generated' },
      });
      await configuredFetch('https://auth.example.test/token', {
        headers: { 'X-OAuth': 'generated' },
      });

      expect(requests[0].headers.get('X-Configured')).toBe('value');
      expect(requests[0].headers.get('X-OAuth')).toBe('generated');
      expect(requests[1].headers.get('X-Configured')).toBeNull();
      expect(requests[1].headers.get('X-OAuth')).toBe('generated');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('does not forward configured headers across redirects', async () => {
    const originalFetch = globalThis.fetch;
    const requests: Array<{ url: string; headers: Headers }> = [];
    globalThis.fetch = (async (input, init) => {
      requests.push({
        url: input.toString(),
        headers: new Headers(init?.headers),
      });
      if (requests.length === 1) {
        return new Response(null, {
          status: 302,
          headers: { Location: 'https://other.example.test/mcp' },
        });
      }
      return new Response();
    }) as typeof fetch;

    try {
      await createConfiguredFetch(new URL(config.url), {
        Authorization: 'Bearer configured',
      })(config.url);

      expect(requests).toHaveLength(2);
      expect(requests[0].headers.get('Authorization')).toBe('Bearer configured');
      expect(requests[1].headers.get('Authorization')).toBeNull();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('OAuth token refresh', () => {
  test('names the server when the SDK reports a rejected refresh', async () => {
    const as = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(request) {
        const url = new URL(request.url);
        const base = url.origin;
        if (url.pathname === '/mcp') return new Response('Unauthorized', { status: 401 });
        if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) {
          return Response.json({ resource: `${base}/mcp`, authorization_servers: [base] });
        }
        if (url.pathname.startsWith('/.well-known/oauth-authorization-server')) {
          return Response.json({
            issuer: base,
            authorization_endpoint: `${base}/authorize`,
            token_endpoint: `${base}/token`,
            response_types_supported: ['code'],
            code_challenge_methods_supported: ['S256'],
          });
        }
        if (url.pathname === '/token') {
          return new Response('Upstream token expired', { status: 401 });
        }
        return new Response('Not found', { status: 404 });
      },
    });
    const base = `http://127.0.0.1:${as.port}`;
    const server = { url: `${base}/mcp` };
    const configDir = await mkdtemp(join(tmpdir(), 'mcp-cli-refresh-'));
    const configPath = join(configDir, 'mcp_servers.json');
    const expiredIdentity = getOAuthIdentity(configPath, 'expired', server);

    try {
      await writeFile(configPath, JSON.stringify({ mcpServers: { expired: server } }));
      await writeBundle(expiredIdentity, {
        // Issuer stamps matching the AS keep the SDK from re-saving before the refresh
        clientInformation: {
          client_id: 'client-id',
          redirect_uris: ['http://127.0.0.1:43821/oauth/callback'],
          issuer: base,
        },
        tokens: { access_token: 'old', token_type: 'bearer', refresh_token: 'old', issuer: base },
      });

      const cli = join(import.meta.dir, '..', 'src', 'index.ts');
      const result =
        await $`MCP_NO_DAEMON=1 MCP_MAX_RETRIES=0 MCP_OAUTH_DIR=${oauthDir} MCP_OAUTH_KEY_STORE=file bun run ${cli} -c ${configPath} info expired`
          .quiet()
          .nothrow();

      expect(result.exitCode).toBe(ErrorCode.AUTH_ERROR);
      expect(result.stderr.toString()).toContain(
        '[mcp-sdk:expired] Could not refresh OAuth tokens'
      );
    } finally {
      as.stop(true);
      await rm(join(oauthDir, `${expiredIdentity}.json`), { force: true });
      await rm(configDir, { recursive: true, force: true });
    }
  });
});
