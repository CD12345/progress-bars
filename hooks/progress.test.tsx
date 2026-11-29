import { expect, mock, test } from 'claude-code/testing'

import { guessFromLine, idsInCommand, parseBackgroundLaunch, parseLogTail, parseNotifications, parseProgress } from './parse'
import { bar } from './register'

const BAND = {
  plugin: 'progress-bars',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: true,
    maxRows: 10,
    bodyColumns: 110,
    scroll: { offset: 0, bodyRows: 10 },
    view: {},
  },
} as const

const DIR = 'C:/Temp/claude-progress/sid-1'
const OUT = 'C:\\Temp\\claude\\tasks\\bg1.output'

test('protocol parsing', async () => {
  const p = parseProgress('@name Train small\n@total 2500\n@at 250 step 250 loss=2.1\n')
  expect(p.name).toBe('Train small')
  expect(p.pct).toBe(10)
  expect(p.isGuess).toBe(false)
  expect(p.step).toBe('step 250 loss=2.1')

  const s = parseProgress('@ 3/4 copying c.bin\n@done\n')
  expect(s.pct).toBe(100)
  expect(s.ended).toBe('done')

  const restarted = parseProgress('@name a\n@done\n@name a again\n@step warming up\n')
  expect(restarted.ended).toBe(null)
  expect(restarted.pct).toBe(null)

  const logOnly = parseProgress('@task bg9\nEpoch 3/10\nloading batch\n')
  expect(logOnly.task).toBe('bg9')
  expect(logOnly.isGuess).toBe(true)
  expect(logOnly.pct).toBe(30)
  expect(logOnly.step).toBe('loading batch')

  expect(guessFromLine(' 45%|████▌     | 450/1000 [00:10<00:12]')?.pct).toBe(45)
  expect(guessFromLine('2026/11/02 12:00:01 started')).toBe(null)
  expect(guessFromLine('see src/a/b.ts')).toBe(null)
  expect(parseLogTail('a\nstep 1/4\r step 2/4\n\n').pct).toBe(50)

  expect(idsInCommand(`CLAUDE_PROGRESS_ID=train python x.py`)).toEqual(['train'])
  expect(idsInCommand(`$env:CLAUDE_PROGRESS_ID='dl'; ./go.ps1`)).toEqual(['dl'])
  expect(idsInCommand(`echo hi >> "$CLAUDE_PROGRESS_DIR/.progress_bg1"`)).toEqual(['bg1'])

  expect(
    parseBackgroundLaunch(`Command running in background with ID: bg1. Output is being written to: ${OUT}. You will be notified`),
  ).toEqual({ bgId: 'bg1', outputPath: OUT })

  const n = parseNotifications(
    '<task-notification>\n<task-id>bg1</task-id>\n<tool-use-id>tu1</tool-use-id>\n<status>completed</status>\n<summary>Background command "x" completed (exit code 3)</summary>\n</task-notification>',
  )
  expect(n).toEqual([{ taskId: 'bg1', toolUseId: 'tu1', status: 'completed', exitCode: 3 }])
})

const norm = (p: string) => p.replace(/\\/g, '/')

function world(on: Parameters<Parameters<typeof test>[1]>[1], raw: Record<string, string>) {
  const files = new Proxy(raw, { get: (t, k) => (typeof k === 'string' ? Object.entries(t).find(([p]) => norm(p) === norm(k))?.[1] : undefined) })
  const clock = mock.clock(on, { now: 1_000_000 })
  mock.env(on, { TEMP: 'C:\\Temp' })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'sid-1' }))
  on('env.set', () => ({ value: undefined }))
  on('fs.write', () => ({ value: undefined }))
  on('fs.list', (_, e) => ({
    value: Object.entries(raw)
      .filter(([p]) => norm(p).startsWith(norm(e.path) + '/'))
      .map(([p, t]) => ({ name: norm(p).slice(norm(e.path).length + 1), kind: 'file' as const, size: t.length, mtimeMs: clock.now(), isLink: false })),
  }))
  on('fs.stat', (_, e) =>
    files[e.path] === undefined
      ? Promise.reject(new Error('ENOENT'))
      : { value: { kind: 'file' as const, size: files[e.path]!.length, mtimeMs: clock.now(), isLink: false } },
  )
  on('fs.read', (_, e) => {
    const t = files[e.path]
    return t === undefined ? Promise.reject(new Error('ENOENT ' + e.path)) : { value: t }
  })
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })
  return clock
}

