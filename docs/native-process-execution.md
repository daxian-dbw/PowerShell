# Native process execution for agents

## Windows startup benchmark

All four commands ran `git status` in the same PowerShell repository checkout. Both `pwsh` rows used the same Windows x64 PowerShell 7.9.9 Release build. The full `-command` switch selected the prototype fast path; the abbreviated `-c` switch deliberately used normal PowerShell startup.

| Command | Median | 90th percentile |
|---|---:|---:|
| `pwsh -noprofile -command git status` (fast path) | 159.0 ms | 199.6 ms |
| `pwsh -noprofile -c git status` (normal startup) | 306.7 ms | 373.6 ms |
| `git status` (direct) | 63.5 ms | 74.9 ms |
| `cmd.exe /c git status` | 79.2 ms | 104.7 ms |

The benchmark interleaved 25 runs per command after warmup. An already-running PowerShell harness launched each child with .NET `Process.Start()` and `UseShellExecute = false`. Timing started just before launch and ended after the child exited and its stdout and stderr were collected. Direct Git used the full `git.exe` path resolved before timing; the CMD and PowerShell measurements include their own startup and Git lookup. All commands produced the same status output and exited successfully.

The prototype cut median time by **48%** versus normal PowerShell startup, but still took about **twice as long as CMD**. CMD added about **16 ms** over launching Git directly.

## Recommendation

> I’d start with **`run_process` plus explicit I/O and a PowerShell fallback**. CMD is useful for batch files, CMD built-ins, and simple native pipelines where startup time matters. The tradeoff is that once you pass a command string to `/c`, the agent is back to handling shell quoting and expansion.

Use `run_process` for one native executable. Give the runner stdin and file redirection explicitly rather than making the agent generate shell syntax. Use PowerShell for cmdlets, object pipelines, variables, and control flow. Use CMD explicitly for `.cmd` or `.bat` launchers and CMD built-ins. The agent chooses the execution mode; `run_process` never silently falls back to a shell.

## Proposed `run_process` syntax

```ts
run_process({
  executable: string,        // Executable name or path
  args?: string[],           // One string per argument; defaults to []
  cwd?: string,              // Defaults to the workspace directory
  stdin?: { text: string } | { file: string },
  stdout?: { file: string, append?: boolean },
  stderr?: { file: string, append?: boolean },
  timeout_ms?: number
})
```

For `git status`, send `{"executable":"git.exe","args":["status"]}`. To send Python source to stdin and save the output:

```json
{
  "executable": ".\\.venv\\Scripts\\python.exe",
  "args": ["-"],
  "stdin": { "text": "print('hello & goodbye')\n" },
  "stdout": { "file": "output.txt" }
}
```

- **Arguments and paths:** Preserve each argument as supplied, including empty strings. Resolve relative executable and I/O paths against `cwd`. Search `PATH` for bare executable names without implicitly searching the current directory. On Windows, the runner handles argument quoting with an API such as `ProcessStartInfo.ArgumentList`; executables with custom parsers may still have quirks.
- **I/O:** Encode `stdin.text` as UTF-8, stream `stdin.file` as bytes, and close stdin at EOF. If omitted, stdin starts closed. Capture stdout and stderr separately with size limits unless redirected. File redirection writes raw bytes and overwrites by default.
- **Results:** Return the raw exit code, captured output, and truncation flags. Report launch failures and timeouts separately from a child process returning a nonzero exit code.
- **Execution policy:** No shell command string or `shell: true` switch. Apply the same approval and workspace policies to direct and shell invocations.
