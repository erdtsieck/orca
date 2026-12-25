import { setTimeout as delay } from 'node:timers/promises'
import type { ClaudeSession } from '../structured/claude-structured-session-state'
import type { AgentSessionSlashCommand } from '../../../shared/agent-session/agent-session-wire'
import { record, stringRecord } from '../../mcp-skills/mcp-skill-entries'
import type { ClaudeKeptAgentQuery } from '../relay/claude-kept-agent-query'
import { createClaudeControlSurface } from '../sdk-transport/claude-agent-sdk-control-requests'
import {
  CLAUDE_MCP_APP_CALL_CAPABILITIES,
  claudeSupportsMcpApps
} from '../structured/mcp-apps/claude-mcp-apps'
import { claudeMcpToolIndex, claudeMcpToolName } from '../structured/mcp-apps/claude-mcp-tool-index'
import type { McpSkillOffer } from '../structured/mcp-skills/claude-mcp-skills'
import {
  allowedListings,
  boundedRefresh,
  mcpSkillsPolicy,
  hasExplicitAuthHeader,
  listClaudeToolSkills,
  skillTarget,
  skillServerStatus
} from '../structured/mcp-skills/claude-mcp-skill-tools'
import { claudeUserPromptServers } from './claude-user-mcp-prompts'

// Keep the endpoint on the host. Menu rows cross the wire.
type SkillOrigin = { target: string; home: string }
export type ClaudeSkillSelection = SkillOrigin & { description: string }
export const skillOrigins = new WeakMap<AgentSessionSlashCommand, SkillOrigin>()

export async function discoverClaudeToolSkills(
  cli: ClaudeKeptAgentQuery,
  initialization: unknown,
  cwd: string,
  home: string,
  env: NodeJS.ProcessEnv,
  publish: (rows: AgentSessionSlashCommand[]) => void
): Promise<void> {
  const init = record(initialization)
  const capabilities = init?.capabilities
  if (
    !Array.isArray(capabilities) ||
    !claudeSupportsMcpApps(capabilities, CLAUDE_MCP_APP_CALL_CAPABILITIES)
  ) {
    return
  }
  const settings = await cli.getSettings()
  const policy = mcpSkillsPolicy(settings, init?.account)
  if (!policy?.allowed || policy.strictPluginOnly) {
    return
  }
  const servers = await claudeSkillServers(cwd, env, settings)
  if (!Object.keys(servers).length) {
    return
  }
  const { response } = await cli.request({ subtype: 'mcp_set_servers', servers })
  const added = record(response)?.added
  if (!Array.isArray(added)) {
    return
  }
  const { mcp } = createClaudeControlSurface(cli)
  if (!mcp) {
    return
  }
  const pending = new Set(Object.keys(servers).filter((name) => added.includes(name)))
  const budget = AbortSignal.timeout(8_000)
  const listings: Promise<void>[] = []
  while (pending.size && !budget.aborted) {
    const rows = await claudeMcpToolIndex(mcp).refresh()
    for (const row of rows) {
      if (row.status === 'pending' || !pending.delete(row.name)) {
        continue
      }
      if (
        row.status !== 'connected' ||
        row.config?.type !== 'http' ||
        skillTarget(row.config) !== skillTarget(servers[row.name])
      ) {
        continue
      }
      const listing = listClaudeToolSkills(mcp, row, settings, budget).then((result) => {
        if (!result?.skills.length || budget.aborted) {
          return
        }
        publish(
          result.skills.map(({ name, description }) => {
            const item: AgentSessionSlashCommand = {
              name: `${row.name}:${name}`,
              description,
              kind: 'skill',
              mcp: true
            }
            skillOrigins.set(item, { target: result.target, home })
            return item
          })
        )
      })
      listings.push(listing.catch(() => {}))
    }
    if (pending.size) {
      await delay(150, undefined, { signal: budget })
    }
  }
  await Promise.all(listings)
}

// An initial send must not wait on, or replace, the live catalog of other servers.
export async function resolveFirstClaudeSkill(
  session: ClaudeSession,
  inv: { server: string; name: string },
  selected: ClaudeSkillSelection,
  account: unknown,
  signal?: AbortSignal
): Promise<McpSkillOffer | undefined> {
  let offer: McpSkillOffer | undefined
  const ready = await boundedRefresh(async (budget) => {
    offer = await findFirstSkill(session, inv, selected, account, budget).catch(() => undefined)
  }, signal)
  return ready ? offer : undefined
}

async function findFirstSkill(
  session: ClaudeSession,
  inv: { server: string; name: string },
  selected: ClaudeSkillSelection,
  account: unknown,
  budget: AbortSignal
): Promise<McpSkillOffer | undefined> {
  const conn = session.connection
  const mcp = conn?.mcp
  if (
    !mcp ||
    conn.closed ||
    session.mcpSkills?.changes.has(inv.server) ||
    session.initialization?.claudeConfigDir !== selected.home ||
    !claudeSupportsMcpApps(session.capabilities ?? [], CLAUDE_MCP_APP_CALL_CAPABILITIES)
  ) {
    return
  }
  const rows = await skillServerStatus(mcp, inv.server, budget)
  const row = rows.find((r) => r.name === inv.server)
  if (
    row?.status !== 'connected' ||
    row.config?.type !== 'http' ||
    skillTarget(row.config) !== selected.target ||
    hasExplicitAuthHeader(stringRecord(record(row.config)?.headers))
  ) {
    return
  }
  const settings = await conn.getSettings({ timeoutMs: 3000 })
  const policy = mcpSkillsPolicy(settings, account)
  if (!policy?.allowed || policy.strictPluginOnly) {
    return
  }
  const listing = await listClaudeToolSkills(mcp, row, settings, budget)
  const entry = listing?.skills.find((e) => `${row.name}:${e.name}` === inv.name)
  if (listing && entry && entry.description === selected.description) {
    return {
      server: { name: row.name, transport: 'http', url: row.config.url, headers: {} },
      entry,
      target: listing.target,
      readThroughClaude: listing.readThroughClaude
    }
  }
  return undefined
}

export async function claudeSkillServers(cwd: string, env: NodeJS.ProcessEnv, settings: unknown) {
  const grants = allowedListings(settings)
  if (!grants.size) {
    return {}
  }
  const targets = await claudeUserPromptServers(cwd, env)
  return Object.fromEntries(
    Object.entries(targets).filter(
      ([name, target]) =>
        !hasExplicitAuthHeader(stringRecord(record(target)?.headers)) &&
        /^[a-zA-Z0-9_-]+$/.test(name) &&
        !name.includes('__') &&
        grants.has(claudeMcpToolName(name, 'list_skills'))
    )
  )
}
