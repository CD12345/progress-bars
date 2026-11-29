// Pure parsing: the .progress protocol, log-tail guessing, command scanning.

export type Parsed = {
  name: string | null
  /** explicit progress 0..100 from @at/@pct/@total, else a guess from log lines */
  pct: number | null
  isGuess: boolean
  /** "250/2500" when known */
  count: string | null
  step: string | null
  /** @task <id>: the task this file reports on (attach / watcher scripts) */
  task: string | null
  ended: 'done' | 'fail' | null
}

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g

/** Strip ANSI escapes and control characters; keep the last \r-segment (tqdm-style redraws). */
export function cleanLine(raw: string): string {
  const segs = raw.replace(ANSI, '').split('\r')
  let seg = ''
  for (let i = segs.length - 1; i >= 0; i--) {
    const s = (segs[i] ?? '').trim()
    if (s) {
      seg = s
      break
    }
  }
  return seg.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').trim()
}

const num = (s: string | undefined): number | null => {
  if (s === undefined) return null
  const n = Number(s)
  return Number.isFinite(n) ? n : null
}

const clampPct = (n: number) => Math.max(0, Math.min(100, n))

/** Guess progress from one log line: a percentage first, else an n/N fraction. */
export function guessFromLine(line: string): { pct: number; count: string | null } | null {
  const pcts = [...line.matchAll(/(?<![\d.])(\d{1,3}(?:\.\d+)?)\s?%/g)]
  for (const m of pcts) {
    const n = num(m[1])
    if (n !== null && n <= 100) {
      const frac = fraction(line)
      return { pct: n, count: frac?.count ?? null }
    }
  }
  const frac = fraction(line)
  return frac ? { pct: frac.pct, count: frac.count } : null
}

function fraction(line: string): { pct: number; count: string } | null {
  // n/N not part of a date or path (no digit, '/', '.', ':' or '-' glued on either side)
  const re = /(?<![\d/.:\-\w])(\d+)\s?\/\s?(\d+)(?![\d/.:\-\w])/g
  for (const m of line.matchAll(re)) {
    const n = num(m[1])
    const total = num(m[2])
    if (n !== null && total !== null && total > 1 && n <= total) {
      return { pct: (n / total) * 100, count: `${n}/${total}` }
    }
  }
  return null
}

function splitLines(text: string): string[] {
  return text.split('\n')
}

/** Parse a .progress_<id> file. Directives start with '@'; any other line is a log line. */
export function parseProgress(text: string): Parsed {
  let name: string | null = null
  let total: number | null = null
  let at: number | null = null
  let explicit: number | null = null
  let count: string | null = null
  let step: string | null = null
  let task: string | null = null
  let ended: 'done' | 'fail' | null = null
  let guess: { pct: number; count: string | null } | null = null

  const setAt = (val: string) => {
    const m = /^(\d+(?:\.\d+)?)(?:\s*\/\s*(\d+(?:\.\d+)?))?\s*(.*)$/.exec(val)
    if (!m) return ''
    at = num(m[1])
    const t = num(m[2])
    if (t !== null && t > 0) total = t
    if (at !== null && total !== null && total > 0) {
      explicit = clampPct((at / total) * 100)
      count = `${at}/${total}`
    } else if (at !== null) {
      count = String(at)
    }
    return (m[3] ?? '').trim()
  }

  for (const raw of splitLines(text)) {
    const line = cleanLine(raw)
    if (!line) continue
    const d = /^@([a-zA-Z]*)(?:\s+|$)(.*)$/.exec(line)
    if (!d) {
      step = line
      guess = guessFromLine(line) ?? guess
      continue
    }
    const key = (d[1] ?? '').toLowerCase()
    const val = (d[2] ?? '').trim()
    switch (key) {
      case 'name':
        name = val || name
        ended = null
        break
      case 'total':
        total = num(val.split(/\s/)[0])
        if (at !== null && total !== null && total > 0) {
          explicit = clampPct((at / total) * 100)
          count = `${at}/${total}`
        }
        break
      case 'at': {
        const rest = setAt(val)
        if (rest) step = rest
        ended = null
        break
      }
      case 'pct': {
        const m = /^(\d+(?:\.\d+)?)\s*%?\s*(.*)$/.exec(val)
        const n = num(m?.[1])
        if (n !== null) explicit = clampPct(n)
        if (m?.[2]) step = m[2].trim()
        ended = null
        break
      }
      case 'step':
        step = val
        ended = null
        break
      case '': {
        // shorthand: "@ 250/2500 text" or "@ 42% text" or "@ text"
        const pm = /^(\d+(?:\.\d+)?)\s*%\s*(.*)$/.exec(val)
        if (pm) {
          const n = num(pm[1])
          if (n !== null) explicit = clampPct(n)
          if (pm[2]) step = pm[2].trim()
        } else if (/^\d/.test(val)) {
          const rest = setAt(val)
          if (rest) step = rest
        } else if (val) {
          step = val
        }
        ended = null
        break
      }
      case 'task':
        task = val.split(/\s/)[0] || null
        break
      case 'done':
        ended = 'done'
        explicit = explicit === null ? null : 100
        if (val) step = val
        break
      case 'fail':
        ended = 'fail'
        if (val) step = val
        break
      default:
        step = line
    }
  }

  if (explicit !== null) {
    return { name, pct: explicit, isGuess: false, count, step, task, ended }
  }
  const g = guess as { pct: number; count: string | null } | null
  return {
    name,
    pct: g ? clampPct(g.pct) : null,
    isGuess: g !== null,
    count: g?.count ?? count,
    step,
    task,
    ended,
  }
}

