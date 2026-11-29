import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Row, ShellTask, View } from '../types'
import {
  idsInCommand,
  parseBackgroundLaunch,
  parseLogTail,
  parseNotifications,
  parseProgress,
} from './parse'
import type { LogTail, Parsed } from './parse'

type $ = EngineInterface

const tasksAtom = atom({ plugin: 'progress-bars', key: 'tasks' } as const, [] as ShellTask[], {
  shape: 'tasks-1',
})
const viewAtom = atom({ plugin: 'progress-bars', key: 'view' } as const, { rows: [], frame: 0 } as View, {
  shape: 'view-1',
})
const dismissedAtom = atom(
  { plugin: 'progress-bars', key: 'dismissed' } as const,
  {} as Record<string, number>,
  { shape: 'dismissed-1' },
)

const TICK_MS = 400
const LINGER_MS = 2000 // keep a finished row this long
const MIN_SHOW_MS = 2000 // don't flash commands shorter than this
const STALE_MS = 10 * 60 * 1000 // an unlinked progress file untouched this long is hidden
const MAX_ROWS = 3
const PREFIX = '.progress_'

const PROTOCOL = `# Progress reporting (progress-bars mod)
The person sees live progress bars above the prompt for running shell commands. Make any command likely to run longer than ~15s (training, builds, downloads, test suites, batch jobs) report progress; skip it for quick commands.
- Progress files live in the directory named by env var CLAUDE_PROGRESS_DIR (bash "$CLAUDE_PROGRESS_DIR", PowerShell $env:CLAUDE_PROGRESS_DIR, Python os.environ["CLAUDE_PROGRESS_DIR"]), one file per task: .progress_<id>, <id> a short unique slug [A-Za-z0-9_.-].
- Put the id in the command line so the bar is tied to the command: \`CLAUDE_PROGRESS_ID=train python train.py\` (bash) or \`$env:CLAUDE_PROGRESS_ID='train'; python train.py\` (PowerShell); a script reads CLAUDE_PROGRESS_ID to find its file.
- Start the file fresh (overwrite), then append lines and flush each one. Last value wins; a line not starting with @ is a log line, and the newest one shows as the current step:
  @name <title>       task title
  @total <N>          total work units
  @at <n>[/<N>] [text] units done (or @pct <0-100> [text])
  @step <text>        what it is doing now
  @ <n>/<N> <text>    shorthand for progress + step (also "@ 42% <text>")
  @task <id>          this file reports on another task (background task id or tool_use_id): for watcher/attach scripts
  @done [text] | @fail <reason>   last line
- Unknown length: skip @at/@pct (the bar shows as indeterminate; @step still shows). Estimate a total when you reasonably can.
- Keep the file small (progress lines, not the full log; over 4 MiB it is ignored).
- Python helper: \`P=os.path.join(os.environ.get("CLAUDE_PROGRESS_DIR","."), ".progress_"+os.environ.get("CLAUDE_PROGRESS_ID","task")); prog=lambda s: open(P,"a").write(s+"\\n")\`. Bash: \`p(){ echo "$*" >> "$CLAUDE_PROGRESS_DIR/.progress_$CLAUDE_PROGRESS_ID"; }\`.`

type FileInfo = { id: string; mtimeMs: number; size: number; firstSeen: number; parsed: Parsed }
type LogInfo = { mtimeMs: number; size: number; tail: LogTail }

const slash = (p: string) => p.replace(/\\/g, '/')
const firstLine = (s: string) => (s.split('\n')[0] ?? '').trim()

let nudgeMode = 'auto'
let nudgeAfterMs = 45_000

// Module state: caches only. Anything that must survive a reload is in $.state.
let progressDir = ''
let turnRunning = false
let busy = false
let lastViewKey = ''
let frame = 0
const files = new Map<string, FileInfo>()
const logs = new Map<string, LogInfo>()

function setTask(s: $, id: string, fn: (t: ShellTask) => ShellTask) {
  return update(s, tasksAtom, list => list.map(t => (t.id === id ? fn(t) : t)))
}

