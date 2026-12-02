import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Bg, BgItem } from './types'

const EMPTY: Bg = { items: [], hidden: false, autopilot: null, failedQueries: [] }
const bg = atom({ plugin: 'dual-agent-workflow', key: 'bg' } as const, EMPTY, { shape: 'bg-3' })
export const WEB_RULE =
  'Search the web through Codex: run `codex --search exec --sandbox read-only --ephemeral --skip-git-repo-check -o <scratchpad>/web-<topic>.md "<question; cite URLs>"` with run_in_background and the description "Codex web search: <query>", one new file per lookup; read the file only after codex exits 0. After that search fails, retry this WebSearch as "codex-failed: <the same query>".'
export const FAILED = 'codex-failed: '

const mins = (ms: number) => (ms < 60000 ? `${Math.max(1, Math.round(ms / 1000))}s` : `${Math.round(ms / 60000)}m`)

type Task = { id: string; status: string; description: string; command?: string }

// The engine lists in-flight background work when a turn stops: the moment the terminal looks idle.
// Read there, not by wrapping shell calls, which would turn off moving them to the background.
async function syncTasks($: EngineInterface, tasks: Task[] | undefined) {
  if (!tasks) return
  const now = await $.clock.now()
  await update($, bg, s => {
    const live = tasks.filter(x => x.status === 'running' || x.status === 'pending')
    const items: BgItem[] = live.map(x => ({
      id: x.id,
      kind: 'task',
      label: (x.description || x.command || 'task').slice(0, 40),
      startedAt: s.items.find(i => i.id === x.id)?.startedAt ?? now,
    }))
    const agents = s.items.filter(i => i.kind === 'agent' && !items.some(t => t.id === i.id))
    const isNew = items.some(i => !s.items.some(o => o.id === i.id))
    return { ...s, items: [...items, ...agents], hidden: isNew ? false : s.hidden }
  })
}

// A backgrounded Bash call returns at once with its task id: show it mid-turn, not only at turn end.
async function startedTask($: EngineInterface, e: any) {
  const id = e.tool_response?.backgroundTaskId
  if (e.tool_name !== 'Bash' || typeof id !== 'string') return
  const now = await $.clock.now()
  const label = String(e.tool_input?.description || e.tool_input?.command || 'task').slice(0, 40)
  await update($, bg, s =>
    s.items.some(i => i.id === id)
      ? s
      : { ...s, items: [...s.items, { id, kind: 'task', label, startedAt: now }], hidden: false },
  )
}

// Subagents are live in $.agent.list(), so they also show after an interrupted turn.
async function syncAgents($: EngineInterface) {
  const now = await $.clock.now()
  const running = (await $.agent.list()).filter(a => a.status === 'running')
  await update($, bg, s => {
    const tasks = s.items.filter(i => i.kind === 'task' && !running.some(a => a.id === i.id))
    const agents: BgItem[] = running.map(a => ({
      id: a.id,
      kind: 'agent',
      label: a.description.slice(0, 40),
      startedAt: s.items.find(i => i.id === a.id)?.startedAt ?? now,
    }))
    const isNew = agents.some(i => !s.items.some(o => o.id === i.id))
    return { ...s, items: [...tasks, ...agents], hidden: isNew ? false : s.hidden }
  })
}

// An autopilot run Codex drives in its own terminal. shortcut: liveness is "an active step and the
// run's files written in the last 30 min"; a phase quiet for longer drops until autopilot writes again.
const ACTIVE = ['dispatched', 'implement', 'rework', 'verify', 'close']
const LIVE_MS = 30 * 60 * 1000
const STEP = { dispatched: 'starting', implement: 'implementing', rework: 'reworking', verify: 'verifying', close: 'closing' }
async function syncAutopilot($: EngineInterface) {
  let line: string | null = null
  try {
    const s = JSON.parse(String(await $.fs.read('.codex/autopilot/status.json')))
    if (s.state === 'running' && ACTIVE.includes(s.step)) {
      const files = ['.codex/autopilot/status.json', `.codex/autopilot/${s.slug}.log`]
      const stamps = await Promise.all(files.map(p => $.fs.stat(p).then(x => x.mtimeMs, () => 0)))
      if ((await $.clock.now()) - Math.max(...stamps) < LIVE_MS) {
        line = [s.slug, s.phase && `phase ${s.phase}`, STEP[s.step as keyof typeof STEP]].filter(Boolean).join(' · ')
      }
    }
  } catch {
    line = null // no run file: no autopilot run
  }
  await update($, bg, s => ({ ...s, autopilot: line, hidden: line && !s.autopilot ? false : s.hidden }))
}

