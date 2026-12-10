import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import type { OAuthClientInformationMixed, OAuthTokens } from '@modelcontextprotocol/client';

/**
 * OAuth credentials live in one file per server, encrypted with a single master
 * key. Only the master key goes into a key store, so an OS store that prompts on
 * access (macOS Keychain) prompts once per process instead of once per server.
 */
export interface CredentialBundle {
  clientInformation?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
  codeVerifier?: string;
}

/** Where a credential file's master key lives: the OS secure store, or a file beside the credentials. */
type KeyStoreName = 'os' | 'file';

interface EncryptedCredentials {
  version: 1;
  key: KeyStoreName;
  cipher: 'aes-256-gcm';
  iv: string;
  ciphertext: string;
}

interface KeyStore {
  read(): Promise<string | null>;
  write(value: string): Promise<void>;
}

const service = 'mcp-cli.oauth';
const masterKeyName = 'master-key';
const corruptMessage = 'OAuth credential storage is corrupt; run auth login again';

function credentialDir(): string {
  return process.env.MCP_OAUTH_DIR || join(homedir(), '.config', 'mcp', 'oauth');
}

function credentialPath(identity: string): string {
  return join(credentialDir(), `${identity}.json`);
}

function configuredKeyStore(): KeyStoreName | undefined {
  const value = process.env.MCP_OAUTH_KEY_STORE;
  if (!value) return undefined;
  if (value === 'os' || value === 'file') return value;
  throw new Error(`Invalid MCP_OAUTH_KEY_STORE "${value}": expected "os" or "file"`);
}

/** No OS secure store on this system (e.g. Linux without libsecret), as opposed to a denied prompt. */
function isOsStoreUnavailable(error: unknown): boolean {
  return (error as { code?: string } | undefined)?.code === 'ERR_SECRETS_PLATFORM_ERROR';
}

let osStoreUnavailable = false;

function useOsStore(): boolean {
  return configuredKeyStore() !== 'file' && !osStoreUnavailable;
}

async function writePrivateFile(path: string, contents: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await chmod(dirname(path), 0o700);
  const temp = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
  await writeFile(temp, contents, { mode: 0o600 });
  await chmod(temp, 0o600);
  await rename(temp, path);
  await chmod(path, 0o600);
}

