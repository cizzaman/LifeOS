-- macos/hammerspoon/dictation_keys.lua
--
-- Hammerspoon module for LifeOS desktop dictation.
-- Captures Right Ctrl+J (keyDown and keyUp) for two-mode dictation:
--   - Short tap (< 0.4s): starts/stops monologue mode (paste without Enter)
--   - Hold (>= 0.4s): records while held, then pastes and presses Enter on release
-- Also binds:
--   - Right Ctrl+Shift+J: New Claude Code / Herdr session with instant Preroll
--   - Right Ctrl+Escape: Cancel active dictation cleanly without pasting
--
-- Usage in ~/.hammerspoon/init.lua:
--   local dictation = dofile(os.getenv("HOME") .. "/.claude/LIFEOS/DICTATION/macos/hammerspoon/dictation_keys.lua")
--   dictation.setup({
--     bunPath = "/opt/homebrew/bin/bun", -- or os.getenv("HOME") .. "/.local/bin/bun"
--     tapThresholdSec = 0.4,
--   })
--   dictation.start()

local M = {}

local RIGHT_CTRL_MASK = 0x2000 -- NX_DEVICERCTLKEYMASK on macOS
local KEYCODE_J = 38
local KEYCODE_ESC = 53

local state = {
  config = {
    bunPath = nil,
    dictationScript = nil,
    tapThresholdSec = 0.4,
    allowAnyCtrl = false,
    logPrefix = "[LifeOS Dictation]",
  },
  tap = nil,
  isDown = false,
  pressedAt = nil,
}

local function fileExists(path)
  if not path or path == "" then
    return false
  end
  local attrs = hs.fs.attributes(path)
  return attrs ~= nil and attrs.mode == "file"
end

local function resolveBunPath(override)
  local home = os.getenv("HOME") or ""
  local candidates = {
    override,
    os.getenv("LIFEOS_BUN_PATH"),
    "/opt/homebrew/bin/bun",
    home .. "/.local/bin/bun",
    "/usr/local/bin/bun",
    home .. "/.bun/bin/bun",
  }
  for _, candidate in ipairs(candidates) do
    if fileExists(candidate) then
      return candidate
    end
  end
  return "/opt/homebrew/bin/bun"
end

local function resolveDictationScript(override)
  if override and override ~= "" then
    return override
  end
  local home = os.getenv("HOME") or ""
  local defaultPath = home .. "/.claude/LIFEOS/DICTATION/Dictation.ts"
  if fileExists(defaultPath) then
    return defaultPath
  end
  return defaultPath
end

local function isRightCtrlActive(event)
  local flags = event:getFlags()
  if not flags.ctrl then
    return false
  end
  if state.config.allowAnyCtrl then
    return true
  end
  local raw = event:rawFlags() or 0
  return (raw & RIGHT_CTRL_MASK) ~= 0
end

local function runTrigger(action)
  local bun = resolveBunPath(state.config.bunPath)
  local script = resolveDictationScript(state.config.dictationScript)

  local task = hs.task.new(bun, function(exitCode, _stdOut, stdErr)
    if exitCode ~= 0 and stdErr and stdErr ~= "" then
      hs.printf("%s trigger %s failed (%d): %s", state.config.logPrefix, action, exitCode, stdErr)
    end
  end, { script, "trigger", action })

  if task then
    task:start()
  else
    hs.printf("%s could not spawn %s %s trigger %s", state.config.logPrefix, bun, script, action)
  end
end

function M.setup(opts)
  opts = opts or {}
  if opts.bunPath then
    state.config.bunPath = opts.bunPath
  end
  if opts.dictationScript then
    state.config.dictationScript = opts.dictationScript
  end
  if opts.tapThresholdSec then
    state.config.tapThresholdSec = opts.tapThresholdSec
  end
  if opts.allowAnyCtrl ~= nil then
    state.config.allowAnyCtrl = opts.allowAnyCtrl
  end
  return M
end

function M.start()
  if state.tap then
    state.tap:stop()
    state.tap = nil
  end

  local events = {
    hs.eventtap.event.types.keyDown,
    hs.eventtap.event.types.keyUp,
  }

  state.tap = hs.eventtap.new(events, function(event)
    local eventType = event:getType()
    local keyCode = event:getKeyCode()
    local flags = event:getFlags()
    local isRepeat = event:getProperty(hs.eventtap.event.properties.keyboardEventAutorepeat) == 1

    -- Cancel active dictation: Right Ctrl + Escape
    if eventType == hs.eventtap.event.types.keyDown and keyCode == KEYCODE_ESC and isRightCtrlActive(event) then
      if not isRepeat then
        state.isDown = false
        state.pressedAt = nil
        runTrigger("cancel")
      end
      return true
    end

    -- New session with instant preroll: Right Ctrl + Shift + J
    if eventType == hs.eventtap.event.types.keyDown and keyCode == KEYCODE_J and isRightCtrlActive(event) and flags.shift then
      if not isRepeat then
        runTrigger("new-session")
      end
      return true
    end

    -- Primary dictate keyDown: Right Ctrl + J (no Shift/Cmd/Alt)
    if eventType == hs.eventtap.event.types.keyDown and keyCode == KEYCODE_J and isRightCtrlActive(event) then
      if flags.cmd or flags.alt or flags.shift then
        return false
      end
      if not isRepeat and not state.isDown then
        state.isDown = true
        state.pressedAt = hs.timer.secondsSinceEpoch()
        runTrigger("down")
      end
      return true
    end

    -- Primary dictate keyUp: release J (even if user released Right Ctrl slightly before J)
    if eventType == hs.eventtap.event.types.keyUp and keyCode == KEYCODE_J and state.isDown then
      state.isDown = false
      local heldSec = 0
      if state.pressedAt then
        heldSec = hs.timer.secondsSinceEpoch() - state.pressedAt
      end
      state.pressedAt = nil
      runTrigger("up")
      if heldSec >= state.config.tapThresholdSec then
        hs.printf("%s hold release (%.2fs >= %.2fs)", state.config.logPrefix, heldSec, state.config.tapThresholdSec)
      end
      return true
    end

    return false
  end)

  state.tap:start()
  hs.printf("%s loaded (BUN=%s)", state.config.logPrefix, resolveBunPath(state.config.bunPath))
  return M
end

function M.stop()
  if state.tap then
    state.tap:stop()
    state.tap = nil
  end
  state.isDown = false
  state.pressedAt = nil
  return M
end

return M
