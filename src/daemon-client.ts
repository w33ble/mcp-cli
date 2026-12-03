/**
 * MCP-CLI Daemon Client - IPC client for communicating with daemon workers
 *
 * Handles spawning daemons, detecting stale connections, and forwarding requests.
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';

import {
  type ServerConfig,
  debug,
  getConfigHash,
  getCredentialIdentity,
  ensureSocketDir,
  getSocketDir,
  getSocketPath,
  getTimeoutMs,
} from './config.js';
import { masterKeyHandoff } from './credential-store.js';
import {
  type DaemonPayload,
  type DaemonError,
  type DaemonRequest,
  type DaemonResponse,
  isProcessRunning,
  killProcess,
  readPidFile,
  flushMessages,
  readMessages,
  removePidFile,
  removeSocketFile,
  writeMessage,
} from './daemon.js';
import {
  type FileContent,
  type Skill,
  type SkillCatalog,
  type SkillFileContent,
  type SkillLookup,
  fromVerificationDetails,
} from './skills.js';

/**
 * A daemon from an older mcp-cli build that doesn't know the request type
 */
export class DaemonRequestUnsupportedError extends Error {}

export function daemonResponseError(error?: DaemonError): Error {
  const message = error?.message ?? 'Daemon request failed';
  if (error?.code === 'UNKNOWN_TYPE') {
    return new DaemonRequestUnsupportedError(message);
  }
  if (error?.verification) {
    return fromVerificationDetails(message, error.verification);
  }

  const result = new Error(message);
  const code = Number(error?.code);
  if (Number.isInteger(code)) {
    (result as Error & { code: number }).code = code;
  }
  return result;
}

// ============================================================================
// Daemon Connection
// ============================================================================

/**
 * Represents a daemon connection for a specific server
 */
export interface DaemonConnection {
  serverName: string;
  listTools: () => Promise<unknown>;
  callTool: (toolName: string, args: Record<string, unknown>) => Promise<unknown>;
  getInstructions: () => Promise<string | undefined>;
  listSkills: () => Promise<SkillCatalog>;
  getSkill: (uri: string) => Promise<SkillLookup>;
  readSkillFile: (skill: Skill, ref?: string) => Promise<SkillFileContent>;
  readResource: (uri: string) => Promise<FileContent[]>;
  close: () => Promise<void>;
}

/**
 * Generate a unique request ID
 */
function generateRequestId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

/**
 * Send a request to the daemon and wait for response
 */
async function sendRequest(
  socketPath: string,
  request: DaemonRequest,
  timeoutMs = 5000
): Promise<DaemonResponse> {
  return new Promise((resolve, reject) => {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const clearTimeoutIfNeeded = () => {
      if (timeoutId) {
        clearTimeout(timeoutId);
        timeoutId = undefined;
      }
    };

    const socketPromise = Bun.connect({
      unix: socketPath,
      socket: {
        open(socket) {
          writeMessage(socket, request);
        },
        drain(socket) {
          flushMessages(socket);
        },
        data(socket, data) {
          const [message] = readMessages(socket, data);
          if (message === undefined) return;

          clearTimeoutIfNeeded();

          // Settle before end(): Bun runs the close handler synchronously
          try {
            resolve(JSON.parse(message));
          } catch {
            reject(new Error('Invalid response from daemon'));
          }

          socket.end();
        },
        error(socket, error) {
          clearTimeoutIfNeeded();
          reject(error);
        },
        close() {
          // No-op if a response already resolved the request
          clearTimeoutIfNeeded();
          reject(new Error('Daemon closed the connection before responding'));
        },
        connectError(socket, error) {
          clearTimeoutIfNeeded();
          reject(error);
        },
      },
    });

    // Timeout after a configurable period.
    timeoutId = setTimeout(() => {
      void socketPromise.then((socket) => socket.end()).catch(() => undefined);
      reject(new Error('Daemon request timeout'));
    }, timeoutMs);
  });
}