// A task-notification removes its task. A failed "Codex web search: <query>" (the engine's own
// <status> tag) grants one WebSearch fallback for that query only.
async function finished($: EngineInterface, text: string) {
  const ids = [...text.matchAll(/<task-id>([^<]+)<\/task-id>/g)].map(m => m[1].trim())
  const isFailed = /<status>failed<\/status>/.test(text)
  const query = isFailed ? /<summary>[^<]*"Codex web search: ([^"<]+)"/.exec(text)?.[1]?.trim() : undefined
  await update($, bg, s => ({
    ...s,
    items: s.items.filter(i => !ids.includes(i.id)),
    failedQueries: query ? [...s.failedQueries, query].slice(-20) : s.failedQueries,
  }))
}

// Takes one recorded failure for this query, in a single state write.
async function takeFailure($: EngineInterface, query: string) {
  let granted = false
  await update($, bg, s => {
    const at = s.failedQueries.indexOf(query)
    granted = at >= 0
    return granted ? { ...s, failedQueries: s.failedQueries.filter((_, i) => i !== at) } : s
  })
  return granted
}

// A band failure never blocks the call it watched.
const passOn = ($: EngineInterface, e: any, next: (e: any) => any) => next(e)

export const register: Register = on => {
  let hasCodex = false

  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'bg-band', description: 'Show or hide the background activity band' })
    try {
      hasCodex = (await $.process.run(['codex', '--version'])).exitCode === 0
    } catch {
      hasCodex = false
    }
    // Also redraws the elapsed times.
    $.clock.every(3000, async () => {
      await syncAgents($)
      await syncAutopilot($)
    })
    return next(e)
  })

  on('command.run', { command: 'bg-band' }, async $ => {
    const s = await update($, bg, s => ({ ...s, hidden: !s.hidden }))
    if (s.hidden) return { text: 'Background band hidden.' }
    const idle = s.items.length === 0 && !s.autopilot
    return { text: idle ? 'Background band shown — nothing running right now.' : 'Background band shown.' }
  })

  // WebFetch of a known URL stays. "codex-failed: <query>" passes once per recorded failure of that query.
  on('tool.call', { tool: 'WebSearch' }, async ($, e, next) => {
    if (!hasCodex) return next(e)
    if (!e.query.startsWith(FAILED)) return { deny: WEB_RULE }
    const query = e.query.slice(FAILED.length).trim()
    return (await takeFailure($, query))
      ? next({ ...e, query })
      : { deny: `No failed Codex web search is recorded for this query. ${WEB_RULE}` }
  }).catch(passOn)

  on('classic.Stop', async ($, e, next) => (await syncTasks($, e.background_tasks), next(e))).catch(passOn)
  on('classic.PostToolUse', async ($, e, next) => {
    const r = await next(e)
    await startedTask($, e)
    return r
  }).catch(passOn)
  on('classic.SubagentStop', async ($, e, next) => (await syncTasks($, e.background_tasks), next(e))).catch(passOn)

  on('prompt.submit', async ($, e, next) => {
    if (e.origin.kind === 'task-notification') await finished($, e.text)
    return next(e)
  }).catch(passOn)

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const s = await read($, bg)
    const n = s.items.length + (s.autopilot ? 1 : 0)
    if (s.hidden || n === 0) return next(e)
    const now = await $.clock.now()
    const rows = s.items.map(i => ({
      key: i.id,
      tag: i.kind === 'agent' ? 'agent' : 'shell',
      label: i.label,
      time: mins(now - i.startedAt),
    }))
    if (s.autopilot) rows.unshift({ key: 'autopilot', tag: 'codex', label: `autopilot ${s.autopilot}`, time: '' })
    const MAX = 4
    const { Box, Button, Text } = $.ui.resolve(e)
    return (
      <Box flexDirection="column">
        <Box>
          <Text bold>⟳ {n} running in background  </Text>
          <Button key="hide" label="hide" plain dimColor role="dismiss" onPress={() => update($, bg, x => ({ ...x, hidden: true }))} />
        </Box>
        {rows.slice(0, MAX).map(r => (
          <Box key={r.key}>
            <Text dimColor>  {r.tag.padEnd(6)}</Text>
            <Text>{r.label}</Text>
            <Text dimColor>{r.time ? `  ${r.time}` : ''}</Text>
          </Box>
        ))}
        {rows.length > MAX ? <Text dimColor>  +{rows.length - MAX} more</Text> : null}
      </Box>
    )
  })
}