async function readOptionalFile(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

const keyStores: Record<KeyStoreName, KeyStore> = {
  os: {
    read: () => Bun.secrets.get({ service, name: masterKeyName }),
    write: (value) => Bun.secrets.set({ service, name: masterKeyName, value }),
  },
  file: {
    read: async () => (await readOptionalFile(join(credentialDir(), 'master.key')))?.trim() || null,
    write: (value) => writePrivateFile(join(credentialDir(), 'master.key'), `${value}\n`),
  },
};

function importKey(raw: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

function fromBase64(value: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(Buffer.from(value, 'base64'));
}

interface MasterKey {
  /** Base64, as held by the key store; handed to daemons so they never prompt. */
  value: string;
  key: CryptoKey;
}

async function importMasterKey(value: string): Promise<MasterKey> {
  return { value, key: await importKey(fromBase64(value)) };
}

// One read per key store per process; a rejected read (a denied prompt) is cached too.
const masterKeys = new Map<KeyStoreName, Promise<MasterKey | undefined>>();

// Daemons run with only the key their CLI handed over: an OS store read there is one more prompt.
let osStoreReadable = true;

function loadKey(store: KeyStoreName): Promise<MasterKey | undefined> {
  let pending = masterKeys.get(store);
  if (!pending) {
    if (store === 'os' && !osStoreReadable) {
      return Promise.reject(new Error('OAuth encryption key was not handed to this daemon'));
    }

    pending = keyStores[store].read().then((raw) => (raw ? importMasterKey(raw) : undefined));
    masterKeys.set(store, pending);
  }

  return pending;
}

async function createKey(store: KeyStoreName): Promise<MasterKey> {
  const value = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64');
  await keyStores[store].write(value);
  return importMasterKey(value);
}

async function loadOrCreateKey(store: KeyStoreName): Promise<CryptoKey> {
  const pending = loadKey(store);
  const masterKey = await pending;
  if (masterKey) return masterKey.key;
  // Concurrent callers that found no key share whichever key the first one creates.
  if (masterKeys.get(store) === pending) masterKeys.set(store, createKey(store));
  return loadOrCreateKey(store);
}

async function writeKey(): Promise<{ store: KeyStoreName; key: CryptoKey }> {
  if (useOsStore()) {
    try {
      return { store: 'os', key: await loadOrCreateKey('os') };
    } catch (error) {
      if (configuredKeyStore() === 'os' || !isOsStoreUnavailable(error)) throw error;
      osStoreUnavailable = true;
    }
  }
  return { store: 'file', key: await loadOrCreateKey('file') };
}

function aesParams(identity: string, iv: Uint8Array<ArrayBuffer>) {
  // Binding the identity stops one server's file from decrypting as another's.
  return { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(identity) };
}

async function encrypt(identity: string, bundle: CredentialBundle): Promise<EncryptedCredentials> {
  const { store, key } = await writeKey();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    aesParams(identity, iv),
    key,
    new TextEncoder().encode(JSON.stringify(bundle))
  );
  return {
    version: 1,
    key: store,
    cipher: 'aes-256-gcm',
    iv: Buffer.from(iv).toString('base64'),
    ciphertext: Buffer.from(ciphertext).toString('base64'),
  };
}

function isEncryptedCredentials(
  value: Record<string, unknown>
): value is Record<string, unknown> & EncryptedCredentials {
  return (
    value.version === 1 &&
    (value.key === 'os' || value.key === 'file') &&
    value.cipher === 'aes-256-gcm' &&
    typeof value.iv === 'string' &&
    typeof value.ciphertext === 'string'
  );
}

async function decrypt(identity: string, stored: EncryptedCredentials): Promise<CredentialBundle> {
  const masterKey = await loadKey(stored.key);
  if (!masterKey) {
    throw new Error(
      `OAuth encryption key is missing from the ${stored.key} key store; run auth login again`
    );
  }
  try {
    const plaintext = await crypto.subtle.decrypt(
      aesParams(identity, fromBase64(stored.iv)),
      masterKey.key,
      fromBase64(stored.ciphertext)
    );
    return JSON.parse(new TextDecoder().decode(plaintext)) as CredentialBundle;
  } catch {
    // oxlint-disable-next-line eslint/preserve-caught-error -- decrypt/parse errors can echo credentials
    throw new Error(corruptMessage);
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Moves credentials stored before encryption at rest (one OS store item per server) into a file. */
async function migrateOsItem(identity: string): Promise<CredentialBundle | undefined> {
  if (!useOsStore() || !osStoreReadable) return undefined;
  let raw: string | null;
  try {
    raw = await Bun.secrets.get({ service, name: identity });
  } catch (error) {
    if (!isOsStoreUnavailable(error) || configuredKeyStore() === 'os') throw error;
    osStoreUnavailable = true;
    return undefined;
  }
  if (!raw) return undefined;

  let bundle: unknown;
  try {
    bundle = JSON.parse(raw);
  } catch {
    // oxlint-disable-next-line eslint/preserve-caught-error -- parse errors can echo credentials
    throw new Error(corruptMessage);
  }
  if (!isObject(bundle)) throw new Error(corruptMessage);

  await writeBundle(identity, bundle);
  // Best effort: the encrypted file now takes precedence, and logout retries the delete.
  await Bun.secrets.delete({ service, name: identity }).catch(() => false);
  return bundle;
}

export async function readBundle(identity: string): Promise<CredentialBundle | undefined> {
  const raw = await readOptionalFile(credentialPath(identity));
  if (raw === null) return migrateOsItem(identity);

  let stored: unknown;
  try {
    stored = JSON.parse(raw);
  } catch {
    // oxlint-disable-next-line eslint/preserve-caught-error -- parse errors can echo credentials
    throw new Error(corruptMessage);
  }
  if (!isObject(stored)) throw new Error(corruptMessage);
  if (isEncryptedCredentials(stored)) return decrypt(identity, stored);
  if ('version' in stored) throw new Error(corruptMessage);

  // Plaintext file from before encryption at rest.
  await writeBundle(identity, stored);
  return stored;
}

export async function writeBundle(identity: string, bundle: CredentialBundle): Promise<void> {
  const encrypted = await encrypt(identity, bundle);
  await writePrivateFile(credentialPath(identity), JSON.stringify(encrypted));
}

/** Returns whether any stored credentials existed. */
export async function clearBundle(identity: string): Promise<boolean> {
  let cleared = false;
  if (useOsStore()) {
    try {
      cleared = await Bun.secrets.delete({ service, name: identity });
    } catch (error) {
      if (!isOsStoreUnavailable(error) || configuredKeyStore() === 'os') throw error;
      osStoreUnavailable = true;
    }
  }
  try {
    await rm(credentialPath(identity));
    cleared = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return cleared;
}

/** The master key a child daemon needs for one server's credentials. */
export interface MasterKeyHandoff {
  store: KeyStoreName;
  value: string;
}

/**
 * Loads the master key for `identity`'s stored credentials so a daemon can be
 * handed it: each daemon is its own process, and an OS store read there would
 * prompt again. Undefined when nothing encrypted is stored for `identity`.
 */
export async function masterKeyHandoff(identity: string): Promise<MasterKeyHandoff | undefined> {
  let raw = await readOptionalFile(credentialPath(identity));
  // Daemons never read the OS store, so legacy per-server items are migrated here
  if (raw === null && (await migrateOsItem(identity))) {
    raw = await readOptionalFile(credentialPath(identity));
  }
  if (raw === null) return undefined;

  let stored: unknown;
  try {
    stored = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isObject(stored) || !isEncryptedCredentials(stored)) return undefined;

  const masterKey = await loadKey(stored.key);
  return masterKey && { store: stored.key, value: masterKey.value };
}

/**
 * Daemon startup: seeds the key cache with the key the parent CLI handed over
 * (if any) and never reads the OS store, so only the CLI can trigger a prompt.
 */
export function useHandedOverKey(handoff: MasterKeyHandoff | undefined): void {
  osStoreReadable = false;
  if (handoff) masterKeys.set(handoff.store, importMasterKey(handoff.value));
}
