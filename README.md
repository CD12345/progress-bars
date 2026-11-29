# progress-bars

A Claude Code mod that draws live progress bars above the prompt for the shell commands Claude runs: builds, test suites, downloads, training runs, batch jobs.

```
⠹ Train small.pt   step 1000 loss 1.42      1m05s ██████████▌░░░░░░░░░░░░░  40% ×
✓ Download dataset 3/10 shards              0m12s ████████████████████████ 100% ×
```

- **Every shell call is tracked.** Bash and PowerShell calls that run longer than 2 seconds get a row, foreground or background.
- **Real progress when Claude reports it.** The mod teaches Claude a tiny file protocol (below), so long commands it writes report exact progress and the current step.
- **A best guess otherwise.** For background tasks it tails the output log and picks up things like `step 250/1000`, `Epoch 3/10` or `45%|████`, shown with a `~`.
- **Stable layout.** The bar, percentage and elapsed time sit in a fixed-width block at the right edge, so nothing shifts as the numbers change. On narrow terminals the percentage goes first, then the bar shrinks to half width.
- **Close button.** Click ` × ` to hide a row. The command keeps running; only the bar is hidden.
- **Indeterminate work** shows a block sweeping across the bar.
- **Finished rows** linger for 2 seconds with ✓ or ✗, then go away.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install progress-bars --marketplace CD12345/progress-bars
```

Answer `y` to add the marketplace, then pick a scope.

From a shell:

```
claude plugin install progress-bars --marketplace CD12345/progress-bars
```

In the desktop app, where `/plugin` does not run: click **+** next to the prompt box, then **Plugins**, **Add marketplace** with `CD12345/progress-bars`, then **Add plugin**.

## Options

| Option | Default | What it does |
| --- | --- | --- |
| `nudge` | `auto` | When a background task runs with no progress info, ask Claude to attach a small watcher that turns its log into progress. `auto` adds a note to a running turn, or starts a short turn if idle; `note` only adds a note; `off` never asks. |
| `nudgeAfterSeconds` | `45` | How long a background task runs without progress info before that nudge. |

## The progress protocol

The mod sets `CLAUDE_PROGRESS_DIR` for each session and adds this protocol to Claude's instructions, so you rarely write it by hand. Any script can use it too: append lines to `$CLAUDE_PROGRESS_DIR/.progress_<id>`, and put the id on the command line (`CLAUDE_PROGRESS_ID=train python train.py`) so the bar is tied to that command.

```
@name <title>          task title
@total <N>             total work units
@at <n>[/<N>] [text]   units done (or @pct <0-100> [text])
@step <text>           what it is doing now
@ <n>/<N> <text>       shorthand for progress + step (also "@ 42% <text>")
@task <id>             this file reports on another task (for watcher scripts)
@done [text]           last line: success
@fail <reason>         last line: failure
```

A line that doesn't start with `@` is a log line; the newest one shows as the current step. With no `@at` or `@pct` the bar is indeterminate. Files over 4 MiB are ignored.

Python:

```python
import os
P = os.path.join(os.environ.get("CLAUDE_PROGRESS_DIR", "."), ".progress_" + os.environ.get("CLAUDE_PROGRESS_ID", "task"))
prog = lambda s: open(P, "a").write(s + "\n")
prog("@name Resize images"); prog("@total 500"); prog("@at 120 photo_120.jpg")
```

Bash:

```bash
p(){ echo "$*" >> "$CLAUDE_PROGRESS_DIR/.progress_$CLAUDE_PROGRESS_ID"; }
p @name Build; p @ 3/8 compiling parser
```

## Development

```
claude plugin validate .
claude plugin test .
```

Run a session with the mod loaded from this folder: `claude --plugin-dir .`

## License

MIT
