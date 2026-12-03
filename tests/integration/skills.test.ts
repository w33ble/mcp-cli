/**
 * Integration tests for MCP-served skills (SEP-2640) against a stdio fixture server.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { $ } from 'bun';

import {
  ALPHA_GUIDE,
  ALPHA_MD,
  ALPHA_SECRET,
  ALPHA_URI,
  BAD_DIGEST_URI,
  DUPE_ONE_URI,
  DUPE_TWO_URI,
  DYNAMIC_MD,
  DYNAMIC_URI,
  HIDDEN_MD,
  HIDDEN_URI,
  PLAIN_NOTE,
} from '../fixtures/skills-data';

const cliPath = join(import.meta.dir, '..', '..', 'src', 'index.ts');
const serverPath = join(import.meta.dir, '..', 'fixtures', 'skills-server.ts');

interface RunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

function expectDaemon(result: RunResult, daemon: boolean): void {
  if (daemon) expect(result.stderr).toContain('Using daemon connection');
}

describe('skills', () => {
  let tempDir: string;
  let configPath: string;

  async function run(args: string[], daemon = false): Promise<RunResult> {
    const env: Record<string, string | undefined> = { ...process.env };
    if (daemon) {
      delete env.MCP_NO_DAEMON;
      env.MCP_DEBUG = '1';
    } else {
      env.MCP_NO_DAEMON = '1';
    }
    const result = await $`bun run ${cliPath} -c ${configPath} ${args}`.env(env).nothrow().quiet();
    return {
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
      exitCode: result.exitCode,
    };
  }

  beforeAll(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'mcp-cli-skills-'));
    configPath = join(tempDir, 'mcp_servers.json');
    await writeFile(
      configPath,
      JSON.stringify({
        mcpServers: {
          skills: { command: 'bun', args: [serverPath] },
          plain: { command: 'bun', args: [serverPath, '--no-skills'] },
        },
      })
    );
  });

  afterAll(async () => {
    await $`pkill -f ${configPath}`.nothrow().quiet();
    await rm(tempDir, { recursive: true, force: true });
  });

  for (const daemon of [false, true]) {
    const label = daemon ? 'daemon' : 'no daemon';

    describe(`representative cases (${label})`, () => {
      test('lists skills across all pages', async () => {
        const result = await run(['skills'], daemon);
        expectDaemon(result, daemon);
        expect(result.exitCode).toBe(0);
        for (const name of ['alpha', 'bad-digest', 'bad-frontmatter', 'dupe', 'dynamic-skill']) {
          expect(result.stdout).toContain(`• ${name} - `);
        }
        expect(result.stdout).toContain(DUPE_ONE_URI);
        expect(result.stdout).toContain(DUPE_TWO_URI);
        expect(result.stdout).toContain(DYNAMIC_URI);
        expect(result.stdout).not.toContain(HIDDEN_URI);
        expect(result.stdout).not.toContain('plain');
      }, 60000);

      test('reads a skill by name', async () => {
        const result = await run(['skill', 'skills', 'alpha'], daemon);
        expectDaemon(result, daemon);
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toBe(ALPHA_MD);
      }, 60000);

      test('reads a supporting file', async () => {
        const result = await run(['skill', 'skills', 'alpha', 'references/guide.md'], daemon);
        expectDaemon(result, daemon);
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toBe(ALPHA_GUIDE);
      }, 60000);

      test('rejects a skill with a wrong digest', async () => {
        const result = await run(['skill', 'skills', 'bad-digest'], daemon);
        expectDaemon(result, daemon);
        expect(result.exitCode).toBe(2);
        expect(result.stdout).toBe('');
        expect(result.stderr).toContain('SKILL_VERIFICATION_FAILED');
        expect(result.stderr).toContain('digest');
      }, 60000);

      test('info shows the skill count only for skills servers', async () => {
        const skills = await run(['info', 'skills'], daemon);
        expectDaemon(skills, daemon);
        expect(skills.exitCode).toBe(0);
        expect(skills.stdout).toContain('Skills: 6 (mcp-cli skills skills)');

        const plain = await run(['info', 'plain'], daemon);
        expect(plain.exitCode).toBe(0);
        expect(plain.stdout).toContain('Server: plain');
        expect(plain.stdout).not.toContain('Skills:');
      }, 60000);
    });
  }

  describe('no daemon', () => {
    test('skills <server> shows file counts and dynamic', async () => {
      const result = await run(['skills', 'skills']);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain(`${ALPHA_URI} (2 files,`);
      expect(result.stdout).toContain(`${DYNAMIC_URI} (dynamic)`);
      expect(result.stdout).toContain(`${DUPE_ONE_URI} (1 file,`);
    }, 60000);

    test('skills <server> without the extension reports it', async () => {
      const result = await run(['skills', 'plain']);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('does not advertise the skills extension');
    }, 60000);

    test('reads a skill by URI', async () => {
      const result = await run(['skill', 'skills', ALPHA_URI]);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(ALPHA_MD);
    }, 60000);

    test('reads an unlisted skill by URI via skills/get', async () => {
      const result = await run(['skill', 'skills', HIDDEN_URI]);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(HIDDEN_MD);
    }, 60000);

    test('unlisted skill by name is not found', async () => {
      const result = await run(['skill', 'skills', 'hidden']);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('SKILL_NOT_FOUND');
    }, 60000);

    test('rejects a file missing from the skill resources', async () => {
      const result = await run(['skill', 'skills', 'alpha', 'references/secret.md']);
      expect(result.exitCode).toBe(2);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('SKILL_VERIFICATION_FAILED');
    }, 60000);

    test('rejects a skill whose frontmatter differs from the listing', async () => {
      const result = await run(['skill', 'skills', 'bad-frontmatter']);
      expect(result.exitCode).toBe(2);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('SKILL_VERIFICATION_FAILED');
      expect(result.stderr).toContain('frontmatter');
    }, 60000);

    test('duplicate names are ambiguous', async () => {
      const result = await run(['skill', 'skills', 'dupe']);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('AMBIGUOUS_SKILL');
      expect(result.stderr).toContain(DUPE_ONE_URI);
      expect(result.stderr).toContain(DUPE_TWO_URI);
    }, 60000);

    test('dynamic skills print content with an unverified notice', async () => {
      const result = await run(['skill', 'skills', 'dynamic-skill']);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(DYNAMIC_MD);
      expect(result.stderr).toContain('unverified');
    }, 60000);

    test('skill on a server without the extension fails', async () => {
      const result = await run(['skill', 'plain', 'anything']);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain('SKILLS_NOT_SUPPORTED');
      expect(result.stderr).toContain('mcp-cli read');
    }, 60000);

    test('read returns a plain resource', async () => {
      const result = await run(['read', 'plain', 'note://hello']);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(PLAIN_NOTE);
    }, 60000);

    test('read returns unverified raw content', async () => {
      const result = await run(['read', 'skills', 'skill://alpha/references/secret.md']);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(ALPHA_SECRET);
    }, 60000);

    test('read of a bad-digest skill still prints raw content', async () => {
      const result = await run(['read', 'skills', BAD_DIGEST_URI]);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('# Bad digest');
    }, 60000);

    test('plain listing shows a Skills line only for skills servers', async () => {
      const result = await run([]);
      expect(result.exitCode).toBe(0);
      const lines = result.stdout.split('\n');
      const skillsLines = lines.filter((line) => line.includes('Skills: '));
      expect(skillsLines).toEqual(['  Skills: 6 (mcp-cli skills skills)']);
    }, 60000);
  });
});
