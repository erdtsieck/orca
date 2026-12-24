import { setTimeout as delay } from 'node:timers/promises'
import { waitForPromiseWithSignal } from '../../../../shared/concurrency/abort-signal-reason'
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

const RAW_PLAN = /^(?:(pro|max(?:_\d+x)?)|(team|enterprise))$/i
const DISPLAY_PLAN = /^claude (?:(pro|max(?: \d+x)?)|(team|enterprise))$/i

export function mcpSkillsPolicy(settings: unknown, account: unknown, rawPlanType?: string) {
  const root = record(settings)
  const acct = record(account)
  if (!root || root.withheld === true || !Array.isArray(root.sources) || !acct) {
    return undefined
  }
  const display = typeof acct.subscriptionType === 'string' ? acct.subscriptionType.trim() : ''
  const blocked =
    !display ||
    display.toLowerCase() === 'claude api' ||
    (acct.apiProvider !== undefined && acct.apiProvider !== 'firstParty') ||
    (typeof acct.apiKeySource === 'string' && acct.apiKeySource !== 'none') ||
    acct.tokenSource === 'none'
  const raw = typeof rawPlanType === 'string' ? rawPlanType.trim() : ''
  const match = blocked ? null : raw ? RAW_PLAN.exec(raw) : DISPLAY_PLAN.exec(display)
  const managed = root.sources.map(record).filter((e) => e?.source === 'policySettings')
  const strictPluginOnly = managed.some((e) => {
    const v = record(e?.settings)?.strictPluginOnlyCustomization
    return v === true || (Array.isArray(v) && v.includes('skills'))
  })
  const flags = managed.map((e) => record(e?.settings)?.disableDirectMcpSkills)
  return match?.[1]
    ? { allowed: !flags.includes(true), strictPluginOnly }
    : match?.[2]
      ? { allowed: !flags.includes(true) && flags.includes(false), strictPluginOnly }
      : { allowed: false, strictPluginOnly: false }
}

export const hasExplicitAuthHeader = (headers: Record<string, string>) =>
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

export type ClaudeToolSkills = {
  status: 'listed'
  skills: McpSkillEntry[]
  readThroughClaude: (entry: McpSkillEntry, signal?: AbortSignal) => Promise<string>
}

// A command refresh can run unattended. A server's read-only hint alone isn't consent.
export function allowedListings(settings: unknown): Set<string> {
  const sources = record(settings)?.sources
  const allowed = new Set<string>()
  for (const source of Array.isArray(sources) ? sources : []) {
    const row = record(source)
    if (row?.source !== 'userSettings' && row?.source !== 'flagSettings') {
      continue
    }
    const allow = record(record(row.settings)?.permissions)?.allow
    for (const rule of Array.isArray(allow) ? allow : []) {
      if (typeof rule === 'string' && /^mcp__[a-zA-Z0-9_-]+__list_skills$/.test(rule)) {
        allowed.add(rule)
      }
    }
  }
  return allowed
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

export async function boundedRefresh(
  start: (budget: AbortSignal) => Promise<void>,
  signal?: AbortSignal
) {
  const timeout = AbortSignal.timeout(3_000)
  const budget = signal ? AbortSignal.any([signal, timeout]) : timeout
  try {
    await waitForPromiseWithSignal(start(budget), budget)
    return true
  } catch (error) {
    if (signal?.aborted || !timeout.aborted) {
      throw error
    }
    return false
  }
}

export async function skillServerStatus(
  mcp: ClaudeMcpControls,
  server: string,
  signal: AbortSignal
) {
  const index = claudeMcpToolIndex(mcp)
  for (;;) {
    signal.throwIfAborted()
    const rows = await index.refresh()
    signal.throwIfAborted()
    if ((rows.find((row) => row.name === server)?.status ?? 'pending') !== 'pending') {
      return rows
    }
    await delay(150, undefined, { signal })
  }
}

export async function listClaudeToolSkills(
  mcp: ClaudeMcpControls,
  row: McpServerStatus,
  settings: unknown,
  budget?: AbortSignal
): Promise<ClaudeToolSkills | null> {
  const list = claudeMcpToolName(row.name, 'list_skills')
  if (
    !['user', 'dynamic'].includes(row.source ?? row.scope ?? '') ||
    !allowedListings(settings).has(list) ||
    !(await supportsSkillTools(mcp, row))
  ) {
    return null
  }
  const timeout = AbortSignal.timeout(15_000)
  const signal = budget ? AbortSignal.any([budget, timeout]) : timeout
  signal.throwIfAborted()
  const text = textOf(await withTimeout(mcp.callTool(list, {}, signal), 15_000, null), 1024 * 1024)
  const skills = text && parseSkills(text)
  if (!skills) {
    throw new Error('Claude could not list the skills.')
  }
  return {
    status: 'listed',
    skills,
    async readThroughClaude(entry, signal) {
      const current = (
        await claudeMcpToolIndex(mcp)
          .refresh()
          .catch(() => [])
      ).find((s) => s.name === row.name)
      if (
        !current ||
        current.status !== 'connected' ||
        (current.source ?? current.scope) !== (row.source ?? row.scope) ||
        current.config?.type !== 'http' ||
        current.config.url !== record(row.config)?.url ||
        !(await supportsSkillTools(mcp, current))
      ) {
        throw new Error('Claude no longer offers the same skill tools.')
      }
      signal?.throwIfAborted()
      const result = await mcp
        .callTool(claudeMcpToolName(row.name, 'get_skill'), { name: entry.name }, signal)
        .catch(() => null)
      const markdown = textOf(result, MAX_SKILL_MD_BYTES)
      if (!markdown) {
        throw new Error('Claude could not read the skill.')
      }
      return verifiedSkillMarkdown(entry, Buffer.from(markdown))
    }
  }
}
