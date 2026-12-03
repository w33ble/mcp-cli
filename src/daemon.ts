/**
 * MCP-CLI Daemon - Background worker that maintains persistent MCP connections
 *
 * This is spawned as a detached process and manages a Unix socket for IPC.
 * It maintains the MCP server connection and forwards requests from CLI invocations.
 */

import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';

import { type ConnectedClient, callTool, connectToServer, listTools } from './client.js';
import {
  type ServerConfig,
  debug,
  getConfigHash,
  getDaemonTimeoutMs,
  getPidPath,
  ensureSocketDir,
  getSocketPath,
} from './config.js';
import { type MasterKeyHandoff, adoptMasterKey } from './credential-store.js';
import {
  type Skill,
  type SkillVerificationDetails,
  getSkill,
  isSkillVerificationError,
  listSkills,
  readResource,
  readSkillFile,
  toVerificationDetails,
} from './skills.js';

// ============================================================================
// Types
// ============================================================================

export interface DaemonRequest {
  id: string;
  type:
    | 'listTools'
    | 'callTool'
    | 'ping'
    | 'close'
    | 'getInstructions'
    | 'listSkills'
    | 'getSkill'
    | 'readSkillFile'
    | 'readResource';
  toolName?: string;
  args?: Record<string, unknown>;
  uri?: string;
  skill?: Skill;
  ref?: string;
}

export interface DaemonError {
  code: string;
  message: string;
  verification?: SkillVerificationDetails;
}

export interface DaemonResponse {
  id: string;
  success: boolean;
  data?: unknown;
  error?: DaemonError;
}

// ============================================================================
// Socket Framing
// ============================================================================

// Messages are newline-delimited JSON; JSON.stringify never emits a raw newline.

interface MessageSocket {
  write(data: Uint8Array): number;
}

const inbound = new WeakMap<object, Buffer[]>();
const outbound = new WeakMap<object, Buffer>();

/**
 * Buffer a received chunk and return every message it completes
 */
export function readMessages(socket: object, chunk: Buffer): string[] {
  const messages: string[] = [];
  let parts = inbound.get(socket) ?? [];
  let rest = chunk;
  let newline = rest.indexOf(0x0a);

  while (newline !== -1) {
    messages.push(Buffer.concat([...parts, rest.subarray(0, newline)]).toString());
    parts = [];
    rest = rest.subarray(newline + 1);
    newline = rest.indexOf(0x0a);
  }

  if (rest.length > 0) parts.push(rest);
  inbound.set(socket, parts);

  return messages;
}

/**
 * Send a message, queueing whatever the socket can't accept until its next drain
 */
export function writeMessage(socket: MessageSocket, message: DaemonRequest | DaemonResponse): void {
  const data = Buffer.from(`${JSON.stringify(message)}\n`);
  const queued = outbound.get(socket);

  if (queued) {
    outbound.set(socket, Buffer.concat([queued, data]));
    return;
  }

  outbound.set(socket, data);
  flushMessages(socket);
}

/**
 * Continue queued writes; call from the socket's drain handler
 */
export function flushMessages(socket: MessageSocket): void {
  const pending = outbound.get(socket);
  if (!pending) return;

  const written = socket.write(pending);
  if (written < 0 || written === pending.length) {
    outbound.delete(socket);
    return;
  }

  outbound.set(socket, pending.subarray(written));
}

interface PidFileContent {
  pid: number;
  configHash: string;
  startedAt: string;
}

// ============================================================================
// PID File Management
// ============================================================================

/**
 * Write PID file with config hash for stale detection
 */
export function writePidFile(serverName: string, configHash: string): void {
  const pidPath = getPidPath(serverName);

  const content: PidFileContent = {
    pid: process.pid,
    configHash,
    startedAt: new Date().toISOString(),
  };

  writeFileSync(pidPath, JSON.stringify(content), { mode: 0o600 });
}

/**
 * Read PID file content
 */
export function readPidFile(serverName: string): PidFileContent | null {
  const pidPath = getPidPath(serverName);

  if (!existsSync(pidPath)) {
    return null;
  }

  try {
    const content = readFileSync(pidPath, 'utf-8');
    return JSON.parse(content);
  } catch {
    return null;
  }
}

/**
 * Remove PID file
 */
