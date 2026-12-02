/**
 * List command - List all servers and their tools
 */

import {
  type McpConnection,
  type ToolInfo,
  debug,
  getConcurrencyLimit,
  getConnection,
  safeClose,
} from '../client.js';
import { processWithConcurrency } from '../concurrency.js';
import { type McpServersConfig, getServerConfig, listServerNames, loadConfig } from '../config.js';
import { ErrorCode } from '../errors.js';
import { formatServerList } from '../output.js';

export interface ListOptions {
  withDescriptions: boolean;
  configPath?: string;
}

interface ServerWithTools {
  name: string;
  tools: ToolInfo[];
  instructions?: string;
  /** Set only for servers that advertise the skills extension */
  skillCount?: number;
  error?: string;
  errorCode?: ErrorCode;
}

/**
 * Fetch tools from a single server (uses daemon if enabled)
 */
async function fetchServerTools(
  serverName: string,
  config: McpServersConfig
): Promise<ServerWithTools> {
  let connection: McpConnection | null = null;
  try {
    const serverConfig = getServerConfig(config, serverName);
    connection = await getConnection(serverName, serverConfig, config.configPath);

    const tools = await connection.listTools();
    const instructions = await connection.getInstructions();
    const skillCount = await countSkills(serverName, connection);
    debug(`${serverName}: loaded ${tools.length} tools`);
    return { name: serverName, tools, instructions, skillCount };
  } catch (error) {
    const errorMsg = (error as Error).message;
    debug(`${serverName}: connection failed - ${errorMsg}`);
    return {
      name: serverName,
      tools: [],
      error: errorMsg,
      errorCode: (error as { code?: ErrorCode }).code,
    };
  } finally {
    if (connection) {
      await safeClose(connection.close);
    }
  }
}

/**
 * Listed skill count; metadata only, no skill content is fetched
 */
async function countSkills(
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
 * Execute the list command
 */
export async function listCommand(options: ListOptions): Promise<void> {
  let config: McpServersConfig;

  try {
    config = await loadConfig(options.configPath);
  } catch (error) {
    console.error((error as Error).message);
    process.exit(ErrorCode.CLIENT_ERROR);
  }

  const serverNames = listServerNames(config);

  if (serverNames.length === 0) {
    console.error('Warning: No enabled servers configured. Add servers to mcp_servers.json');
    return;
  }

  const concurrencyLimit = getConcurrencyLimit();
  debug(`Processing ${serverNames.length} servers with concurrency ${concurrencyLimit}`);

  // Process servers in parallel with concurrency limit
  const servers = await processWithConcurrency(
    serverNames,
    (name) => fetchServerTools(name, config),
    concurrencyLimit
  );

  // Sort by name to ensure consistent output order
  servers.sort((a, b) => a.name.localeCompare(b.name));

  // Convert errors to tool-like display for human output
  const displayServers = servers.map((s) => ({
    name: s.name,
    instructions: s.instructions,
    skillCount: s.skillCount,
    tools: s.error
      ? [
          {
            name:
              s.errorCode === ErrorCode.AUTH_ERROR
                ? `<auth required: run 'mcp-cli auth login ${s.name}'>`
                : `<error: ${s.error}>`,
            description: undefined,
            inputSchema: {},
          },
        ]
      : s.tools,
  }));

  // Human-readable output
  console.log(formatServerList(displayServers, options.withDescriptions));
}
