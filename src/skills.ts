/**
 * MCP Skills extension (SEP-2640) operations on a connected client
 */

import type { Client } from '@modelcontextprotocol/client';
import {
  type InvalidSkillEntry,
  type Skill,
  SkillVerificationError,
  type SkillVerificationReason,
  SkillsClient,
} from '@modelcontextprotocol/client/ext/skills';

export type { Skill };

export interface SkillCatalog {
  supported: boolean;
  skills: Skill[];
  invalid: InvalidSkillEntry[];
}

export type SkillLookup = { supported: false } | { supported: true; skill: Skill };

/** One read file; `blob` is base64 and set only when the server sent binary content */
export interface FileContent {
  uri: string;
  mimeType?: string;
  text?: string;
  blob?: string;
}

export interface SkillFileContent extends FileContent {
  verified: boolean;
}

/** Serializable form of a SkillVerificationError, for the daemon socket */
export interface SkillVerificationDetails {
  reason: string;
  uri: string;
  differences: readonly string[];
}

/**
 * Every listed skill, walking all pages. Unsupported servers return without a request.
 */
export async function listSkills(client: Client): Promise<SkillCatalog> {
  const skills = new SkillsClient(client, { skipInvalid: true });
  if (!skills.supported) {
    return { supported: false, skills: [], invalid: [] };
  }

  const { skills: entries, invalid } = await skills.list();
  return { supported: true, skills: entries, invalid };
}

/**
 * One skill by its SKILL.md URI, listed or not
 */
export async function getSkill(client: Client, uri: string): Promise<SkillLookup> {
  const skills = new SkillsClient(client);
  if (!skills.supported) {
    return { supported: false };
  }

  const { skill } = await skills.get(uri);
  return { supported: true, skill };
}

/**
 * Read one file of a skill, verified against the skill entry
 *
 * @param ref - path relative to the skill root; defaults to SKILL.md
 * @throws SkillVerificationError when size, digest, frontmatter or listing checks fail
 */
export async function readSkillFile(
  client: Client,
  skill: Skill,
  ref?: string
): Promise<SkillFileContent> {
  const file = await new SkillsClient(client).read(skill, ref);

  return {
    uri: file.uri,
    mimeType: file.mimeType,
    ...(file.text === undefined
      ? { blob: Buffer.from(file.bytes).toString('base64') }
      : { text: file.text }),
    verified: file.verified,
  };
}

/**
 * Raw resources/read, unverified
 */
export async function readResource(client: Client, uri: string): Promise<FileContent[]> {
  const { contents } = await client.readResource({ uri });

  return contents.map((content) => ({
    uri: content.uri,
    mimeType: content.mimeType,
    ...('text' in content ? { text: content.text } : { blob: content.blob }),
  }));
}

export function isSkillVerificationError(error: unknown): error is SkillVerificationError {
  return error instanceof SkillVerificationError;
}

export function toVerificationDetails(error: SkillVerificationError): SkillVerificationDetails {
  return { reason: error.reason, uri: error.uri, differences: error.differences };
}

export function fromVerificationDetails(
  message: string,
  details: SkillVerificationDetails
): SkillVerificationError {
  return new SkillVerificationError(
    details.reason as SkillVerificationReason,
    details.uri,
    message,
    details.differences
  );
}
