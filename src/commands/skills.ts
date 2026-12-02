/**
 * Skills commands - list and read the skills a server publishes through the
 * MCP Skills extension (SEP-2640), plus unverified raw resource reads
 */

import {
  type McpConnection,
  debug,
  getConcurrencyLimit,
  getConnection,
  safeClose,
} from '../client.js';
import { processWithConcurrency } from '../concurrency.js';
import {
  type McpServersConfig,
  type ServerConfig,
  getServerConfig,
  listServerNames,
  loadConfig,
} from '../config.js';
import {
  type CliError,
  ErrorCode,
  ambiguousSkillError,
  formatCliError,
  resourceReadError,
  serverConnectionError,
  skillNotFoundError,
  skillVerificationError,
  skillsListError,
  skillsNotSupportedError,
} from '../errors.js';
import { formatSkillList } from '../output.js';
import {
  type FileContent,
  type Skill,
  type SkillCatalog,
  type SkillLookup,
  isSkillVerificationError,
} from '../skills.js';

export interface SkillsOptions {
  server?: string;
  configPath?: string;
}

export interface SkillOptions {
  server: string;
  /** Skill name or SKILL.md URI */
  skill: string;
  /** Path relative to the skill root; defaults to SKILL.md */
  file?: string;
  configPath?: string;
}

export interface ReadOptions {
  server: string;
  uri: string;
  configPath?: string;
}

/** JSON-RPC invalid params: what skills/get returns for an unknown URI */
const INVALID_PARAMS = -32602;

/** A CLI-level failure decided while the connection is open */
class CommandError extends Error {
  constructor(readonly cliError: CliError) {
    super(cliError.message);
  }
}

function exitWith(error: CliError): never {
  console.error(formatCliError(error));
  process.exit(error.code);
}

function errorCode(error: unknown): unknown {
  return error instanceof Error && 'code' in error ? error.code : undefined;
}

function isAuthError(error: unknown): boolean {
  return errorCode(error) === ErrorCode.AUTH_ERROR;
}

async function loadConfigOrExit(configPath?: string): Promise<McpServersConfig> {
  try {
    return await loadConfig(configPath);
  } catch (error) {
    console.error((error as Error).message);
    process.exit(ErrorCode.CLIENT_ERROR);
  }
}

/**
 * Run one operation against a server, closing the connection before exiting on failure
 */
async function withServer<T>(
  serverName: string,
  configPath: string | undefined,
  operation: (connection: McpConnection) => Promise<T>,
  onError: (cause: string) => CliError
): Promise<T> {
  const config = await loadConfigOrExit(configPath);

  let serverConfig: ServerConfig;
  try {
    serverConfig = getServerConfig(config, serverName);
  } catch (error) {
    console.error((error as Error).message);
    process.exit(ErrorCode.CLIENT_ERROR);
  }

  let connection: McpConnection;
  try {
    connection = await getConnection(serverName, serverConfig, config.configPath);
  } catch (error) {
    if (isAuthError(error)) {
      console.error((error as Error).message);
      process.exit(ErrorCode.AUTH_ERROR);
    }
    exitWith(serverConnectionError(serverName, (error as Error).message));
  }

  let failure: unknown;
  try {
    return await operation(connection);
  } catch (error) {
    failure = error;
  } finally {
    await safeClose(connection.close);
  }

  if (failure instanceof CommandError) exitWith(failure.cliError);
  if (isSkillVerificationError(failure)) {
    exitWith(skillVerificationError(serverName, failure.message));
  }
  if (isAuthError(failure)) {
    console.error((failure as Error).message);
    process.exit(ErrorCode.AUTH_ERROR);
  }
  exitWith(onError((failure as Error).message));
}

function warnInvalidEntries(serverName: string, catalog: SkillCatalog): void {
  for (const entry of catalog.invalid) {
    console.error(
      `Warning: ${serverName}: skipped invalid skill entry ${entry.uri ?? `#${entry.index}`}: ${entry.reason}`
    );
  }
}

function writeContent(content: FileContent): void {
  if (content.text !== undefined) {
    process.stdout.write(content.text);
  } else if (content.blob !== undefined) {
    process.stdout.write(Buffer.from(content.blob, 'base64'));
  }
}

/**
 * Resolve a skill name (via the listing) or SKILL.md URI (via skills/get, listed or not)
 */