test('a background command with a log shows a guessed bar, then lingers 2s after it ends', async ($, on) => {
  const files: Record<string, string> = { [OUT]: 'starting\nstep 250/1000 loss=1.9\n' }
  const clock = world(on, files)
  on('tool.call', () => ({
    result: {},
    text: `Command running in background with ID: bg1. Output is being written to: ${OUT}. You will be notified when it completes`,
  }))
  on('prompt.submit', (_, e) => ({ text: e.text }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'python train.py', description: 'Train the model', run_in_background: true })
  await clock.advance(3000)

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /Train the model/ }))).toBeDefined()
  expect((await ui.find({ type: 'Text', text: /~25%/ }))).toBeDefined()
  expect((await ui.find({ type: 'Text', text: /step 250\/1000/ }))).toBeDefined()

  await $.prompt.submit({
    text: '<task-notification><task-id>bg1</task-id><status>completed</status><summary>done (exit code 0)</summary></task-notification>',
  })
  await clock.advance(800)
  expect((await ui.find({ type: 'Text', text: /✓/ }))).toBeDefined()
  expect((await ui.find({ type: 'Text', text: /100%/ }))).toBeDefined()

  await clock.advance(2500)
  expect((await ui.find({ type: 'Text', text: /engine/ }))).toBeDefined()
  await ui.unmount()
})

test('a .progress file replaces the generic row of the command that names it', async ($, on) => {
  const files: Record<string, string> = {
    [`${DIR}/.progress_train`]: '@name Training small.pt\n@total 2500\n@at 1000 step 1000 loss 1.42\n',
  }
  const clock = world(on, files)
  let finish: (() => void) | undefined
  on('tool.call', () => new Promise(r => (finish = () => r({ result: {}, text: 'ok' }))))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const call = $.tool.call({ tool: 'Bash', command: 'CLAUDE_PROGRESS_ID=train python nested_lm.py train 2500', description: 'Train' })
  await clock.advance(3000)

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /Training small\.pt/ }))).toBeDefined()
  expect((await ui.find({ type: 'Text', text: /^ +40%$/ }))).toBeDefined()
  expect((await ui.find({ type: 'Text', text: /^Train +$/ }))).toBeUndefined()

  finish?.()
  await call
  await clock.advance(800)
  expect((await ui.find({ type: 'Text', text: /✓/ }))).toBeDefined()
  await clock.advance(2500)
  expect((await ui.find({ type: 'Text', text: /engine/ }))).toBeDefined()
  await ui.unmount()
})

test('a background task with no measurable progress gets one nudge', async ($, on) => {
  const files: Record<string, string> = { [OUT]: 'listening on :8080\n' }
  const clock = world(on, files)
  on('tool.call', () => ({
    result: {},
    text: `Command running in background with ID: bg1. Output is being written to: ${OUT}.`,
  }))
  const submitted: string[] = []
  on('prompt.submit', (_, e) => {
    submitted.push(e.text)
    return { text: e.text }
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'npm run serve', description: 'Start dev server', run_in_background: true })
  await clock.advance(50_000)
  await clock.advance(50_000)

  const nudges = submitted.filter(t => t.includes('[progress-bars mod]'))
  expect(nudges.length).toBe(1)
  expect(nudges[0]).toContain('.progress_bg1')
})

test('the bar cluster keeps its width as the percentage grows, and × closes a row', async ($, on) => {
  const path = `${DIR}/.progress_dl`
  const files: Record<string, string> = { [path]: '@name Download\n@total 1000\n@at 5\n' }
  const clock = world(on, files)
  on('tool.call', () => new Promise(() => undefined)) // runs until the test ends

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  void $.tool.call({ tool: 'Bash', command: 'CLAUDE_PROGRESS_ID=dl ./fetch.sh', description: 'Fetch' })
  await clock.advance(3000)

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /^ {3}1%$/ }))).toBeDefined()

  files[path] += '@at 1000\n'
  await clock.advance(800)
  expect((await ui.find({ type: 'Text', text: /^ 100%$/ }))).toBeDefined()

  expect((await ui.find({ key: 'close:f:dl' }))?.text).toBe(' × ')
  await ui.press({ key: 'close:f:dl' })
  await clock.advance(800)
  expect((await ui.find({ type: 'Text', text: /Download/ }))).toBeUndefined()
  expect((await ui.find({ type: 'Text', text: /engine/ }))).toBeDefined()
  await ui.unmount()
})