export function removePidFile(serverName: string): void {
  const pidPath = getPidPath(serverName);
  try {
    if (existsSync(pidPath)) {
      unlinkSync(pidPath);
    }
  } catch {
    // Ignore errors during cleanup
  }
}

/**
 * Remove socket file
 */
export function removeSocketFile(serverName: string): void {
  const socketPath = getSocketPath(serverName);
  try {
    if (existsSync(socketPath)) {
      unlinkSync(socketPath);
    }
  } catch {
    // Ignore errors during cleanup
  }
}

/**
 * Check if a process is running
 */
export function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Kill a process by PID
 */
export function killProcess(pid: number): boolean {
  try {
    process.kill(pid, 'SIGTERM');
    return true;
  } catch {
    return false;
  }
}

// ============================================================================
// Daemon Worker
// ============================================================================

/**
 * Main daemon entry point - run as detached background process
 */
export async function runDaemon(
  serverName: string,
  config: ServerConfig,
  namespace = serverName,
  configPath?: string
): Promise<void> {
  const socketPath = getSocketPath(namespace);
  const configHash = getConfigHash(config);
  const timeoutMs = getDaemonTimeoutMs();

  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let mcpClient: ConnectedClient | null = null;
  let server: ReturnType<typeof Bun.listen> | null = null;
  const activeConnections = new Set<unknown>();

  // Cleanup function
  const cleanup = async () => {
    debug(`[daemon:${serverName}] Shutting down...`);

    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }

    // Close all active socket connections
    for (const conn of activeConnections) {
      try {
        (conn as { end: () => void }).end();
      } catch {
        // Ignore
      }
    }
    activeConnections.clear();

    // Close MCP connection
    if (mcpClient) {
      try {
        await mcpClient.close();
      } catch {
        // Ignore
      }
      mcpClient = null;
    }

    // Close socket server
    if (server) {
      try {
        server.stop();
      } catch {
        // Ignore
      }
      server = null;
    }

    // Clean up files
    removeSocketFile(namespace);
    removePidFile(namespace);

    debug(`[daemon:${serverName}] Cleanup complete`);
  };

  // Reset idle timer
  const resetIdleTimer = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
    }
    idleTimer = setTimeout(async () => {
      debug(`[daemon:${serverName}] Idle timeout reached, shutting down`);
      await cleanup();
      process.exit(0);
    }, timeoutMs);
  };

  // Handle signals
  process.on('SIGTERM', async () => {
    await cleanup();
    process.exit(0);
  });

  process.on('SIGINT', async () => {
    await cleanup();
    process.exit(0);
  });

  ensureSocketDir();

  // Remove stale socket if exists
  removeSocketFile(namespace);

  // Write PID file
  writePidFile(namespace, configHash);

  // Connect to MCP server
  try {
    debug(`[daemon:${serverName}] Connecting to MCP server...`);
    mcpClient = await connectToServer(serverName, config, configPath);
    debug(`[daemon:${serverName}] Connected to MCP server`);
  } catch (error) {
    console.error(`[daemon:${serverName}] Failed to connect:`, (error as Error).message);
    await cleanup();
    process.exit(1);
  }

  // Handle incoming request
  const handleRequest = async (message: string): Promise<DaemonResponse> => {
    resetIdleTimer();

    let request: DaemonRequest;
    try {
      request = JSON.parse(message);
    } catch {
      return {
        id: 'unknown',
        success: false,
        error: { code: 'INVALID_REQUEST', message: 'Invalid JSON' },
      };
    }

    debug(`[daemon:${serverName}] Request: ${request.type} (${request.id})`);

    if (!mcpClient) {
      return {
        id: request.id,
        success: false,
        error: { code: 'NOT_CONNECTED', message: 'MCP client not connected' },
      };
    }

    try {
      switch (request.type) {
        case 'ping':
          return { id: request.id, success: true, data: 'pong' };

        case 'listTools': {
          const tools = await listTools(mcpClient.client);
          return { id: request.id, success: true, data: tools };
        }

        case 'callTool': {
          if (!request.toolName) {
            return {
              id: request.id,
              success: false,
              error: { code: 'MISSING_TOOL', message: 'toolName required' },
            };
          }
          const result = await callTool(mcpClient.client, request.toolName, request.args ?? {});
          return { id: request.id, success: true, data: result };
        }

        case 'getInstructions': {
          const instructions = mcpClient.client.getInstructions();
          return { id: request.id, success: true, data: instructions };
        }

        case 'listSkills':
          return { id: request.id, success: true, data: await listSkills(mcpClient.client) };

        case 'getSkill':
        case 'readResource': {
          if (!request.uri) {
            return {
              id: request.id,
              success: false,
              error: { code: 'MISSING_URI', message: 'uri required' },
            };
          }
          const data =
            request.type === 'getSkill'
              ? await getSkill(mcpClient.client, request.uri)
              : await readResource(mcpClient.client, request.uri);
          return { id: request.id, success: true, data };
        }

        case 'readSkillFile': {
          if (!request.skill) {
            return {
              id: request.id,
              success: false,
              error: { code: 'MISSING_SKILL', message: 'skill required' },
            };
          }
          const file = await readSkillFile(mcpClient.client, request.skill, request.ref);
          return { id: request.id, success: true, data: file };
        }

        case 'close':
          // Graceful shutdown requested
          setTimeout(async () => {
            await cleanup();
            process.exit(0);
          }, 100);
          return { id: request.id, success: true, data: 'closing' };

        default:
          return {
            id: request.id,
            success: false,
            error: {
              code: 'UNKNOWN_TYPE',
              message: `Unknown request type: ${request.type}`,
            },
          };
      }
    } catch (error) {
      const err = error as Error;
      if (isSkillVerificationError(error)) {
        return {
          id: request.id,
          success: false,
          error: {
            code: 'SKILL_VERIFICATION_FAILED',
            message: err.message,
            verification: toVerificationDetails(error),
          },
        };
      }
      return {
        id: request.id,
        success: false,
        error: {
          code: String((err as Error & { code?: unknown }).code ?? 'EXECUTION_ERROR'),
          message: err.message,
        },
      };
    }
  };

  // Start Unix socket server
  try {
    server = Bun.listen({
      unix: socketPath,
      socket: {
        open(socket) {
          activeConnections.add(socket);
          debug(`[daemon:${serverName}] Client connected`);
        },
        async data(socket, data) {
          for (const message of readMessages(socket, data)) {
            writeMessage(socket, await handleRequest(message));
          }
        },
        drain(socket) {
          flushMessages(socket);
        },
        close(socket) {
          activeConnections.delete(socket);
          debug(`[daemon:${serverName}] Client disconnected`);
        },
        error(socket, error) {
          debug(`[daemon:${serverName}] Socket error: ${error.message}`);
          activeConnections.delete(socket);
        },
      },
    });

    debug(`[daemon:${serverName}] Listening on ${socketPath}`);

    // Start idle timer
    resetIdleTimer();

    // Signal readiness by writing to stdout (parent will read this)
    console.log('DAEMON_READY');
  } catch (error) {
    console.error(
      `[daemon:${serverName}] Failed to start socket server:`,
      (error as Error).message
    );
    await cleanup();
    process.exit(1);
  }
}

