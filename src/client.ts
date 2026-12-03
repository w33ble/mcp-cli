/**
 * MCP Client - Connection management for MCP servers
 */

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { FetchLike, Tool } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

import {
  type HttpServerConfig,
  type ServerConfig,
  type StdioServerConfig,
  debug,
  filterTools,
  getConcurrencyLimit,
  getMaxRetries,
  getRetryDelayMs,
  getTimeoutMs,
  isDaemonEnabled,
  isHttpServer,
  isToolAllowed,
} from './config.js';
import {
  DaemonRequestUnsupportedError,
  cleanupOrphanedDaemons,
  getDaemonConnection,
} from './daemon-client.js';
import {
  createNonInteractiveOAuthProvider,
  normalizeMissingOAuthCredentialsError,
} from './oauth.js';
import { withServerName } from './sdk-warnings.js';
import {
  type FileContent,
  type Skill,
  type SkillCatalog,
  type SkillFileContent,
  type SkillLookup,
  getSkill,
  listSkills,
  readResource,
  readSkillFile,
} from './skills.js';
import { VERSION } from './version.js';

// Re-export config utilities for convenience
export { debug, getTimeoutMs, getConcurrencyLimit };

export interface ConnectedClient {
  client: Client;
  close: () => Promise<void>;
}

/**
 * Unified connection interface that works with both daemon and direct connections
 */
export interface McpConnection {
  listTools: () => Promise<ToolInfo[]>;
  callTool: (toolName: string, args: Record<string, unknown>) => Promise<unknown>;
  getInstructions: () => Promise<string | undefined>;
  listSkills: () => Promise<SkillCatalog>;
  getSkill: (uri: string) => Promise<SkillLookup>;
  readSkillFile: (skill: Skill, ref?: string) => Promise<SkillFileContent>;
  readResource: (uri: string) => Promise<FileContent[]>;
  close: () => Promise<void>;
  isDaemon: boolean;
}

export interface ServerInfo {
  name: string;
  version?: string;
  protocolVersion?: string;
}

