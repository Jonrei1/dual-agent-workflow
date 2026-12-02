import { expect, mock, test } from 'claude-code/testing'

const BAND = { plugin: 'dual-agent-workflow', component: 'AbovePrompt', props: {} } as const
const task = (id: string, description: string) => ({ id, type: 'shell', status: 'running', description })
let searched: string[] = []
let agents: any[] = []
let status = '{}'
let mtime = 0

async function start($: any, on: any, codex = true) {
  searched = []
  agents = []
  status = '{}'
  mtime = 0
  on('command.register', () => ({ value: { command: 'bg-band' } }))
  on('process.run', () => ({ value: { exitCode: codex ? 0 : 1, stdout: '', stderr: '' } }))
  on('agent.list', () => ({ value: agents }))
  on('fs.read', () => ({ value: status }))
  on('fs.stat', () => ({ value: { kind: 'file', size: 1, mtimeMs: mtime, isLink: false } }))
  const clock = mock.clock(on)
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('prompt.submit', (_: any, e: any) => ({ text: e.text }))
  on('classic.Stop', () => ({}))
  on('classic.PostToolUse', () => ({}))
  on('command.run', () => ({ text: 'engine' }))
  on('tool.call', (_: any, e: any) => (searched.push(e.query), { result: {} }))
  on('ui.render', ($: any, e: any) => { const { Text } = $.ui.resolve(e); return <Text>engine</Text> })
  await $.session.start({ cwd: '/', surface: 'vscode', isInteractive: true })
  return clock
}
const stop = ($: any, tasks: any[]) => $.classic.Stop({ stop_hook_active: false, background_tasks: tasks })
const notify = ($: any, text: string) => $.prompt.submit({ text, origin: { kind: 'task-notification' }, wait: false } as any)
const note = (id: string, state: string, summary: string) =>
  `<task-notification><task-id>${id}</task-id><status>${state}</status><summary>${summary}</summary></task-notification>`
const bandText = async ($: any, surface: 'vscode' | 'desktop' = 'vscode') => {
  const ui = await $.ui.mount({ ...BAND, surface })
  const header = await ui.find({ type: 'Text', text: /running/ })
  const text = header ? JSON.stringify(await ui.findAll({ type: 'Text' })) : ''
  return { ui, text }
}

test('background work listed at turn end shows until its notification', async ($, on) => {
  await start($, on)
  await stop($, [task('b1', 'Run code audit')])
  for (const surface of ['vscode', 'desktop'] as const) {
    const { ui, text } = await bandText($, surface)
    expect(text).toMatch(/1 running in background.*shell.*Run code audit.*1s/)
    await ui.unmount()
  }
  await notify($, note('b1', 'completed', 'done'))
  expect((await bandText($)).text).toBe('')
})

test('X hides the band and a new background task shows it again', async ($, on) => {
  await start($, on)
  await stop($, [task('b1', 'Run tests')])
  const first = await bandText($)
  await first.ui.press({ key: 'hide' })
  expect((await bandText($)).text).toBe('')
  await first.ui.unmount()
  await stop($, [task('b1', 'Run tests'), task('b2', 'Run audit')])
  expect((await bandText($)).text).toMatch(/2 running/)
})

test('a running subagent shows without a turn end (interrupted turn)', async ($, on) => {
  const clock = await start($, on)
  agents = [{ id: 'a1', description: 'Explore repo', type: 'Explore', status: 'running' }]
  await clock.advance(3000)
  expect((await bandText($)).text).toMatch(/1 running.*agent.*Explore repo/)
  agents = []
  await clock.advance(3000)
  expect((await bandText($)).text).toBe('')
})

test('an active autopilot run shows with no Claude task; an abandoned one does not', async ($, on) => {
  const clock = await start($, on)
  status = JSON.stringify({ slug: 'demo', state: 'running', step: 'implement', phase: '1' })
  mtime = clock.now()
  await clock.advance(3000)
  expect((await bandText($)).text).toMatch(/1 running.*codex.*autopilot demo · phase 1 · implementing/)
  await clock.advance(31 * 60 * 1000)
  expect((await bandText($)).text).toBe('')
  status = JSON.stringify({ slug: 'demo', state: 'running', step: 'verified', phase: '1' })
  mtime = clock.now()
  await clock.advance(3000)
  expect((await bandText($)).text).toBe('')
})

test('a backgrounded Bash call shows mid-turn, before any turn end', async ($, on) => {
  await start($, on)
  await $.classic.PostToolUse({
    tool_name: 'Bash',
    tool_input: { command: 'sleep 60', description: 'Wait for gates', run_in_background: true },
    tool_response: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'b9' },
    tool_use_id: 'u1',
  } as any)
  expect((await bandText($)).text).toMatch(/shell.*Wait for gates/)
  await notify($, note('b9', 'completed', 'done'))
  expect((await bandText($)).text).toBe('')
})

test('/bg-band says when nothing is running', async ($, on) => {
  await start($, on)
  await $.command.run({ command: 'bg-band', args: '' } as any)
  expect((await $.command.run({ command: 'bg-band', args: '' } as any)).text).toMatch(/nothing running/)
})

test('web search goes to Codex; a retry passes once, only for the query whose Codex search failed', async ($, on) => {
  await start($, on)
  const search = (query: string) => $.tool.call({ tool: 'WebSearch', query } as any)
  expect((await search('x')).deny).toMatch(/codex --search exec/)
  expect((await search('codex-failed: x')).deny).toMatch(/No failed Codex web search/)
  await notify($, note('c0', 'completed', 'Background command "Run tests" mentions Codex web search: x (exit code 1)'))
  await notify($, note('c1', 'completed', 'Background command "Codex web search: x" completed (exit code 0)'))
  expect((await search('codex-failed: x')).deny).toMatch(/No failed Codex web search/)
  await notify($, note('c2', 'failed', 'Background command "Codex web search: x" failed with exit code 1'))
  expect((await search('codex-failed: y')).deny).toMatch(/No failed Codex web search/)
  const [one, two] = await Promise.all([search('codex-failed: x'), search('codex-failed: x')])
  expect([one.deny, two.deny].filter(d => d === undefined)).toHaveLength(1)
  expect(searched).toEqual(['x'])
})

test('web search passes through when Codex is missing', async ($, on) => {
  await start($, on, false)
  expect((await $.tool.call({ tool: 'WebSearch', query: 'x' } as any)).deny).toBeUndefined()
})
