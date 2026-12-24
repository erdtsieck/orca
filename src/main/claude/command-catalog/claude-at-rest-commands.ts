import type { AtRestCommandDemand } from '../../native-chat/agent-session-wire/options/at-rest-command-demand'
import { waitForPromiseWithSignal } from '../../../shared/concurrency/abort-signal-reason'
import { PrioritySemaphore } from '../../../shared/concurrency/priority-semaphore'
import type { AgentSessionRecord } from '../../../shared/agent-session/lifecycle/agent-session-record'
import {
  isLegacyAgentSessionAccountHome,
  requireLegacyAgentSessionAccountHome,
  type AgentSessionAccountHome
} from '../../../shared/agent-session/lifecycle/accounts/agent-session-account-home'
import type { AgentSessionSlashCommand } from '../../../shared/agent-session/agent-session-wire'
import { structuredSlashCommands } from '../../../shared/agent-session/view/structured-agent-session-slash-menu'
import type { discoverSkills } from '../../skills/discovery/skill-native-discovery'
import { MCP_SKILL_NOTICES } from '../../../shared/native-chat/input/composer/native-chat-reported-skill'
import { skillOrigins, type ClaudeSkillSelection } from './claude-at-rest-skill-tools'
import { scanClaudeCommandFolders } from './claude-command-folder-scan'
import { supportsClaudeStructuredLocation } from '../structured/launch/claude-structured-location-support'
import type { ClaudeCommandCatalogProbe } from './claude-command-catalog-probe'
import type { ClaudeCliLaunch } from '../cli-capabilities/claude-cli-flag-support'
import {
  AtRestCommandCatalog,
  type AtRestCommandScan
} from '../../native-chat/agent-session-wire/options/at-rest-command-catalog'
import { join } from 'node:path'
import { isNativeChatSkillForAgent } from '../../../shared/native-chat/input/commands/native-chat-skill-visibility'

// Older clients eagerly discover commands; retain their bounded admission.
const MAX_PROBES_RUNNING = 2

export type ClaudeAtRestCommandsDeps = {
  sessionExists?: (id: string) => boolean
  resolveWorkspacePath: (workspaceId: string) => Promise<string>
  /** A resting chat's next start follows the selected account, not the one it was created on. */
  resolveAccountHome?: () => Promise<AgentSessionAccountHome>
  probe?: ClaudeCommandCatalogProbe
  /** The chat's discovery flags (`claudeDiscoveryArgs`) for the CLI the probe runs. */
  discovery?: (record: AgentSessionRecord, launch: ClaudeCliLaunch) => Promise<readonly string[]>
  now?: () => number
  discover?: typeof discoverSkills
}

type SkillOffers = Map<string, ClaudeSkillSelection | null>

/** Probe Claude for at-rest commands; fall back to account/workspace command folders and skills. */
export class ClaudeAtRestCommandCatalog extends AtRestCommandCatalog {
  private readonly shown = new Map<string, SkillOffers>()
  private readonly sessionExists?: (id: string) => boolean
  private nextSweep = 64
  private readonly lastRead = new WeakMap<
    SkillOffers,
    WeakMap<AgentSessionSlashCommand[], AgentSessionSlashCommand[]>
  >()

  // Drafts hold slash text. If two offers could have produced it, refuse to guess.
  protected override commandsFor(
    record: AgentSessionRecord,
    commands?: AgentSessionSlashCommand[]
  ) {
    const id = record.sessionId
    const saved = this.shown.get(id)
    if (!commands) {
      return commands
    }
    const cached = saved?.size && this.lastRead.get(saved)?.get(commands)
    if (cached) {
      return cached
    }
    const offers: SkillOffers = saved ?? new Map()
    for (const command of commands) {
      const origin = skillOrigins.get(command)
      const description = command.description
      if (!origin || !description) {
        continue
      }
      const previous = offers.get(command.name)
      if (previous === undefined) {
        offers.set(command.name, { ...origin, description })
      } else if (
        previous &&
        (previous.target !== origin.target ||
          previous.home !== origin.home ||
          previous.description !== description)
      ) {
        offers.set(command.name, null)
      }
    }
    let result = commands
    if (offers.size) {
      if (commands.some((c) => skillOrigins.has(c) && offers.get(c.name) === null)) {
        result = commands.map((c) =>
          skillOrigins.has(c) && offers.get(c.name) === null
            ? { ...c, unavailableReason: MCP_SKILL_NOTICES.changed }
            : c
        )
      }
      this.lastRead.set(offers, new WeakMap([[commands, result]]))
      this.remember(id, offers)
    }
    return result
  }