/**
 * Check if daemon is running and has matching config
 */
function isDaemonValid(namespace: string, config: ServerConfig): boolean {
  const socketPath = getSocketPath(namespace);
  const pidInfo = readPidFile(namespace);

  // No PID file = no daemon
  if (!pidInfo) {
    debug(`[daemon-client] No PID file for ${namespace}`);
    return false;
  }

  // Check if process is actually running
  if (!isProcessRunning(pidInfo.pid)) {
    debug(`[daemon-client] Process ${pidInfo.pid} not running, cleaning up`);
    removePidFile(namespace);
    removeSocketFile(namespace);
    return false;
  }

  // Check if config matches
  const currentHash = getConfigHash(config);
  if (pidInfo.configHash !== currentHash) {
    debug(`[daemon-client] Config hash mismatch for ${namespace}, killing old daemon`);
    killProcess(pidInfo.pid);
    removePidFile(namespace);
    removeSocketFile(namespace);
    return false;
  }

  // Check if socket exists
  if (!existsSync(socketPath)) {
    debug(`[daemon-client] Socket missing for ${namespace}, cleaning up`);
    killProcess(pidInfo.pid);
    removePidFile(namespace);
    return false;
  }

  return true;
}

/**
 * Spawn a new daemon process for a server
 */
async function spawnDaemon(
  serverName: string,
  config: ServerConfig,
  namespace: string,
  configPath?: string
): Promise<boolean> {
  debug(`[daemon-client] Spawning daemon for ${serverName}`);

  // From source, run daemon.ts; a compiled binary has no daemon.ts on disk, so it re-executes itself
  const daemonScript = join(import.meta.dir, 'daemon.ts');
  const entry = existsSync(daemonScript) ? ['run', daemonScript] : [];

  // Config carries resolved secrets and the master key comes from the OS store (which may
  // prompt): load it here, once per CLI process, and send both via stdin, never argv (ps)
  const masterKey = 'url' in config ? await masterKeyHandoff(namespace) : undefined;
  const payload: DaemonPayload = { config, masterKey };

  // Spawn detached process
  const proc = Bun.spawn({
    cmd: [process.execPath, ...entry, '--daemon', serverName, namespace, configPath ?? ''],
    stdin: new Blob([JSON.stringify(payload)]),
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env },
  });

  // Wait for daemon to signal readiness or fail
  return new Promise((resolve) => {
    let resolved = false;

    const reader = proc.stdout.getReader();

    const checkReady = async () => {
      try {
        const { value, done } = await reader.read();
        if (done) {
          if (!resolved) {
            resolved = true;
            resolve(false);
          }
          return;
        }

        const text = new TextDecoder().decode(value);
        if (text.includes('DAEMON_READY')) {
          if (!resolved) {
            resolved = true;
            // Don't await the process, let it run detached
            proc.unref();
            resolve(true);
          }
        } else {
          // Keep reading
          checkReady();
        }
      } catch {
        if (!resolved) {
          resolved = true;
          resolve(false);
        }
      }
    };

    checkReady();

    // Timeout after 5 seconds (fast fallback to direct connection)
    setTimeout(() => {
      if (!resolved) {
        resolved = true;
        debug(`[daemon-client] Daemon spawn timeout for ${serverName}`);
        resolve(false);
      }
    }, 5000);

    // Check for early exit
    proc.exited.then((code) => {
      if (!resolved && code !== 0) {
        resolved = true;
        debug(`[daemon-client] Daemon exited with code ${code}`);
        resolve(false);
      }
    });
  });
}

/**
 * Get or create a daemon connection for a server
 * Returns null if daemon mode fails (caller should fallback to direct connection)
 */