async function scanFiles(s: $, now: number): Promise<FileInfo[]> {
  if (!progressDir) return []
  const entries = await s.fs.list(progressDir).catch(() => [])
  const seen: FileInfo[] = []
  for (const ent of entries) {
    if (ent.kind !== 'file' || !ent.name.startsWith(PREFIX)) continue
    const id = ent.name.slice(PREFIX.length)
    if (!id) continue
    const prev = files.get(id)
    if (prev && prev.mtimeMs === ent.mtimeMs && prev.size === ent.size) {
      seen.push(prev)
      continue
    }
    let parsed: Parsed
    if (ent.size > 4_000_000) {
      parsed = { name: null, pct: null, isGuess: false, count: null, step: 'progress file over 4 MiB', task: null, ended: null }
    } else {
      const text = await s.fs.read(`${progressDir}/${ent.name}`).catch(() => null)
      if (text === null) continue
      parsed = parseProgress(text)
    }
    const info: FileInfo = { id, mtimeMs: ent.mtimeMs, size: ent.size, firstSeen: prev?.firstSeen ?? now, parsed }
    files.set(id, info)
    seen.push(info)
  }
  return seen
}

async function tailLog(s: $, path: string): Promise<LogTail | null> {
  const st = await s.fs.stat(path).catch(() => null)
  if (!st) return null
  const prev = logs.get(path)
  if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size) return prev.tail
  if (st.size > 4_000_000) {
    const tail = { last: `log ${(st.size / 1e6).toFixed(1)} MB`, pct: null, count: null }
    logs.set(path, { mtimeMs: st.mtimeMs, size: st.size, tail })
    return tail
  }
  const text = await s.fs.read(path).catch(() => null)
  if (text === null) return prev?.tail ?? null
  const tail = parseLogTail(text)
  logs.set(path, { mtimeMs: st.mtimeMs, size: st.size, tail })
  return tail
}

async function nudge(s: $, t: ShellTask, tail: LogTail | null, now: number) {
  const secs = Math.round((now - t.startedAt) / 1000)
  const text =
    `[progress-bars mod] Background task ${t.bgId} ("${t.name}") has run ${secs}s with no progress reporting. ` +
    `Its output file is ${t.outputPath ?? '(unknown)'}` +
    (tail?.last ? `; its last line: ${JSON.stringify(tail.last.slice(0, 200))}. ` : '. ') +
    `If progress can be inferred from that output (step/epoch counts, percentages, files processed, a known amount of work), ` +
    `start a small background watcher that polls the output file every 2-5s and writes "$CLAUDE_PROGRESS_DIR/.progress_${t.bgId}" ` +
    `using the progress protocol: first line "@task ${t.bgId}", then @name, @at n/N or @pct, @step. ` +
    `Launch it with CLAUDE_PROGRESS_ID=${t.bgId} in the command, make it exit by itself once the output file stops changing for 10 minutes, ` +
    `and stop it when the task's completion notification arrives. Never touch or restart the original task. ` +
    `If nothing meaningful can be measured (a server, a job of unknowable length), do nothing and reply only "ok".`
  if (turnRunning || nudgeMode === 'note') {
    await s.session.append({ message: { type: 'user', content: [{ type: 'text', text }] } }).catch(() => undefined)
  } else {
    void s.prompt.submit({ text })
  }
}