async function resolveSkill(
  connection: McpConnection,
  serverName: string,
  ref: string
): Promise<Skill> {
  if (ref.includes('://')) {
    let lookup: SkillLookup;
    try {
      lookup = await connection.getSkill(ref);
    } catch (error) {
      if (errorCode(error) === INVALID_PARAMS) {
        throw new CommandError(skillNotFoundError(ref, serverName, []));
      }
      throw error;
    }

    if (!lookup.supported) throw new CommandError(skillsNotSupportedError(serverName));
    return lookup.skill;
  }

  const catalog = await connection.listSkills();
  if (!catalog.supported) throw new CommandError(skillsNotSupportedError(serverName));
  warnInvalidEntries(serverName, catalog);

  const matches = catalog.skills.filter((skill) => skill.frontmatter.name === ref);
  if (matches.length > 1) {
    throw new CommandError(
      ambiguousSkillError(
        ref,
        serverName,
        matches.map((skill) => skill.uri)
      )
    );
  }

  const [skill] = matches;
  if (!skill) {
    const names = catalog.skills.map((entry) => entry.frontmatter.name);
    throw new CommandError(skillNotFoundError(ref, serverName, [...new Set(names)]));
  }
  return skill;
}

/**
 * `skills [server]`: list skills from one server, or from every server that advertises them
 */
export async function skillsCommand(options: SkillsOptions): Promise<void> {
  if (options.server) {
    const serverName = options.server;
    const catalog = await withServer(
      serverName,
      options.configPath,
      (connection) => connection.listSkills(),
      (cause) => skillsListError(serverName, cause)
    );

    if (!catalog.supported) {
      console.log(`Server "${serverName}" does not advertise the skills extension`);
      return;
    }

    warnInvalidEntries(serverName, catalog);
    console.log(formatSkillList([{ name: serverName, skills: catalog.skills }], true));
    return;
  }

  const config = await loadConfigOrExit(options.configPath);
  const serverNames = listServerNames(config);

  const results = await processWithConcurrency(
    serverNames,
    async (name) => {
      let connection: McpConnection | undefined;
      try {
        connection = await getConnection(name, getServerConfig(config, name), config.configPath);
        return { name, catalog: await connection.listSkills() };
      } catch (error) {
        debug(`${name}: skills listing failed - ${(error as Error).message}`);
        return { name, error: error as Error };
      } finally {
        if (connection) await safeClose(connection.close);
      }
    },
    getConcurrencyLimit()
  );
  results.sort((a, b) => a.name.localeCompare(b.name));

  const servers: Array<{ name: string; skills: Skill[] }> = [];
  for (const result of results) {
    if (result.error) {
      const hint = isAuthError(result.error)
        ? `run 'mcp-cli auth login ${result.name}'`
        : result.error.message;
      console.error(`Warning: ${result.name}: skills unavailable (${hint})`);
      continue;
    }
    if (!result.catalog?.supported) continue;

    warnInvalidEntries(result.name, result.catalog);
    servers.push({ name: result.name, skills: result.catalog.skills });
  }

  if (servers.length === 0) {
    console.log('No servers advertise the skills extension');
    return;
  }

  console.log(formatSkillList(servers, false));
}

/**
 * `skill <server> <name|uri> [file]`: print one verified skill file
 */
export async function skillCommand(options: SkillOptions): Promise<void> {
  const { server: serverName, skill: ref, file: path } = options;

  const file = await withServer(
    serverName,
    options.configPath,
    async (connection) => {
      const skill = await resolveSkill(connection, serverName, ref);
      return connection.readSkillFile(skill, path);
    },
    (cause) => resourceReadError(serverName, path ? `${ref} ${path}` : ref, cause)
  );

  if (!file.verified) {
    console.error(`Warning: ${file.uri} belongs to a dynamic skill; its content is unverified`);
  }
  writeContent(file);
}

/**
 * `read <server> <uri>`: raw resources/read, unverified
 */
export async function readCommand(options: ReadOptions): Promise<void> {
  const { server: serverName, uri } = options;

  const contents = await withServer(
    serverName,
    options.configPath,
    (connection) => connection.readResource(uri),
    (cause) => resourceReadError(serverName, uri, cause)
  );

  for (const content of contents) {
    writeContent(content);
  }
}
