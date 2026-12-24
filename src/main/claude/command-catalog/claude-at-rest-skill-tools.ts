import type { AgentSessionSlashCommand } from '../../../shared/agent-session/agent-session-wire'
import { record, stringRecord } from '../../mcp-skills/mcp-skill-entries'
import type { ClaudeKeptAgentQuery } from '../relay/claude-kept-agent-query'
import { createClaudeControlSurface } from '../sdk-transport/claude-agent-sdk-control-requests'
import {
  CLAUDE_MCP_APP_CALL_CAPABILITIES,
  claudeSupportsMcpApps
} from '../structured/mcp-apps/claude-mcp-apps'
import { claudeMcpToolIndex, claudeMcpToolName } from '../structured/mcp-apps/claude-mcp-tool-index'
import { mcpSkillsPolicy } from '../structured/mcp-skills/claude-mcp-skills'
import {
  allowedListings,
  hasExplicitAuthHeader,
  listClaudeToolSkills
} from '../structured/mcp-skills/claude-mcp-skill-tools'
import { claudeUserPromptServers } from './claude-user-mcp-prompts'

// Keep the endpoint on the host. Menu rows cross the wire.
export const skillOrigins = new WeakMap<AgentSessionSlashCommand, string>()

export async function discoverClaudeToolSkills(
  cli: ClaudeKeptAgentQuery,
  initialization: unknown,
  cwd: string,
  env: NodeJS.ProcessEnv
): Promise<AgentSessionSlashCommand[]> {
  const init = record(initialization)
  const capabilities = init?.capabilities
  if (
    !Array.isArray(capabilities) ||
    !claudeSupportsMcpApps(capabilities, CLAUDE_MCP_APP_CALL_CAPABILITIES)
  ) {
    return []
  }
  const settings = await cli.getSettings()
  const policy = mcpSkillsPolicy(settings, init?.account)
  if (!policy?.allowed || policy.strictPluginOnly) {
    return []
  }
  const servers = await claudeSkillServers(cwd, env, settings)
  if (!Object.keys(servers).length) {
    return []
  }
  const { response } = await cli.request({ subtype: 'mcp_set_servers', servers })
  const added = record(response)?.added
  if (!Array.isArray(added)) {
    return []
  }
  const { mcp } = createClaudeControlSurface(cli)
  if (!mcp) {
    return []
  }
  const rows = await claudeMcpToolIndex(mcp).refresh()
  const listings = await Promise.all(
    rows.map(async (row) => {
      if (
        row.status !== 'connected' ||
        row.config?.type !== 'http' ||
        !Object.hasOwn(servers, row.name) ||
        row.config.url !== record(servers[row.name])?.url ||
        !added.includes(row.name)
      ) {
        return []
      }
      const url = row.config.url
      const listing = await listClaudeToolSkills(mcp, row, settings).catch(() => null)
      return (
        listing?.skills.map(({ name, description }) => {
          const item: AgentSessionSlashCommand = {
            name: `${row.name}:${name}`,
            description,
            kind: 'skill',
            mcp: true
          }
          skillOrigins.set(item, url)
          return item
        }) ?? []
      )
    })
  )
  return listings.flat()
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