export interface ToolInfo {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

/**
 * Retry configuration
 */
interface RetryConfig {
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
  totalBudgetMs: number;
}

/**
 * Get retry config respecting MCP_TIMEOUT budget
 */
function getRetryConfig(): RetryConfig {
  const totalBudgetMs = getTimeoutMs();
  const maxRetries = getMaxRetries();
  const baseDelayMs = getRetryDelayMs();

  // Reserve at least 5s for the final attempt
  const retryBudgetMs = Math.max(0, totalBudgetMs - 5000);

  return {
    maxRetries,
    baseDelayMs,
    maxDelayMs: Math.min(10000, retryBudgetMs / 2),
    totalBudgetMs,
  };
}

/**
 * Check if an error is transient and worth retrying
 * Uses error codes when available, falls back to message matching
 */
export function isTransientError(error: Error): boolean {
  // Check error code first (more reliable than message matching)
  const nodeError = error as NodeJS.ErrnoException;
  if (nodeError.code) {
    const transientCodes = [
      'ECONNREFUSED',
      'ECONNRESET',
      'ETIMEDOUT',
      'ENOTFOUND',
      'EPIPE',
      'ENETUNREACH',
      'EHOSTUNREACH',
      'EAI_AGAIN',
    ];
    if (transientCodes.includes(nodeError.code)) {
      return true;
    }
  }

  // Fallback to message matching for errors without codes
  const message = error.message;

  // HTTP transient errors - require status code at start or with HTTP context
  // Pattern: "502", "502 Bad Gateway", "HTTP 502", "status 502", "status code 502"
  if (/^(502|503|504|429)\b/.test(message)) return true;
  if (/\b(http|status(\s+code)?)\s*(502|503|504|429)\b/i.test(message)) return true;
  if (
    /\b(502|503|504|429)\s+(bad gateway|service unavailable|gateway timeout|too many requests)/i.test(
      message
    )
  )
    return true;

  // Generic network terms - more specific patterns
  if (/network\s*(error|fail|unavailable|timeout)/i.test(message)) return true;
  if (/connection\s*(reset|refused|timeout)/i.test(message)) return true;
  if (/\btimeout\b/i.test(message)) return true;

  return false;
}

/**
 * Calculate delay with exponential backoff and jitter
 */
function calculateDelay(attempt: number, config: RetryConfig): number {
  const exponentialDelay = config.baseDelayMs * 2 ** attempt;
  const cappedDelay = Math.min(exponentialDelay, config.maxDelayMs);
  // Add jitter (±25%)
  const jitter = cappedDelay * 0.25 * (Math.random() * 2 - 1);
  return Math.round(cappedDelay + jitter);
}

/**
 * Sleep for specified milliseconds
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Execute a function with retry logic for transient failures
 * Respects overall timeout budget from MCP_TIMEOUT
 */
async function withRetry<T>(
  fn: () => Promise<T>,
  operationName: string,
  config: RetryConfig = getRetryConfig()
): Promise<T> {
  let lastError: Error | undefined;
  const startTime = Date.now();

  for (let attempt = 0; attempt <= config.maxRetries; attempt++) {
    // Check if we've exceeded the total timeout budget
    const elapsed = Date.now() - startTime;
    if (elapsed >= config.totalBudgetMs) {
      debug(`${operationName}: timeout budget exhausted after ${elapsed}ms`);
      break;
    }

    try {
      return await fn();
    } catch (error) {
      lastError = error as Error;

      const remainingBudget = config.totalBudgetMs - (Date.now() - startTime);
      const shouldRetry =
        attempt < config.maxRetries && isTransientError(lastError) && remainingBudget > 1000; // At least 1s remaining

      if (shouldRetry) {
        const delay = Math.min(calculateDelay(attempt, config), remainingBudget - 1000);
        debug(
          `${operationName} failed (attempt ${attempt + 1}/${config.maxRetries + 1}): ${lastError.message}. Retrying in ${delay}ms...`
        );
        await sleep(delay);
      } else {
        throw lastError;
      }
    }
  }

  throw lastError;
}

/**
 * Safely close a connection, logging but not throwing on error
 */
export async function safeClose(close: () => Promise<void>): Promise<void> {
  try {
    await close();
  } catch (err) {
    debug(`Failed to close connection: ${(err as Error).message}`);
  }
}

/**
 * Listed skill count, or undefined when the server doesn't advertise skills;
 * metadata only, no skill content is fetched
 */
export async function countSkills(
  serverName: string,
  connection: McpConnection
): Promise<number | undefined> {
  try {
    const catalog = await connection.listSkills();
    return catalog.supported ? catalog.skills.length : undefined;
  } catch (error) {
    debug(`${serverName}: skills/list failed - ${(error as Error).message}`);
    return undefined;
  }
}

/**
 * Connect to an MCP server with retry logic
 * Captures stderr from stdio servers to include in error messages
 */
export async function connectToServer(
  serverName: string,
  config: ServerConfig,
  configPath?: string
): Promise<ConnectedClient> {
  // Collect stderr for better error messages
  const stderrChunks: string[] = [];

  return withRetry(async () => {
    const client = new Client(
      {
        name: 'mcp-cli',
        version: VERSION,
      },
      {
        capabilities: {},
      }
    );

    let transport: StdioClientTransport | StreamableHTTPClientTransport;
    let hasOAuthClient = true;
    let hasAuthorizationHeader = false;

    if (isHttpServer(config)) {
      const httpTransport = await createHttpTransport(serverName, config, configPath);
      transport = httpTransport.transport;
      hasOAuthClient = httpTransport.hasOAuthClient;
      hasAuthorizationHeader = Object.keys(config.headers ?? {}).some(
        (name) => name.toLowerCase() === 'authorization'
      );
    } else {
      transport = createStdioTransport(config);

      // Capture stderr for debugging - attach BEFORE connect
      // Always stream stderr immediately so auth prompts are visible
      const stderrStream = transport.stderr;
      if (stderrStream) {
        stderrStream.on('data', (chunk: Buffer) => {
          const text = chunk.toString();
          stderrChunks.push(text);
          // Always stream stderr immediately so users can see auth prompts
          process.stderr.write(`[${serverName}] ${text}`);
        });
      }
    }

    try {
      await client.connect(transport);
    } catch (error) {
      // Enhance error with captured stderr
      const stderrOutput = stderrChunks.join('').trim();
      if (stderrOutput) {
        const err = error as Error;
        err.message = `${err.message}\n\nServer stderr:\n${stderrOutput}`;
      }
      if (isHttpServer(config)) {
        throw normalizeMissingOAuthCredentialsError(
          error,
          serverName,
          hasOAuthClient,
          hasAuthorizationHeader
        );
      }
      throw error;
    }

    // For successful connections, forward stderr to console
    if (!isHttpServer(config)) {
      const stderrStream = (transport as StdioClientTransport).stderr;
      if (stderrStream) {
        stderrStream.on('data', (chunk: Buffer) => {
          process.stderr.write(chunk);
        });
      }
    }

    return {
      client,
      close: async () => {
        await client.close();
      },
    };
  }, `connect to ${serverName}`);
}

/**
 * Create HTTP transport for remote servers
 */
export function createConfiguredFetch(
  resourceUrl: URL,
  headers: Record<string, string> | undefined
): FetchLike {
  return async (input, init) => {
    let requestUrl = new URL(input);
    for (let redirects = 0; redirects < 20; redirects++) {
      const requestHeaders = new Headers(init?.headers);
      if (
        requestUrl.origin === resourceUrl.origin &&
        requestUrl.pathname === resourceUrl.pathname
      ) {
        for (const [name, value] of Object.entries(headers ?? {})) {
          if (!requestHeaders.has(name)) requestHeaders.set(name, value);
        }
      }

      const response = await fetch(requestUrl, {
        ...init,
        headers: requestHeaders,
        redirect: 'manual',
      });
      const location = response.headers.get('location');
      if (response.status < 300 || response.status > 399 || !location) {
        return response;
      }
      requestUrl = new URL(location, requestUrl);
    }
    throw new Error('Too many redirects');
  };
}

/** Every SDK auth flow (initial connect or a 401 mid-session) starts inside start() or send(). */
class NamedHttpTransport extends StreamableHTTPClientTransport {
  constructor(
    private readonly serverName: string,
    ...args: ConstructorParameters<typeof StreamableHTTPClientTransport>
  ) {
    super(...args);
  }

