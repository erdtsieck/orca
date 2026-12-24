import type { McpServerStatus } from '@anthropic-ai/claude-agent-sdk'
import { expect, it } from 'vitest'
import { McpSkillVerificationError } from '../../../mcp-skills/mcp-skill-entries'
import type { ClaudeMcpControls } from '../../sdk-transport/claude-agent-sdk-control-requests'
import { claudeMcpToolIndex } from '../mcp-apps/claude-mcp-tool-index'
import { listClaudeToolSkills } from './claude-mcp-skill-tools'
import { ClaudeMcpSkills } from './claude-mcp-skills'

it('requires personal approval for discovery and rejects a different skill from the signed-in server', async () => {
  const name = 'team-skills'
  const url = 'https://example.invalid/mcp'
  const server: McpServerStatus = {
    name,
    source: 'user',
    status: 'connected',
    config: { type: 'http', url },
    tools: ['list_skills', 'get_skill'].map((tool) => ({
      name: tool,
      annotations: { readOnly: true }
    }))
  }
  const mcp: ClaudeMcpControls = {
    status: async () => [server],
    reconnect: async () => {},
    toggle: async () => {},
    authenticate: async () => ({}),
    submitOAuthCallbackUrl: async () => {},
    readResource: async () => ({}),
    callTool: async (tool) => ({
      content: [
        {
          type: 'text',
          text:
            tool === 'mcp__team-skills__list_skills'
              ? '{"skills":[{"name":"check","description":"Check a draft"}]}'
              : '---\nname: different\ndescription: Check a draft\n---\nBody'
        }
      ]
    })
  }
  const skills = new ClaudeMcpSkills()
  const refresh = (source: string) =>
    skills.refresh({
      status: () => claudeMcpToolIndex(mcp).refresh(),
      settings: async () => ({
        sources: [
          { source, settings: { permissions: { allow: ['mcp__team-skills__list_skills'] } } }
        ]
      }),
      account: async () => ({ subscriptionType: 'Claude Pro' }),
      oauthMetadata: async () => ({ mcpOAuthServers: [{ name, url }] }),
      list: async () => {
        throw new Error('Unexpected direct request')
      },
      listThroughClaude: (row, settings) => listClaudeToolSkills(mcp, row, settings)
    })
  await refresh('projectSettings')
  expect(skills.offerFor('team-skills:check', [])).toBeUndefined()
  await refresh('userSettings')
  const offer = skills.offerFor('team-skills:check', [])
  await expect(offer?.readThroughClaude?.(offer.entry)).rejects.toBeInstanceOf(
    McpSkillVerificationError
  )
})