export type LogTail = { last: string | null; pct: number | null; count: string | null }

/** The newest non-empty line of a log and a progress guess from its last ~40 lines. */
export function parseLogTail(text: string): LogTail {
  const lines = splitLines(text.length > 65536 ? text.slice(-65536) : text)
  let last: string | null = null
  let guess: { pct: number; count: string | null } | null = null
  let looked = 0
  for (let i = lines.length - 1; i >= 0 && looked < 40; i--) {
    const l = cleanLine(lines[i] ?? '')
    if (!l) continue
    looked += 1
    if (last === null) last = l
    if (guess === null) guess = guessFromLine(l)
    if (last !== null && guess !== null) break
  }
  return { last, pct: guess ? clampPct(guess.pct) : null, count: guess?.count ?? null }
}

/** Progress ids a command names: .progress_<id> or CLAUDE_PROGRESS_ID=<id>. */
export function idsInCommand(command: string): string[] {
  const ids = new Set<string>()
  for (const m of command.matchAll(/\.progress_([A-Za-z0-9_.-]+)/g)) {
    if (m[1] && !m[1].startsWith('$')) ids.add(m[1].replace(/[.]+$/, ''))
  }
  for (const m of command.matchAll(/CLAUDE_PROGRESS_ID\s*=\s*['"]?([A-Za-z0-9_.-]+)/g)) {
    if (m[1]) ids.add(m[1])
  }
  return [...ids]
}

/** Background launch text: "Command running in background with ID: X. Output is being written to: P." */
export function parseBackgroundLaunch(text: string): { bgId: string; outputPath: string | null } | null {
  const id = /running in background with ID:\s*([A-Za-z0-9_-]+)/.exec(text)
  if (!id?.[1]) return null
  const out = /Output is being written to:\s*(.+?\.output)\b/.exec(text)
  return { bgId: id[1], outputPath: out?.[1] ?? null }
}

export type Notified = { taskId: string | null; toolUseId: string | null; status: string; exitCode: number | null }

/** Every <task-notification> block in a delivered prompt. */
export function parseNotifications(text: string): Notified[] {
  const out: Notified[] = []
  for (const m of text.matchAll(/<task-notification>([\s\S]*?)<\/task-notification>/g)) {
    const body = m[1] ?? ''
    const tag = (t: string) => new RegExp(`<${t}>([\\s\\S]*?)</${t}>`).exec(body)?.[1]?.trim() ?? null
    const exit = /exit code (-?\d+)/i.exec(tag('summary') ?? '')
    out.push({
      taskId: tag('task-id'),
      toolUseId: tag('tool-use-id'),
      status: tag('status') ?? 'completed',
      exitCode: exit ? Number(exit[1]) : null,
    })
  }
  return out
}