// ============================================================================
// Entry point: `--daemon <serverName> [namespace] [configPath]`, DaemonPayload JSON on stdin
// ============================================================================

/** What the parent CLI sends a new daemon on stdin. */
export interface DaemonPayload {
  config: ServerConfig;
  /** HTTP servers with stored OAuth credentials: the key that decrypts them. */
  masterKey?: MasterKeyHandoff;
}

export async function runDaemonFromArgs(args: string[]): Promise<void> {
  const [serverName, namespace, configPath] = args;

  if (!serverName) {
    console.error('Usage: --daemon <serverName> [namespace] [configPath] < payloadJson');
    process.exit(1);
  }

  let payload: DaemonPayload;
  try {
    payload = JSON.parse(await Bun.stdin.text());
  } catch {
    console.error('Invalid daemon payload JSON on stdin');
    process.exit(1);
  }

  if (payload.masterKey) adoptMasterKey(payload.masterKey);
  await runDaemon(serverName, payload.config, namespace, configPath);
}

// Source runs spawn this file directly; compiled binaries route `--daemon` through src/index.ts
if (import.meta.main && process.argv[2] === '--daemon') {
  runDaemonFromArgs(process.argv.slice(3)).catch((error) => {
    console.error('Daemon failed:', error);
    process.exit(1);
  });
}