async function tick(s: $) {
  if (busy) return
  busy = true
  try {
    const now = await s.clock.now()
    const fileList = await scanFiles(s, now)
    const tasks = await read(s, tasksAtom)

    // Link progress files to tasks: @task <bgId|tool_use_id> first, then ids named in the command.
    const byKey = new Map<string, ShellTask>()
    for (const t of tasks) {
      byKey.set(t.id, t)
      if (t.bgId) byKey.set(t.bgId, t)
    }
    const covered = new Set<string>() // task ids a progress file speaks for
    const rows: Row[] = []

    for (const f of fileList) {
      const target = f.parsed.task ? byKey.get(f.parsed.task) : undefined
      const writers = tasks.filter(t => t.progressIds.includes(f.id))
      for (const w of writers) covered.add(w.id)
      if (target) covered.add(target.id)
      const owner = target ?? writers[writers.length - 1]

      let endedAt: number | null = null
      let ok: boolean | null = null
      if (f.parsed.ended) {
        endedAt = f.mtimeMs
        ok = f.parsed.ended === 'done'
      } else if (owner?.endedAt) {
        endedAt = owner.endedAt
        ok = owner.ok
      } else if (!owner && now - f.mtimeMs > STALE_MS) {
        continue
      }
      if (endedAt !== null && now - endedAt > LINGER_MS) continue

      rows.push({
        key: `f:${f.id}`,
        name: f.parsed.name ?? owner?.name ?? f.id,
        pct: endedAt !== null && ok ? 100 : f.parsed.pct,
        isGuess: f.parsed.isGuess,
        count: f.parsed.count,
        step: f.parsed.step ?? '',
        startedAt: owner?.startedAt ?? f.firstSeen,
        endedAt,
        ok,
        now,
      })
    }

    const keep: string[] = []
    for (const t of tasks) {
      const done = t.endedAt !== null
      if (done && now - (t.endedAt ?? 0) > 10_000) continue // forget it
      keep.push(t.id)
      if (covered.has(t.id)) continue
      const ran = (t.endedAt ?? now) - t.startedAt
      if (ran < MIN_SHOW_MS) continue
      if (done && now - (t.endedAt ?? 0) > LINGER_MS) continue

      const tail = t.outputPath ? await tailLog(s, t.outputPath) : null
      rows.push({
        key: `t:${t.id}`,
        name: t.name,
        pct: done && t.ok ? 100 : tail?.pct ?? null,
        isGuess: tail?.pct != null,
        count: tail?.count ?? null,
        step: tail?.last ?? (t.bgId ? 'background' : ''),
        startedAt: t.startedAt,
        endedAt: t.endedAt,
        ok: t.ok,
        now,
      })

      // No progress file and nothing guessable: ask Claude to attach a watcher.
      const isWatcher = t.progressIds.length > 0 || /CLAUDE_PROGRESS/.test(t.command)
      if (
        nudgeMode !== 'off' &&
        !done &&
        t.bgId &&
        !t.nudged &&
        !isWatcher &&
        now - t.startedAt >= nudgeAfterMs &&
        tail?.pct == null
      ) {
        await setTask(s, t.id, x => ({ ...x, nudged: true }))
        await nudge(s, t, tail, now)
      }
    }
    if (keep.length !== tasks.length) {
      const set = new Set(keep)
      await update(s, tasksAtom, list => list.filter(t => set.has(t.id) || t.endedAt === null))
    }

    // Rows the person closed stay hidden while the same run is on screen; a
    // fresh run under the same key (new startedAt) shows again.
    const dismissed = await read(s, dismissedAtom)
    const live = Object.keys(dismissed).filter(k => rows.some(r => r.key === k && r.startedAt === dismissed[k]))
    if (live.length !== Object.keys(dismissed).length) {
      await update(s, dismissedAtom, d => Object.fromEntries(live.map(k => [k, d[k] ?? 0])))
    }
    const visible = rows.filter(r => dismissed[r.key] !== r.startedAt)

    visible.sort((a, b) => a.startedAt - b.startedAt)
    const shown = visible.slice(-MAX_ROWS)
    const animating = shown.some(r => r.endedAt === null)
    // Seconds resolution is enough for the elapsed column; frames only while something runs.
    const viewKey = JSON.stringify(shown.map(r => ({ ...r, now: Math.floor(r.now / 1000) })))
    if (animating) frame += 1
    if (viewKey !== lastViewKey || animating) {
      lastViewKey = viewKey
      await update(s, viewAtom, () => ({ rows: shown, frame }))
    }
  } catch {
    // a bad tick is skipped; the next one tries again
  } finally {
    busy = false
  }
}

// Every shell call is tracked, cooperative or not.
async function trackShell<R extends { text?: string; isError?: true; deny?: string }>(
  s: $,
  call: { tool_use_id: string; tool: string; command: string; description?: string; background?: boolean },
  run: () => Promise<R>,
): Promise<R> {
  const startedAt = await s.clock.now()
  const command = call.command ?? ''
  const task: ShellTask = {
    id: call.tool_use_id,
    tool: call.tool,
    name: (call.description?.trim() || firstLine(command)).slice(0, 80),
    command: command.slice(0, 4000),
    startedAt,
    endedAt: null,
    ok: null,
    bgId: null,
    outputPath: null,
    progressIds: idsInCommand(command),
    nudged: false,
  }
  await update(s, tasksAtom, list => [...list.filter(t => t.id !== task.id), task].slice(-50))
  let bg: ReturnType<typeof parseBackgroundLaunch> = null
  let ok = false
  try {
    const ran = await run()
    // Only a call sent to the background can launch one: a foreground command
    // whose output merely contains the launch text (cat of a test) must not.
    bg = call.background && ran.deny === undefined && !ran.isError ? parseBackgroundLaunch(ran.text ?? '') : null
    ok = ran.deny === undefined && ran.isError !== true
    return ran
  } finally {
    const now = await s.clock.now()
    await setTask(s, task.id, t =>
      bg ? { ...t, bgId: bg.bgId, outputPath: bg.outputPath } : { ...t, endedAt: now, ok },
    )
  }
}

