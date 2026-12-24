import type { AgentSessionSlashCommand } from '../../../shared/agent-session/agent-session-wire'
import {
  runClaudeListing,
  type ClaudeModelCatalogProbeDeps
} from '../model-catalog/claude-model-catalog-probe'
import { ClaudeSlashCommandCatalog } from './claude-slash-command-catalog'
import { readClaudeControlResponses } from '../sdk-transport/claude-control-responses'
import type { ClaudeCliLaunch } from '../cli-capabilities/claude-cli-flag-support'
import { ClaudeKeptAgentQuery } from '../relay/claude-kept-agent-query'
import { discoverClaudeToolSkills } from './claude-at-rest-skill-tools'

export type ClaudeCommandCatalogProbe = (request: {
  cwd: string
  accountHomePath: string
  signal?: AbortSignal
  publish?: (commands: AgentSessionSlashCommand[]) => void
  isCurrent?: () => boolean
  /** The chat's discovery flags, so the list matches what its launch would load. */
  discovery?: (launch: ClaudeCliLaunch) => Promise<readonly string[]>
}) => Promise<AgentSessionSlashCommand[]>

export function createClaudeCommandCatalogProbe(
  deps: ClaudeModelCatalogProbeDeps
): ClaudeCommandCatalogProbe {
  return async ({ cwd, accountHomePath, isCurrent, signal, discovery, publish }) => {
    let query: ClaudeKeptAgentQuery | undefined
    let commands: AgentSessionSlashCommand[] | undefined
    let remainder = ''
    try {
      await runClaudeListing(deps, {
        accountHomePath,
        cwd,
        discovery,
        isCurrent,
        signal,
        controls: (env, args, legacy) => ({
          onOutput: (chunk) => {
            const lines = (remainder + chunk).split('\n')
            remainder = lines.pop() ?? ''
            readClaudeControlResponses(lines.join('\n'), undefined, (frame) =>
              query?.observe(frame)
            )
          },
          partialOutput: { ready: () => !!commands?.length, timeoutMs: 8_000 },
          exchange: async (write) => {
            query?.close()
            remainder = ''
            const cli = new ClaudeKeptAgentQuery(async (line) => write(line), undefined)
            query = cli
            const init = (await cli.request({ subtype: 'initialize' })).response
            const base = new ClaudeSlashCommandCatalog(undefined, init).commands
            if (!base?.length) {
              return
            }
            commands = base
            publish?.(base)
            if (
              !legacy &&
              !args.some((arg) => /^--(?:settings|strict-mcp-config)(?:=|$)/.test(arg))
            ) {
              const seen = new Set(base.map((c) => c.name))
              await discoverClaudeToolSkills(cli, init, cwd, accountHomePath, env, (rows) => {
                if (cli !== query || signal?.aborted || isCurrent?.() === false) {
                  return
                }
                const additions = rows.filter((row) => !seen.has(row.name))
                if (additions.length) {
                  commands = [...(commands ?? base), ...additions]
                  publish?.(commands)
                }
              })
            }
          }
        })
      })
    } catch {
      // Neither failedExit nor a CLI diagnostic may expose a control request or server config.
      signal?.throwIfAborted()
    } finally {
      query?.close()
      query = undefined
    }
    if (!commands?.length) {
      throw new Error('Claude listed no commands')
    }
    return commands
  }
}
