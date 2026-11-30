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
// shortcut: a shell task started in a turn the user interrupted shows from the next turn's end;
// the engine exposes no live shell-task list to a mod.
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
async function syncAutopilot($: EngineInterface) {
  let line: string | null = null
  try {
    const s = JSON.parse(String(await $.fs.read('.codex/autopilot/status.json')))
    if (s.state === 'running' && ACTIVE.includes(s.step)) {
      const files = ['.codex/autopilot/status.json', `.codex/autopilot/${s.slug}.log`]
      const stamps = await Promise.all(files.map(p => $.fs.stat(p).then(x => x.mtimeMs, () => 0)))
      if ((await $.clock.now()) - Math.max(...stamps) < LIVE_MS) {
        line = `autopilot ${s.slug} ${s.step}${s.phase ? ` p${s.phase}` : ''}`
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
    return { text: s.hidden ? 'Background band hidden.' : 'Background band shown.' }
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
    const parts = s.items.map(i => `${i.label} ${mins(now - i.startedAt)}`)
    if (s.autopilot) parts.unshift(s.autopilot)
    const shown = parts.slice(0, 3).join(' · ') + (parts.length > 3 ? ` · +${parts.length - 3}` : '')
    const { Box, Button, Text } = $.ui.resolve(e)
    return (
      <Box>
        <Text dimColor>⟳ {n} running · {shown} </Text>
        <Button key="hide" label="×" onPress={() => update($, bg, x => ({ ...x, hidden: true }))} />
      </Box>
    )
  })
}