export const register: Register = (on, options) => {
  nudgeMode = String(options.nudge ?? 'auto')
  nudgeAfterMs = Math.max(5, Number(options.nudgeAfterSeconds ?? 45)) * 1000

  on('session.start', async (s, e, next) => {
    const tmp = (await s.env.get('TEMP')) ?? (await s.env.get('TMPDIR')) ?? '/tmp'
    const sid = await s.session.id()
    progressDir = `${slash(tmp).replace(/\/$/, '')}/claude-progress/${sid}`
    await s.fs.write(`${progressDir}/.keep`, '').catch(() => undefined)
    await s.env.set('CLAUDE_PROGRESS_DIR', progressDir)
    s.clock.every(TICK_MS, () => void tick(s))
    return next(e)
  })

  on('prompt.compose', async (s, e, next) => {
    const r = await next(e)
    const hasShell = e.tools.some(t => t === 'Bash' || t === 'PowerShell')
    return hasShell
      ? { sections: [...r.sections, { id: 'progress-bars:protocol', text: PROTOCOL, scope: 'session' as const }] }
      : r
  })

  on('turn.start', (s, e, next) => {
    if (!e.agentId) turnRunning = true
    return next(e)
  })
  on('turn.complete', (s, e, next) => {
    if (!('agentId' in e) || !e.agentId) turnRunning = false
    return next(e)
  })

  on('tool.call', { tool: 'Bash' }, (s, e, next) =>
    trackShell(
      s,
      { tool_use_id: e.tool_use_id, tool: 'Bash', command: e.command, description: e.description, background: e.run_in_background === true },
      () => next(e),
    ),
  ).catch((s, e, next) => next(e))
  on('tool.call', { tool: 'PowerShell' }, (s, e, next) =>
    trackShell(
      s,
      { tool_use_id: e.tool_use_id, tool: 'PowerShell', command: e.command, description: e.description, background: e.run_in_background === true },
      () => next(e),
    ),
  ).catch((s, e, next) => next(e))

  // Background task stopped by Claude.
  on('tool.call', { tool: 'TaskStop' }, async (s, e, next) => {
    const ran = await next(e)
    const id = e.task_id ?? e.shell_id
    if (id) {
      const now = await s.clock.now()
      await update(s, tasksAtom, list =>
        list.map(t => (t.bgId === id && t.endedAt === null ? { ...t, endedAt: now, ok: false } : t)),
      )
    }
    return ran
  }).catch((s, e, next) => next(e))

  // Background task finished: the engine delivers a <task-notification> prompt.
  on('prompt.submit', async (s, e, next) => {
    if (e.origin?.kind === 'task-notification' || e.text.includes('<task-notification>')) {
      const notes = parseNotifications(e.text)
      if (notes.length > 0) {
        const now = await s.clock.now()
        await update(s, tasksAtom, list =>
          list.map(t => {
            const n = notes.find(x => (x.taskId && x.taskId === t.bgId) || (x.toolUseId && x.toolUseId === t.id))
            if (!n || t.endedAt !== null) return t
            const ok = n.status === 'completed' && (n.exitCode === null || n.exitCode === 0)
            return { ...t, endedAt: now, ok }
          }),
        )
      }
    }
    return next(e)
  }).catch((s, e, next) => next(e))

  on('ui.render', { component: 'AbovePrompt' }, async (s, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const view = await read(s, viewAtom)
    if (view.rows.length === 0) return next(e)
    const { Box, Button, Text } = s.ui.resolve(e)
    const cols = Math.max(30, e.props.bodyColumns)
    // Right-hand cluster, every cell reserved: "  1m05s ████░░░░ ~100% × "
    // (the spaces around × belong to the button, so they are clickable too).
    // Left side: the cells up to the bar, less the glyph and one spare cell at
    // the end so the line never touches the terminal's last column (that wraps).
    // When the left side would be too cramped for a title, the cluster gives
    // way: first the percentage goes, then the bar shrinks to half its width.
    let barW = cols >= 100 ? 24 : cols >= 70 ? 16 : 10
    let showPct = true
    const rightOf = () => SECS_W + 1 + barW + (showPct ? 1 + PCT_W : 0) + CLOSE.length
    const leftOf = () => cols - rightOf() - 1 - 2
    if (leftOf() < MIN_LEFT) showPct = false
    if (leftOf() < MIN_LEFT) barW = Math.ceil(barW / 2)
    const rightW = rightOf()
    const leftW = Math.max(0, leftOf())
    const oneLine = (t: string) => t.replace(/\s+/g, ' ').trim()
    const stepOf = (r: Row) => oneLine(r.count && !r.step.includes(r.count) ? `${r.count} ${r.step}` : r.step)

    const close = async (r: Row) => {
      await update(s, dismissedAtom, d => ({ ...d, [r.key]: r.startedAt }))
      lastViewKey = '' // let the next tick redraw from scratch
      await update(s, viewAtom, v => ({ ...v, rows: v.rows.filter(x => x.key !== r.key) }))
    }

    return (
      <Box flexDirection="column">
        {view.rows.map(r => {
          const done = r.endedAt !== null
          const color = done ? (r.ok ? 'success' : 'error') : 'claude'
          const glyph = done ? (r.ok ? '✓ ' : '✗ ') : `${SPIN[view.frame % SPIN.length]} `
          const [before, filled, after] = bar(r.pct, barW, view.frame, done)
          const secs = Math.max(0, Math.round(((r.endedAt ?? r.now) - r.startedAt) / 1000))
          const step = stepOf(r)
          // The title takes what it needs of this row's space; the step gets the
          // rest. The title is cut only when it alone reaches the bar.
          const name = oneLine(r.name)
          const nameW = Math.min(name.length, leftW)
          const stepW = Math.max(0, leftW - nameW - 1)
          return (
            <Box key={r.key} flexDirection="row" width={cols}>
              <Box flexDirection="row" flexGrow={1} flexShrink={1}>
                <Text color={color}>{glyph}</Text>
                <Text weight="semibold">{fit(name, nameW)}</Text>
                <Text>{nameW < leftW ? ' ' : ''}</Text>
                <Text dimColor>{fit(step, stepW)}</Text>
              </Box>
              <Box flexDirection="row" flexShrink={0} width={rightW}>
                <Text dimColor>{fmtSecs(secs).padStart(SECS_W)}</Text>
                <Text> </Text>
                <Text dimColor>{before}</Text>
                <Text color={color}>{filled}</Text>
                <Text dimColor>{after}</Text>
                {showPct ? <Text> </Text> : null}
                {showPct ? <Text>{pctText(r.pct, r.isGuess, done)}</Text> : null}
                <Button key={`close:${r.key}`} label={CLOSE} plain dimColor role="dismiss" onPress={() => close(r)} />
              </Box>
            </Box>
          )
        })}
      </Box>
    )
  })
}

