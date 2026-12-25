import type { McpServerStatus } from '@anthropic-ai/claude-agent-sdk'
import {
  agentSessionFailureFact,
  providerDiagnostic
} from '../../../../shared/agent-session/failures/agent-session-failure'
import type * as Mcp from '../../../../shared/agent-session/options/protocol/agent-session-mcp'
import { waitForPromiseWithSignal } from '../../../../shared/concurrency/abort-signal-reason'
import { errorMessage } from '../../../../shared/errors/error-message'
import * as E from '../../../mcp-skills/mcp-skill-entries'
import type { McpSkillsServer } from '../../../mcp-skills/mcp-skills-client'
import * as L from '../../../mcp-skills/mcp-skills-listing'
import { readClaudeOAuthCredentials } from '../../../rate-limits/providers/claude/claude-oauth-credentials'
import { claudeVersionReaches } from '../../cli-capabilities/claude-hook-event-versions'
import { ClaudeDispatchContentError } from '../dispatch/claude-structured-dispatch-content'
import { claudeMcpToolIndex } from '../mcp-apps/claude-mcp-tool-index'
import { manageClaudeMcp } from '../lifecycle/claude-structured-mcp'
import * as apps from '../mcp-apps/claude-mcp-apps'
import type { ClaudeSession } from '../claude-structured-session-state'
import { resolveFirstClaudeSkill } from '../../command-catalog/claude-at-rest-skill-tools'
import * as skillTools from './claude-mcp-skill-tools'
import * as S from './claude-mcp-skills'

const SETTINGS_TIMEOUT_MS = 15_000
// Older CLIs ignore `client_composed` and expand `@path` references inside untrusted SKILL.md.
const CLIENT_COMPOSED_MIN_VER = '2.1.248'

export function resolveClaudeStdioServer(
  session: ClaudeSession,
  row: McpServerStatus
): McpSkillsServer | null {
  const cfg = E.record(row.config)
  const { cwd, mcpServers } = session.initialization ?? {}
  const entry = (row.source ?? row.scope) === 'dynamic' ? E.record(mcpServers?.[row.name]) : null
  if (
    !cwd ||
    !entry ||
    (cfg?.type ?? 'stdio') !== 'stdio' ||
    (entry.type ?? 'stdio') !== 'stdio' ||
    typeof cfg?.command !== 'string' ||
    entry.command !== cfg.command
  ) {
    return null
  }
  const args = Array.isArray(cfg.args)
    ? cfg.args.filter((a): a is string => typeof a === 'string')
    : []
  const env = E.stringRecord(entry.env)
  return { name: row.name, transport: 'stdio', command: cfg.command, args, env, cwd }
}

async function readSessionOAuthMetadata(session: ClaudeSession): Promise<S.ClaudeOAuthMetadata> {
  const { claudeConfigDir: dir, account, accountRecipe: recipe } = session.initialization ?? {}
  if (!dir) {
    return {}
  }
  const managed = account === 'managed'
  const sysDir = recipe?.route === 'system' ? (recipe.configDir ?? undefined) : undefined
  const creds = await readClaudeOAuthCredentials({
    credentialsFileConfigDir: dir,
    keychainConfigDir: managed ? dir : sysDir,
    unsuffixedKeychainFallback: !managed && !sysDir
  }).catch(() => null)
  return { planType: creds?.planType, mcpOAuthServers: creds?.mcpOAuthServers }
}

const verOf = (s: unknown): string | null =>
  typeof E.record(s)?.claude_code_version === 'string'
    ? String(E.record(s)?.claude_code_version)
    : null

async function readClaudeInitMeta(session: ClaudeSession) {
  const facts = await session.initialization?.facts?.catch(() => null)
  const init =
    facts?.initialization ?? (await session.connection?.initializationResult?.().catch(() => null))
  let proofMsg: unknown = null
  try {
    proofMsg = session.initialization?.proof?.seen()?.message
  } catch {}
  return {
    account: E.record(init)?.account ?? null,
    version: verOf(init) ?? verOf(facts?.init?.message) ?? verOf(proofMsg)
  }
}