  override start(): Promise<void> {
    return withServerName(this.serverName, () => super.start());
  }

  override send(...args: Parameters<StreamableHTTPClientTransport['send']>): Promise<void> {
    return withServerName(this.serverName, () => super.send(...args));
  }
}

async function createHttpTransport(
  serverName: string,
  config: HttpServerConfig,
  configPath?: string
): Promise<{
  transport: StreamableHTTPClientTransport;
  hasOAuthClient: boolean;
}> {
  const url = new URL(config.url);
  const authProvider = await createNonInteractiveOAuthProvider(serverName, config, configPath);

  return {
    transport: new NamedHttpTransport(serverName, url, {
      fetch: createConfiguredFetch(url, config.headers),
      authProvider,
    }),
    hasOAuthClient: authProvider !== undefined,
  };
}

/**
 * Create stdio transport for local servers
 * Uses stderr: 'pipe' to capture server output for debugging
 */
function createStdioTransport(config: StdioServerConfig): StdioClientTransport {
  // Merge process.env with config.env, filtering out undefined values
  const mergedEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) {
      mergedEnv[key] = value;
    }
  }
  if (config.env) {
    Object.assign(mergedEnv, config.env);
  }

  return new StdioClientTransport({
    command: config.command,
    args: config.args,
    env: mergedEnv,
    cwd: config.cwd,
    stderr: 'pipe', // Capture stderr for better error messages
  });
}

/**
 * List all tools from a connected client with retry logic
 */
export async function listTools(client: Client): Promise<ToolInfo[]> {
  return withRetry(async () => {
    const result = await client.listTools();
    return result.tools.map((tool: Tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema as Record<string, unknown>,
    }));
  }, 'list tools');
}

/**
 * Get a specific tool by name
 */
export async function getTool(client: Client, toolName: string): Promise<ToolInfo | undefined> {
  const tools = await listTools(client);
  return tools.find((t) => t.name === toolName);
}

/**
 * Call a tool with arguments and retry logic
 */
export async function callTool(
  client: Client,
  toolName: string,
  args: Record<string, unknown>
): Promise<unknown> {
  return withRetry(async () => {
    const result = await client.callTool(
      {
        name: toolName,
        arguments: args,
      },
      { timeout: getTimeoutMs() }
    );
    return result;
  }, `call tool ${toolName}`);
}