const SECS_W = 6 // "59m59s", "23h59m"
const PCT_W = 5 // "~100%"
const CLOSE = ' × ' // the close button's whole hit area
const MIN_LEFT = 20 // cells a title (and step) should have before the bar gives way

/** The percentage, always exactly PCT_W cells, right-aligned. */
function pctText(pct: number | null, isGuess: boolean, done: boolean): string {
  const t = pct === null ? (done ? '' : '··') : `${isGuess ? '~' : ''}${Math.round(Math.max(0, Math.min(100, pct)))}%`
  return t.padStart(PCT_W).slice(-PCT_W)
}

const SPIN = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
const EIGHTHS = ['', '▏', '▎', '▍', '▌', '▋', '▊', '▉']

/**
 * [empty before, filled, empty after] of a bar `w` cells wide, always `w` cells
 * in all. Indeterminate: a block a third of the bar wide sweeps left to right,
 * sliding in at the left edge and out at the right, then starts over.
 */
export function bar(pct: number | null, w: number, frame: number, done: boolean): [string, string, string] {
  if (pct === null) {
    if (done) return ['', '', '░'.repeat(w)]
    const block = Math.max(1, Math.round(w / 3))
    const speed = Math.max(1, Math.round(w / 12)) // cells per frame: a sweep takes ~12 frames whatever the width
    const lead = ((frame * speed) % (w + block)) // the block's right edge, 0..w+block-1
    const start = Math.max(0, lead - block)
    const end = Math.min(w, lead)
    return ['░'.repeat(start), '█'.repeat(end - start), '░'.repeat(w - end)]
  }
  const cells = (Math.max(0, Math.min(100, pct)) / 100) * w
  const full = Math.floor(cells)
  const part = EIGHTHS[Math.floor((cells - full) * 8)] ?? ''
  const filled = '█'.repeat(full) + part
  return ['', filled, '░'.repeat(Math.max(0, w - full - (part ? 1 : 0)))]
}

function fit(s: string, w: number): string {
  if (w <= 0) return ''
  const one = s.replace(/\s+/g, ' ')
  return one.length > w ? `${one.slice(0, Math.max(0, w - 1))}…` : one.padEnd(w)
}

function fmtSecs(n: number): string {
  if (n < 60) return `${n}s`
  if (n < 3600) return `${Math.floor(n / 60)}m${String(n % 60).padStart(2, '0')}s`
  return `${Math.floor(n / 3600)}h${String(Math.floor((n % 3600) / 60)).padStart(2, '0')}m`
}