export const claudeSessionCommands = (session: ClaudeSession | undefined) =>
  session?.mcpSkills?.withRows(session.commands.commands) ?? session?.commands.commands

export async function refreshClaudeMcpSkills(
  session: ClaudeSession | undefined,
  options?: {
    list?: (s: McpSkillsServer) => Promise<L.McpSkillsListing>
    probeStdioServer?: string
  }
): Promise<void> {
  const conn = session?.connection
  if (!session || !conn?.mcp || conn.closed) {
    return
  }
  const meta = await readClaudeInitMeta(session)
  if (!claudeVersionReaches(meta.version, CLIENT_COMPOSED_MIN_VER) || conn.closed) {
    return
  }
  const mcp = conn.mcp
  session.mcpSkills ??= new S.ClaudeMcpSkills()
  try {
    const changed = await session.mcpSkills.refresh({
      status: () => claudeMcpToolIndex(mcp).refresh(),
      settings: () => conn.getSettings({ timeoutMs: SETTINGS_TIMEOUT_MS }).catch(() => null),
      account: async () => meta.account,
      oauthMetadata: () => readSessionOAuthMetadata(session),
      listThroughClaude: apps.claudeSupportsMcpApps(
        session.capabilities ?? [],
        apps.CLAUDE_MCP_APP_CALL_CAPABILITIES
      )
        ? (row, settings) => skillTools.listClaudeToolSkills(mcp, row, settings)
        : undefined,
      list: options?.list ?? L.mcpSkillsListings.list.bind(L.mcpSkillsListings),
      resolveStdio: (row) => resolveClaudeStdioServer(session, row),
      ...(options?.probeStdioServer ? { probeStdioServer: options.probeStdioServer } : {})
    })
    if (changed && !conn.closed) {
      session.events?.publish({ activity: false })
    }
  } catch (error) {
    console.warn('[mcp-skills] could not read the chat’s MCP servers', error)
  }
}

export async function manageClaudeMcpWithSkills(
  sessions: ReadonlyMap<string, ClaudeSession>,
  sessionId: string,
  operation: Mcp.AgentSessionMcpOperation
): Promise<Mcp.AgentSessionMcpResult> {
  const session = sessions.get(sessionId)
  const finish =
    session && operation.action !== 'status'
      ? (session.mcpSkills ??= new S.ClaudeMcpSkills()).changes.begin(operation.server)
      : undefined
  const invalidate = () => {
    if (operation.action === 'status') {
      return
    }
    L.mcpSkillsListings.invalidateServer(operation.server)
    if (session?.mcpSkills?.dropServer(operation.server)) {
      session.events?.publish({ activity: false })
    }
  }
  try {
    invalidate()
    return await manageClaudeMcp(sessions, sessionId, operation)
  } finally {
    finish?.()
    invalidate()
    void refreshClaudeMcpSkills(session)
  }
}

const skillUnavailable = (message: string, detail: string) =>
  new ClaudeDispatchContentError(
    message,
    agentSessionFailureFact('commandUnavailable', { detail: providerDiagnostic(detail, 'person') })
  )

const skillNoLongerOffered = (name: string, server: string) =>
  skillUnavailable(
    `MCP skill ${name} is no longer offered`,
    `${server} doesn’t offer /${name} right now. Type / to see its skills.`
  )