// ============================================================================
// Unified Connection Interface (Daemon + Direct)
// ============================================================================

/**
 * Get a unified connection to an MCP server
 *
 * If daemon mode is enabled (default), tries to use a cached daemon connection.
 * Falls back to direct connection if daemon fails or is disabled.
 *
 * @param serverName - Name of the server from config
 * @param config - Server configuration
 * @returns McpConnection with listTools, callTool, and close methods
 */
export async function getConnection(
  serverName: string,
  config: ServerConfig,
  configPath?: string
): Promise<McpConnection> {
  // Clean up any orphaned daemons on first call
  await cleanupOrphanedDaemons();

  // Try daemon connection if enabled
  if (isDaemonEnabled()) {
    try {
      const daemonConn = await getDaemonConnection(serverName, config, configPath);
      if (daemonConn) {
        debug(`Using daemon connection for ${serverName}`);

        // A daemon from an older build rejects newer request types; serve those directly
        let direct: Promise<ConnectedClient> | undefined;
        const viaDaemon = async <T>(
          fromDaemon: () => Promise<T>,
          fromClient: (client: Client) => Promise<T>
        ): Promise<T> => {
          try {
            return await fromDaemon();
          } catch (error) {
            if (!(error instanceof DaemonRequestUnsupportedError)) throw error;
            debug(`Daemon for ${serverName} is outdated (${error.message}), using direct`);
            direct ??= connectToServer(serverName, config, configPath);
            return fromClient((await direct).client);
          }
        };

        return {
          async listTools(): Promise<ToolInfo[]> {
            const data = await daemonConn.listTools();
            const tools = data as ToolInfo[];
            // Apply tool filtering from config
            return filterTools(tools, config);
          },
          async callTool(toolName: string, args: Record<string, unknown>): Promise<unknown> {
            // Check if tool is allowed before calling
            if (!isToolAllowed(toolName, config)) {
              throw new Error(`Tool "${toolName}" is disabled by configuration`);
            }
            return daemonConn.callTool(toolName, args);
          },
          async getInstructions(): Promise<string | undefined> {
            return daemonConn.getInstructions();
          },
          listSkills: () => viaDaemon(() => daemonConn.listSkills(), listSkills),
          getSkill: (uri) =>
            viaDaemon(
              () => daemonConn.getSkill(uri),
              (client) => getSkill(client, uri)
            ),
          readSkillFile: (skill, ref) =>
            viaDaemon(
              () => daemonConn.readSkillFile(skill, ref),
              (client) => readSkillFile(client, skill, ref)
            ),
          readResource: (uri) =>
            viaDaemon(
              () => daemonConn.readResource(uri),
              (client) => readResource(client, uri)
            ),
          async close(): Promise<void> {
            await daemonConn.close();
            await direct?.then(
              (connected) => safeClose(connected.close),
              () => undefined
            );
          },
          isDaemon: true,
        };
      }
    } catch (err) {
      debug(
        `Daemon connection failed for ${serverName}: ${(err as Error).message}, falling back to direct`
      );
    }
  }

  // Fall back to direct connection
  debug(`Using direct connection for ${serverName}`);
  const { client, close } = await connectToServer(serverName, config, configPath);

  return {
    async listTools(): Promise<ToolInfo[]> {
      const tools = await listTools(client);
      // Apply tool filtering from config
      return filterTools(tools, config);
    },
    async callTool(toolName: string, args: Record<string, unknown>): Promise<unknown> {
      // Check if tool is allowed before calling
      if (!isToolAllowed(toolName, config)) {
        throw new Error(`Tool "${toolName}" is disabled by configuration`);
      }
      return callTool(client, toolName, args);
    },
    async getInstructions(): Promise<string | undefined> {
      return client.getInstructions();
    },
    listSkills: () => listSkills(client),
    getSkill: (uri) => getSkill(client, uri),
    readSkillFile: (skill, ref) => readSkillFile(client, skill, ref),
    readResource: (uri) => readResource(client, uri),
    async close(): Promise<void> {
      await close();
    },
    isDaemon: false,
  };
}
