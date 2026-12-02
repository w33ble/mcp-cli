/**
 * Minimal stdio MCP server implementing the SEP-2640 skills extension.
 * `--no-skills` drops the extension but keeps a plain `note://hello` resource.
 */

import { FILES, HIDDEN_SKILL, LISTED_SKILLS, PLAIN_NOTE, type Skill } from './skills-data';

const SKILLS_EXTENSION = 'io.modelcontextprotocol/skills';
const PAGE_SIZE = 2;
const withSkills = !process.argv.includes('--no-skills');

function send(message: unknown): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...(message as object) })}\n`);
}

function reply(id: unknown, result: unknown): void {
  send({ id, result });
}

function fail(id: unknown, code: number, message: string): void {
  send({ id, error: { code, message } });
}

const cacheHints = { ttlMs: 0, cacheScope: 'public' };

function listSkills(id: unknown, cursor: unknown): void {
  let start = 0;
  if (cursor !== undefined) {
    const match = typeof cursor === 'string' ? /^page-(\d+)$/.exec(cursor) : null;
    if (!match) return fail(id, -32602, `Invalid cursor: ${String(cursor)}`);
    start = Number(match[1]) * PAGE_SIZE;
  }
  const end = start + PAGE_SIZE;
  const result: { skills: Skill[]; nextCursor?: string } = {
    skills: LISTED_SKILLS.slice(start, end),
  };
  if (end < LISTED_SKILLS.length) result.nextCursor = `page-${end / PAGE_SIZE}`;
  reply(id, { ...result, ...cacheHints });
}

function getSkill(id: unknown, uri: unknown): void {
  const skill = [...LISTED_SKILLS, HIDDEN_SKILL].find((s) => s.uri === uri);
  if (!skill) return fail(id, -32602, `Unknown skill: ${String(uri)}`);
  reply(id, { skill, ...cacheHints });
}

function readResource(id: unknown, uri: unknown): void {
  const text =
    typeof uri === 'string'
      ? uri === 'note://hello'
        ? PLAIN_NOTE
        : withSkills
          ? FILES[uri]
          : undefined
      : undefined;
  if (text === undefined) return fail(id, -32002, `Resource not found: ${String(uri)}`);
  reply(id, { contents: [{ uri, mimeType: 'text/markdown', text }] });
}

function handle(message: { id: unknown; method: string; params?: Record<string, unknown> }): void {
  const { id, method, params } = message;
  switch (method) {
    case 'initialize':
      reply(id, {
        protocolVersion: params?.protocolVersion,
        capabilities: {
          tools: {},
          resources: {},
          ...(withSkills ? { extensions: { [SKILLS_EXTENSION]: {} } } : {}),
        },
        serverInfo: { name: 'skills-fixture', version: '1.0.0' },
      });
      break;
    case 'ping':
      reply(id, {});
      break;
    case 'tools/list':
      reply(id, {
        tools: [
          {
            name: 'noop',
            description: 'Does nothing',
            inputSchema: { type: 'object', properties: {} },
          },
        ],
      });
      break;
    case 'resources/list':
      reply(id, { resources: [] });
      break;
    case 'resources/read':
      readResource(id, params?.uri);
      break;
    case 'skills/list':
      if (withSkills) listSkills(id, params?.cursor);
      else fail(id, -32601, 'Method not found');
      break;
    case 'skills/get':
      if (withSkills) getSkill(id, params?.uri);
      else fail(id, -32601, 'Method not found');
      break;
    default:
      fail(id, -32601, 'Method not found');
  }
}

let buffered = '';
for await (const chunk of Bun.stdin.stream().pipeThrough(new TextDecoderStream())) {
  buffered += chunk;
  const lines = buffered.split('\n');
  buffered = lines.pop() ?? '';

  for (const line of lines) {
    if (!line.trim()) continue;
    const message = JSON.parse(line);
    if (message.id === undefined) continue;
    handle(message);
  }
}
