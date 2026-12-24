import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { agentSessionRecordFixture } from '../../native-chat/testing/agent-session-record-test-fixture'
import { ClaudeAtRestCommandCatalog } from './claude-at-rest-commands'
import { claudeSkillServers } from './claude-at-rest-skill-tools'

it('isolates exact personal grants from project settings, wildcards, helpers and local processes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'claude-skills-'))
  try {
    const target = { type: 'http', url: 'https://example.invalid/mcp' }
    const mcpServers = {
      team: target,
      repo: target,
      flag: target,
      other: target,
      local: { command: 'ignored' },
      helper: { ...target, headersHelper: 'ignored' },
      shadow: target
    }
    await writeFile(join(dir, '.claude.json'), JSON.stringify({ mcpServers }))
    await writeFile(join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { shadow: target } }))
    const sources = [
      {
        source: 'flagSettings',
        settings: { permissions: { allow: ['mcp__flag__list_skills'] } }
      },
      {
        source: 'projectSettings',
        settings: { permissions: { allow: ['mcp__repo__list_skills'] } }
      },
      {
        source: 'userSettings',
        settings: {
          permissions: {
            allow: [
              'mcp__team__list_skills',
              'mcp__other__*',
              'mcp__local__list_skills',
              'mcp__helper__list_skills',
              'mcp__shadow__list_skills'
            ]
          }
        }
      }
    ]
    expect(await claudeSkillServers(dir, { CLAUDE_CONFIG_DIR: dir }, { sources })).toEqual({
      team: target
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('publishes ordinary commands while the same scan still owns the pending skills', async () => {
  const record = agentSessionRecordFixture({ sessionId: 'empty-chat' })
  const release = Promise.withResolvers<void>()
  const catalog = new ClaudeAtRestCommandCatalog({
    resolveWorkspacePath: async () => process.cwd(),
    probe: async ({ publish }) => {
      const base = [{ name: 'help', kind: 'command' as const }]
      publish?.(base)
      await release.promise
      return [...base, { name: 'team:check', kind: 'skill', mcp: true }]
    }
  })
  try {
    const oneShot = catalog.settled(record, 5000)
    const first = await catalog.settled(record, 5000, true)
    expect(first?.map((item) => item.name)).toEqual(['help'])
    expect(catalog.snapshot(record).commandsPending).toBe(true)
    const joined = await catalog.settled(record, 5000, true)
    expect(joined?.map((item) => item.name)).toEqual(['help'])
    release.resolve()
    expect((await oneShot)?.map((item) => item.name)).toEqual(['help', 'team:check'])
  } finally {
    release.resolve()
    catalog.dispose()
  }
})