export async function withClaudeMcpSkill(
  session: ClaudeSession,
  content: readonly unknown[],
  signal?: AbortSignal,
  read = L.readMcpSkillMarkdown,
  refresh = refreshClaudeMcpSkills,
  invalidate: (serverName: string) => void = (name) => L.mcpSkillsListings.invalidateServer(name)
): Promise<{ content: unknown[]; clientComposed: boolean; validate?: () => void }> {
  const pass = () => ({ content: [...content], clientComposed: false })
  const last = E.record(content.at(-1))
  const inv =
    last?.type === 'text' && typeof last.text === 'string'
      ? S.claudeMcpSkillInvocation(last.text)
      : null
  if (!inv || session.commands.commands?.some((c) => c.name === inv.name)) {
    return pass()
  }
  const selected = session.atRestMcpSkills?.get(inv.name)
  const isCommand = () => session.commands.commands?.some((c) => c.name === inv.name)
  const unavailable = () =>
    skillUnavailable(
      'MCP skill could not be loaded',
      `Claude couldn’t load /${inv.name}. Check /mcp and try again.`
    )
  if (selected === null || session.mcpSkills?.changes.has(inv.server)) {
    throw unavailable()
  }
  const meta = await waitForPromiseWithSignal(readClaudeInitMeta(session), signal)
  if (!claudeVersionReaches(meta.version, CLIENT_COMPOSED_MIN_VER)) {
    if (!selected || isCommand()) {
      return pass()
    }
    throw unavailable()
  }
  const offerOf = () => session.mcpSkills?.offerFor(inv.name, session.commands.commands)
  const formerOf = () => session.mcpSkills?.formerServerOf(inv.name, session.commands.commands)
  const generation = () => session.mcpSkills?.generation(inv.server) ?? 0
  const probe = () => refresh(session, { probeStdioServer: inv.server })
  const resolveOffer = async () => {
    if (selected) {
      session.mcpSkills ??= new S.ClaudeMcpSkills()
      const revision = generation()
      const offer = await resolveFirstClaudeSkill(session, inv, selected, meta.account, signal)
      if (isCommand()) {
        return
      }
      if (!offer || revision !== generation()) {
        throw unavailable()
      }
      session.mcpSkills.retainFirstOffer(inv.name, offer)
      return { offer, revision }
    }
    const checked = session.mcpSkills?.hasCheckedServer(inv.server)
    if (session.connection?.mcp && !offerOf() && !checked) {
      await skillTools.boundedRefresh(probe, signal)
    }
    const offer = offerOf()
    if (!offer && formerOf()) {
      throw unavailable()
    }
    return offer && { offer, revision: generation() }
  }
  const resolved = await resolveOffer()
  if (!resolved || isCommand()) {
    return pass()
  }
  let offer: S.McpSkillOffer | undefined = resolved.offer
  const { revision } = resolved
  const load = (current: S.McpSkillOffer) =>
    current.readThroughClaude
      ? waitForPromiseWithSignal(current.readThroughClaude(current.entry, signal), signal)
      : read(current.server, current.entry, signal)
  let markdown: string
  try {
    try {
      markdown = await load(offer)
    } catch (firstError) {
      if (
        offer.readThroughClaude ||
        !(firstError instanceof E.McpSkillVerificationError) ||
        signal?.aborted
      ) {
        throw firstError
      }
      invalidate(offer.server.name)
      if (generation() !== revision || !(await skillTools.boundedRefresh(probe, signal))) {
        throw unavailable()
      }
      offer = offerOf()
      if (!offer || generation() !== revision) {
        throw skillNoLongerOffered(inv.name, inv.server)
      }
      markdown = await load(offer)
    }
  } catch (error) {
    if (signal?.aborted || error instanceof ClaudeDispatchContentError) {
      throw signal?.aborted ? signal.reason : error
    }
    if (isCommand()) {
      return pass()
    }
    if (offer?.readThroughClaude) {
      throw unavailable()
    }
    const reason = errorMessage(error)
    throw skillUnavailable(
      `MCP skill ${inv.name} could not be loaded`,
      `The skill /${inv.name} couldn’t be loaded from ${offer.server.name}: ${reason}`
    )
  }
  if (isCommand()) {
    return pass()
  }
  const loaded = offer
  const validate = () => {
    const current = offerOf()
    if (
      generation() !== revision ||
      (selected && session.atRestMcpSkills?.get(inv.name) === null) ||
      !current?.readThroughClaude ||
      current.target !== loaded.target ||
      current.entry.description !== loaded.entry.description
    ) {
      throw unavailable()
    }
  }
  if (loaded.readThroughClaude) {
    validate()
  } else if (!offerOf()) {
    if (formerOf() === undefined) {
      return pass()
    }
    throw skillNoLongerOffered(inv.name, loaded.server.name)
  }
  const text = S.claudeMcpSkillPrompt(loaded, markdown, inv.request)
  return {
    content: [...content.slice(0, -1), { type: 'text', text }],
    clientComposed: true,
    ...(loaded.readThroughClaude ? { validate } : {})
  }
}
