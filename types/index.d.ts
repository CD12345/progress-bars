/** One shell tool call the mod is tracking (foreground or background). */
export type ShellTask = {
  /** tool_use_id of the call */
  id: string
  tool: string
  name: string
  command: string
  startedAt: number
  endedAt: number | null
  ok: boolean | null
  /** background task id, once the call went to the background */
  bgId: string | null
  /** the background task's output file */
  outputPath: string | null
  /** progress ids the command text names (.progress_<id>, CLAUDE_PROGRESS_ID=<id>) */
  progressIds: string[]
  nudged: boolean
}

/** One drawn line above the prompt. */
export type Row = {
  key: string
  name: string
  /** 0..100, or null for indeterminate */
  pct: number | null
  isGuess: boolean
  count: string | null
  step: string
  startedAt: number
  endedAt: number | null
  ok: boolean | null
  now: number
}

export type View = { rows: Row[]; frame: number }

declare module 'claude-code' {
  interface PluginState {
    'progress-bars': {
      tasks: Shaped<ShellTask[]>
      view: Shaped<View>
      /** rows the person closed: row key -> that row's startedAt when closed */
      dismissed: Shaped<Record<string, number>>
    }
  }
}