  private remember(id: string, offers: SkillOffers) {
    this.shown.set(id, offers)
    if (this.shown.size >= this.nextSweep) {
      for (const chat of this.shown.keys()) {
        if (this.sessionExists?.(chat) === false) {
          this.shown.delete(chat)
        }
      }
      this.nextSweep = this.shown.size + 64
    }
    return offers
  }

  // Startup can precede the first menu read. Both must hold the same map.
  offeredSkills(sessionId: string): SkillOffers {
    return this.shown.get(sessionId) ?? this.remember(sessionId, new Map())
  }

  constructor(deps: ClaudeAtRestCommandsDeps) {
    const probes = new PrioritySemaphore(MAX_PROBES_RUNNING)
    super({
      label: 'claude',
      accepts: (record) =>
        record.provider === 'claude' &&
        supportsClaudeStructuredLocation(record.location) &&
        isLegacyAgentSessionAccountHome(record.accountHome),
      resolveWorkspacePath: deps.resolveWorkspacePath,
      ...(deps.resolveAccountHome ? { resolveAccountHome: deps.resolveAccountHome } : {}),
      scan: (record, cwd, isCurrent, _generation, signal, admitted, demand, _stale, publish) =>
        scanClaudeAtRest(deps, probes, record, cwd, isCurrent, signal, admitted, demand, publish),
      ...(deps.now ? { now: deps.now } : {})
    })
    this.sessionExists = deps.sessionExists
  }
}

async function scanClaudeAtRest(
  deps: ClaudeAtRestCommandsDeps,
  probes: PrioritySemaphore,
  record: AgentSessionRecord,
  cwd: string,
  isCurrent: () => boolean,
  signal: AbortSignal,
  admitted: () => void,
  demand: AtRestCommandDemand,
  publish: (commands: AgentSessionSlashCommand[]) => void
): Promise<AtRestCommandScan> {
  const account = requireLegacyAgentSessionAccountHome(record.accountHome).path
  const { discovery } = deps
  if (deps.probe) {
    const release = await demand.acquire(probes, signal)
    try {
      if (!isCurrent()) {
        return { commands: undefined, fromAgent: false }
      }
      admitted()
      return {
        commands: await deps.probe({
          cwd,
          accountHomePath: account,
          publish,
          isCurrent,
          signal,
          ...(discovery
            ? { discovery: (launch: ClaudeCliLaunch) => discovery(record, launch) }
            : {})
        }),
        fromAgent: true
      }
    } catch (error) {
      if (!isCurrent()) {
        return { commands: undefined, fromAgent: false }
      }
      console.warn('[claude] listing the at-rest `/` commands failed; reading folders:', error)
    } finally {
      release()
    }
  }
  if (!isCurrent()) {
    return { commands: undefined, fromAgent: false }
  }
  admitted()
  const [custom, discovered] = await waitForPromiseWithSignal(
    Promise.all([
      scanClaudeCommandFolders(
        [join(cwd, '.claude', 'commands'), join(account, 'commands')],
        signal
      ),
      (async () => {
        const discover =
          deps.discover ??
          (await import('../../skills/discovery/skill-native-discovery')).discoverSkills
        return discover({
          signal,
          repos: [],
          cwd,
          providerRootOverrides: { claude: join(account, 'skills') }
        })
      })()
    ]),
    signal
  )
  // Older clients lack structuredSessionSlashCommands, so retain host built-ins in this list.
  const builtIn = structuredSlashCommands(['clear', 'compact'], 'claude').map(
    (command): AgentSessionSlashCommand => ({
      name: command.name,
      kind: 'command',
      ...(command.description ? { description: command.description } : {})
    })
  )
  const names = new Set(builtIn.map((command) => command.name))
  const skills = discovered.skills
    // The default ~/.claude/skills beside a relocated account home is for agents that borrow it.
    .filter((skill) => isNativeChatSkillForAgent('claude', skill, discovered))
    .map((skill): AgentSessionSlashCommand => ({
      name: skill.name,
      kind: 'skill',
      ...(skill.description ? { description: skill.description } : {})
    }))
  return {
    commands: [...builtIn, ...custom.filter((command) => !names.has(command.name)), ...skills],
    fromAgent: false
  }
}
