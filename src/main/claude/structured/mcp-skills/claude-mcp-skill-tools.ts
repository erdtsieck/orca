import { createHmac, randomBytes } from 'node:crypto'
import type { McpServerStatus } from '@anthropic-ai/claude-agent-sdk'
import { withTimeout } from '../../../../shared/concurrency/promise-timeout-fallback'
import { assertJsonTextStructureWithinLimits } from '../../../../shared/json-stream/json-text-structure-limit'
import {
  MAX_SKILL_MD_BYTES,
  mcpSkillEntryOf,
  record,
  verifiedSkillMarkdown,
  type McpSkillEntry
} from '../../../mcp-skills/mcp-skill-entries'
import type { McpSkillsServer } from '../../../mcp-skills/mcp-skills-client'
import type { ClaudeMcpOAuthEntry } from '../../../rate-limits/providers/claude/claude-oauth-credentials'
import type { ClaudeMcpControls } from '../../sdk-transport/claude-agent-sdk-control-requests'
import { claudeMcpToolIndex, claudeMcpToolName } from '../mcp-apps/claude-mcp-tool-index'

const hasExplicitAuthHeader = (headers: Record<string, string>) =>
  Object.entries(headers).some(([k, v]) => k.toLowerCase() === 'authorization' && v.trim() !== '')
export function createClaudeManagedOAuthMatcher(
  entries: readonly ClaudeMcpOAuthEntry[] | undefined
) {
  let byName: Map<string, Set<string>> | undefined
  return (server: Extract<McpSkillsServer, { transport: 'http' }>): boolean => {
    if (!entries?.length || hasExplicitAuthHeader(server.headers)) {
      return false
    }
    if (!byName) {
      byName = new Map<string, Set<string>>()
      for (const { name, url } of entries) {
        const urls = byName.get(name) ?? new Set<string>()
        byName.set(name, urls.add(url))
      }
    }
    return byName.get(server.name)?.has(server.url) === true
  }
}

// Compare static configuration within this host without retaining header values in menu metadata.
const hostKey = randomBytes(32)
export function skillTarget(config: unknown): string {
  const c = record(config)
  const fields = [c?.type, c?.url, c?.headers ?? {}, c?.oauth ?? {}, c?.headersHelper]
  return createHmac('sha256', hostKey).update(JSON.stringify(fields)).digest('hex')
}

export class SkillServerChanges {
  private readonly pending = new Set<{ server: string }>()
  has = (name: string) => [...this.pending].some((change) => change.server === name)
  begin(server: string) {
    const change = { server }
    this.pending.add(change)
    return () => this.pending.delete(change)
  }
}

export type ClaudeToolSkills = {
  target: string
  status: 'listed'
  skills: McpSkillEntry[]
  readThroughClaude: (entry: McpSkillEntry, signal?: AbortSignal) => Promise<string>
}

// A command refresh can run unattended. A server's read-only hint alone isn't consent.
function allowedListing(settings: unknown, tool: string): boolean {
  const sources = record(settings)?.sources
  return (
    Array.isArray(sources) &&
    sources.some((source) => {
      const row = record(source)
      if (row?.source !== 'userSettings') {
        return false
      }
      const allow = record(record(row.settings)?.permissions)?.allow
      return Array.isArray(allow) && allow.includes(tool)
    })
  )
}

async function supportsSkillTools(mcp: ClaudeMcpControls, row: McpServerStatus) {
  for (const name of ['list_skills', 'get_skill']) {
    const hints = row.tools?.find((t) => t.name === name)?.annotations
    if (hints?.readOnly !== true || hints.destructive) {
      return false
    }
    const entry = await claudeMcpToolIndex(mcp).lookup(claudeMcpToolName(row.name, name))
    if (entry?.server !== row.name || entry.tool !== name) {
      return false
    }
  }
  return true
}

function textOf(result: unknown, limit: number) {
  const reply = record(result)
  const content = reply?.content
  const block = Array.isArray(content) && content.length === 1 ? record(content[0]) : null
  return !reply?.isError &&
    block?.type === 'text' &&
    typeof block.text === 'string' &&
    Buffer.byteLength(block.text) <= limit
    ? block.text
    : null
}

function parseSkills(text: string): McpSkillEntry[] | null {
  assertJsonTextStructureWithinLimits(text, { structuralTokens: 32768, nestingDepth: 16 })
  const skills = record(JSON.parse(text))?.skills
  if (!Array.isArray(skills) || skills.length > 512) {
    return null
  }
  const entries = new Map<string, McpSkillEntry>()
  for (const skill of skills) {
    const { name, description } = record(skill) ?? {}
    if (typeof name !== 'string' || typeof description !== 'string') {
      return null
    }
    // Internal identity only. The tool addresses a skill by name and advertises no resource URI.
    const entry = mcpSkillEntryOf({
      uri: `skill://tools/${name}/SKILL.md`,
      frontmatter: { name, description },
      resources: 'dynamic'
    })
    if (!entry || entries.has(entry.name)) {
      return null
    }
    entries.set(entry.name, entry)
  }
  return [...entries.values()]
}

export async function listClaudeToolSkills(
  mcp: ClaudeMcpControls,
  row: McpServerStatus,
  settings: unknown
): Promise<ClaudeToolSkills | null> {
  const server = row.name
  const source = row.source ?? row.scope ?? ''
  const target = skillTarget(row.config)
  const list = claudeMcpToolName(server, 'list_skills')
  if (
    !['user', 'dynamic'].includes(source) ||
    !allowedListing(settings, list) ||
    !(await supportsSkillTools(mcp, row))
  ) {
    return null
  }
  const signal = AbortSignal.timeout(15_000)
  const text = textOf(await withTimeout(mcp.callTool(list, {}, signal), 15_000, null), 1024 * 1024)
  const skills = text && parseSkills(text)
  if (!skills) {
    throw new Error('Claude could not list the skills.')
  }
  return {
    status: 'listed',
    target,
    skills,
    async readThroughClaude(entry, signal) {
      const current = (
        await claudeMcpToolIndex(mcp)
          .refresh()
          .catch(() => [])
      ).find((s) => s.name === server)
      if (
        !current ||
        current.status !== 'connected' ||
        (current.source ?? current.scope) !== source ||
        current.config?.type !== 'http' ||
        skillTarget(current.config) !== target ||
        !(await supportsSkillTools(mcp, current))
      ) {
        throw new Error('Claude no longer offers the same skill tools.')
      }
      signal?.throwIfAborted()
      const result = await mcp
        .callTool(claudeMcpToolName(server, 'get_skill'), { name: entry.name }, signal)
        .catch(() => null)
      const markdown = textOf(result, MAX_SKILL_MD_BYTES)
      if (!markdown) {
        throw new Error('Claude could not read the skill.')
      }
      return verifiedSkillMarkdown(entry, Buffer.from(markdown))
    }
  }
}