export async function getDaemonConnection(
  serverName: string,
  config: ServerConfig,
  configPath?: string
): Promise<DaemonConnection | null> {
  try {
    ensureSocketDir();
  } catch (error) {
    console.error(`[mcp-cli] Warning: ${(error as Error).message}; using direct connections`);
    return null;
  }

  const namespace =
    'url' in config
      ? getCredentialIdentity(configPath ?? process.cwd(), serverName, config.url)
      : `${serverName}-${getConfigHash(config)}`;
  const socketPath = getSocketPath(namespace);

  // Check if valid daemon exists
  if (!isDaemonValid(namespace, config)) {
    // Spawn new daemon
    const spawned = await spawnDaemon(serverName, config, namespace, configPath);
    if (!spawned) {
      debug(`[daemon-client] Failed to spawn daemon for ${serverName}`);
      return null;
    }

    // Wait a bit for socket to be ready
    await new Promise((r) => setTimeout(r, 100));
  }

  // Verify socket exists
  if (!existsSync(socketPath)) {
    debug(`[daemon-client] Socket not found after spawn for ${serverName}`);
    return null;
  }

  // Test connection with ping
  try {
    const pingResponse = await sendRequest(socketPath, {
      id: generateRequestId(),
      type: 'ping',
    });

    if (!pingResponse.success) {
      debug(`[daemon-client] Ping failed for ${serverName}`);
      return null;
    }
  } catch (error) {
    debug(`[daemon-client] Connection test failed for ${serverName}: ${(error as Error).message}`);
    return null;
  }

  debug(`[daemon-client] Connected to daemon for ${serverName}`);

  // Return connection interface
  const send = async (request: Omit<DaemonRequest, 'id'>): Promise<unknown> => {
    const response = await sendRequest(
      socketPath,
      { id: generateRequestId(), ...request },
      getTimeoutMs()
    );

    if (!response.success) {
      throw daemonResponseError(response.error);
    }

    return response.data;
  };

  return {
    serverName,
    listTools: () => send({ type: 'listTools' }),
    callTool: (toolName, args) => send({ type: 'callTool', toolName, args }),
    getInstructions: async () => (await send({ type: 'getInstructions' })) as string | undefined,
    listSkills: async () => (await send({ type: 'listSkills' })) as SkillCatalog,
    getSkill: async (uri) => (await send({ type: 'getSkill', uri })) as SkillLookup,
    readSkillFile: async (skill, ref) =>
      (await send({ type: 'readSkillFile', skill, ref })) as SkillFileContent,
    readResource: async (uri) => (await send({ type: 'readResource', uri })) as FileContent[],

    async close(): Promise<void> {
      // Just disconnect, don't tell daemon to close (let it idle timeout)
      debug(`[daemon-client] Disconnecting from ${serverName} daemon`);
    },
  };
}

/**
 * Clean up any orphaned daemon processes and sockets
 * Call this on CLI startup
 */
export async function cleanupOrphanedDaemons(): Promise<void> {
  if (!existsSync(getSocketDir())) {
    return;
  }

  let socketDir: string;
  try {
    // Never trust pid files from a directory another user could have planted
    socketDir = ensureSocketDir();
  } catch {
    return;
  }

  try {
    const files = await Array.fromAsync(new Bun.Glob('*.pid').scan(socketDir));

    for (const file of files) {
      const serverName = file.replace('.pid', '');
      const pidInfo = readPidFile(serverName);

      if (pidInfo && !isProcessRunning(pidInfo.pid)) {
        debug(`[daemon-client] Cleaning up orphaned daemon: ${serverName}`);
        removePidFile(serverName);
        removeSocketFile(serverName);
      }
    }
  } catch {
    // Ignore errors during cleanup scan
  }
}

export async function invalidateDaemon(namespace: string): Promise<void> {
  const pidInfo = readPidFile(namespace);
  if (!pidInfo) return;
  killProcess(pidInfo.pid);
  for (let attempt = 0; attempt < 50 && isProcessRunning(pidInfo.pid); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  if (isProcessRunning(pidInfo.pid)) return;

  // Do not remove files that a replacement daemon created while we waited.
  if (readPidFile(namespace)?.pid === pidInfo.pid) {
    removePidFile(namespace);
    removeSocketFile(namespace);
  }
}
