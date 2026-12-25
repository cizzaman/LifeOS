/**
 * Script detection for Pulse `type = "script"` cron jobs.
 *
 * Pulse disables a job at startup when a script it runs is missing on this
 * install. Only paths the shell would actually execute count: the program word
 * of each simple command and its arguments. Words that are environment
 * assignments (`NAME=value`, including quoted values), redirect targets,
 * options, or tool permission patterns such as `Bash(...)` / `Edit(...)` are
 * never treated as script paths.
 */

import { homedir } from "node:os"
import { join } from "node:path"

const SCRIPT_EXT_RE = /\.(?:ts|js|sh)$/
const ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/
/** Characters that never appear in a script path we would execute. */
const NON_PATH_CHARS_RE = /[()=*?\[\]{}$`,]/

interface ShellWord {
  text: string
  /** True when the word is a redirect target (`> file`, `< file`). */
  redirect: boolean
}

/**
 * Split a bash command into simple commands of words, honouring single quotes,
 * double quotes, backslash escapes, control operators and redirections. This is
 * intentionally small: it is not a full shell parser, and anything it cannot
 * understand simply yields no script reference (the job then runs and reports
 * its own failure instead of being disabled).
 */
export function splitShellCommands(command: string): ShellWord[][] {
  const commands: ShellWord[][] = []
  let words: ShellWord[] = []
  let current = ""
  let inWord = false
  let pendingRedirect = false

  const endWord = () => {
    if (!inWord) return
    words.push({ text: current, redirect: pendingRedirect })
    pendingRedirect = false
    current = ""
    inWord = false
  }
  const endCommand = () => {
    endWord()
    if (words.length > 0) commands.push(words)
    words = []
  }

  let i = 0
  while (i < command.length) {
    const ch = command[i]
    if (ch === "'") {
      const close = command.indexOf("'", i + 1)
      const end = close === -1 ? command.length : close
      current += command.slice(i + 1, end)
      inWord = true
      i = end + 1
      continue
    }
    if (ch === '"') {
      i++
      while (i < command.length && command[i] !== '"') {
        if (command[i] === "\\" && i + 1 < command.length && '"\\$`'.includes(command[i + 1])) {
          current += command[i + 1]
          i += 2
          continue
        }
        current += command[i]
        i++
      }
      inWord = true
      i++
      continue
    }
    if (ch === "\\") {
      if (i + 1 < command.length && command[i + 1] !== "\n") current += command[i + 1]
      inWord = true
      i += 2
      continue
    }
    if (ch === " " || ch === "\t") {
      endWord()
      i++
      continue
    }
    if (ch === "\n" || ch === ";" || ch === "|" || ch === "&" || ch === "(" || ch === ")") {
      // `&>` / `&>>` are redirections, everything else here separates commands.
      if (ch === "&" && command[i + 1] === ">") {
        endWord()
        pendingRedirect = true
        i += command[i + 2] === ">" ? 3 : 2
        continue
      }
      endCommand()
      i++
      continue
    }
    if (ch === ">" || ch === "<") {
      // A file descriptor prefix such as `2>` belongs to the redirect, not the command.
      if (inWord && /^\d+$/.test(current)) {
        current = ""
        inWord = false
      } else {
        endWord()
      }
      i++
      while (i < command.length && (command[i] === ">" || command[i] === "&" || command[i] === "<")) i++
      pendingRedirect = true
      continue
    }
    current += ch
    inWord = true
    i++
  }
  endCommand()
  return commands
}

/**
 * Return the script paths (`*.ts`, `*.js`, `*.sh`) a cron command would run.
 * Leading environment assignments are skipped, as are options, redirect
 * targets and anything that looks like a tool pattern or glob.
 */
export function extractScriptRefs(command: string): string[] {
  const refs: string[] = []
  for (const words of splitShellCommands(command)) {
    let idx = 0
    while (idx < words.length && !words[idx].redirect && ASSIGNMENT_RE.test(words[idx].text)) idx++
    for (const word of words.slice(idx)) {
      if (word.redirect) continue
      const text = word.text
      if (!text || text.startsWith("-")) continue
      if (NON_PATH_CHARS_RE.test(text) || /\s/.test(text)) continue
      if (!SCRIPT_EXT_RE.test(text)) continue
      if (!refs.includes(text)) refs.push(text)
    }
  }
  return refs
}

/** Resolve a script reference the way Pulse runs it (cwd is the Pulse dir). */
export function resolveScriptRef(ref: string, pulseDir: string, home = homedir()): string {
  if (ref === "~") return home
  if (ref.startsWith("~/")) return join(home, ref.slice(2))
  return ref.startsWith("/") ? ref : join(pulseDir, ref)
}

/** Script references from `command` that do not exist on disk. */
export function findMissingScripts(
  command: string,
  pulseDir: string,
  exists: (path: string) => boolean,
  home = homedir(),
): string[] {
  return extractScriptRefs(command).filter((ref) => !exists(resolveScriptRef(ref, pulseDir, home)))
}