test('a foreground command whose output quotes a launch line is not a background task', async ($, on) => {
  const clock = world(on, {})
  on('tool.call', () => ({ result: {}, text: `Command running in background with ID: bg1. Output is being written to: ${OUT}.` }))
  const submitted: string[] = []
  on('prompt.submit', (_, e) => {
    submitted.push(e.text)
    return { text: e.text }
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'cat hooks/progress.test.tsx', description: 'Show tests' })
  await clock.advance(100_000)
  expect(submitted.filter(t => t.includes('[progress-bars mod]')).length).toBe(0)
})

test('a long title is shown whole when the line has room for it', async ($, on) => {
  const name = 'Download and verify the full validation dataset' // 47 chars
  const files: Record<string, string> = { [`${DIR}/.progress_v`]: `@name ${name}\n@total 10\n@at 3 checking shard 3\n` }
  const clock = world(on, files)
  on('tool.call', () => new Promise(() => undefined))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  void $.tool.call({ tool: 'Bash', command: 'CLAUDE_PROGRESS_ID=v ./get.sh', description: 'Get' })
  await clock.advance(3000)

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: name }))?.text).toBe(name)
  expect((await ui.find({ type: 'Text', text: /^3\/10 checking shar…$/ }))).toBeDefined() // the step yields, not the title
  await ui.unmount()
})

test('the indeterminate bar is a third-wide block sweeping left to right, then wrapping', async () => {
  for (const w of [10, 16, 24]) {
    let lastEnd = -1
    let wraps = 0
    for (let f = 0; f < 60; f++) {
      const [before, filled, after] = bar(null, w, f, false)
      expect(before.length + filled.length + after.length).toBe(w)
      expect(filled.length).toBeLessThanOrEqual(Math.round(w / 3))
      const end = before.length + filled.length
      if (end < lastEnd) wraps += 1 // never moves left, except starting over
      lastEnd = end
    }
    expect(wraps).toBeGreaterThan(0)
  }
  // Mid-sweep the block is whole: 8 of 24 cells.
  expect(bar(null, 24, 6, false)[1].length).toBe(8)
})

test('a narrow terminal drops the percentage first, then halves the bar', async ($, on) => {
  const files: Record<string, string> = { [`${DIR}/.progress_n`]: '@name Build\n@total 10\n@at 4\n' }
  const clock = world(on, files)
  on('tool.call', () => new Promise(() => undefined))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  void $.tool.call({ tool: 'Bash', command: 'CLAUDE_PROGRESS_ID=n make', description: 'Make' })
  await clock.advance(3000)

  const at = (bodyColumns: number) => $.ui.mount({ ...BAND, props: { ...BAND.props, bodyColumns }, surface: 'terminal' })

  const wide = await at(110) // 24-cell bar, percentage shown
  expect((await wide.find({ type: 'Text', text: /^ +40%$/ }))).toBeDefined()
  expect((await wide.find({ type: 'Text', text: /^█+▌?$/ }))?.text).toBe('█'.repeat(9) + '▌')
  await wide.unmount()

  const mid = await at(45) // 10-cell bar would leave the title 16 cells: the percentage goes
  expect((await mid.find({ type: 'Text', text: /%/ }))).toBeUndefined()
  expect((await mid.find({ type: 'Text', text: /^█+$/ }))?.text).toBe('████')
  await mid.unmount()

  const narrow = await at(38) // still cramped without it: the bar halves to 5 cells
  expect((await narrow.find({ type: 'Text', text: /%/ }))).toBeUndefined()
  expect((await narrow.find({ type: 'Text', text: /^█+$/ }))?.text).toBe('██')
  expect((await narrow.find({ type: 'Text', text: /^░+$/ }))?.text).toBe('░░░')
  await narrow.unmount()
})
