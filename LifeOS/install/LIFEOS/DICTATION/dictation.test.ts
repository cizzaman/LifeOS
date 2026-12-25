import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import {
  createDefaultConfig,
  createFileLogger,
  DictationStateMachine,
  loadSnapshot,
  saveSnapshot,
  validateConfig,
  type DictationLogEntry,
} from "./state-machine";
import {
  buildWavBuffer,
  DEFAULT_BYTES_PER_SECOND,
  PcmRingBuffer,
  stitchPcmBuffers,
} from "./preroll";
import { createWisprFlowProfile, WISPR_FLOW_PROFILE } from "./macos/App.template";
import {
  ACTION_CANCEL,
  ACTION_NEW_SESSION,
  ACTION_PEDAL,
  mapStreamDeckEventToTrigger,
  parseStreamDeckArgs,
} from "./macos/streamdeck/plugin";
import { installStreamDeckPlugin } from "./macos/streamdeck/install-plugin";
import {
  generateHyprlandConfig,
  generateSystemdUserUnit,
} from "./linux/dictation-linux";
import { runCheck, runSetup } from "./Dictation";

// The fake home for every test: next to this file (under the git-ignored .cache/), so it depends on neither the
// real home nor /tmp, which validateConfig rejects as cacheDir. XDG_STATE_HOME points into it too, so setup never
// creates state directories on the host.
const TEST_CACHE_PARENT = join(import.meta.dir, ".cache");
const TEST_CACHE_ROOT = join(TEST_CACHE_PARENT, `lifeos-dictation-tests-${process.pid}`);
let savedXdgStateHome: string | undefined;

beforeAll(() => {
  mkdirSync(TEST_CACHE_ROOT, { recursive: true });
  savedXdgStateHome = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = join(TEST_CACHE_ROOT, "xdg-state");
});

afterAll(() => {
  if (savedXdgStateHome === undefined) delete process.env.XDG_STATE_HOME;
  else process.env.XDG_STATE_HOME = savedXdgStateHome;
  rmSync(TEST_CACHE_ROOT, { recursive: true, force: true });
  try {
    rmdirSync(TEST_CACHE_PARENT);
  } catch {
    // Another run still uses it.
  }
});

describe("DictationStateMachine", () => {
  test("short tap (< 400ms) enters monologue without Enter, second tap stops without Enter", () => {
    const logs: DictationLogEntry[] = [];
    let clock = 1000;
    const sm = new DictationStateMachine(
      { tapThresholdMs: 400 },
      { now: () => clock, logger: (entry) => logs.push(entry) },
    );

    const down1 = sm.handleEvent("down", clock);
    expect(down1.from).toBe("idle");
    expect(down1.to).toBe("pressing");
    expect(down1.actions).toEqual(["start-recording"]);
    expect(down1.sendEnter).toBe(false);

    clock += 180;
    const up1 = sm.handleEvent("up", clock);
    expect(up1.from).toBe("pressing");
    expect(up1.to).toBe("monologue");
    expect(up1.actions).toEqual(["noop"]);
    expect(up1.sendEnter).toBe(false);
    expect(up1.pressDurationMs).toBe(180);

    // User speaks a long monologue, then short-clicks to stop.
    clock += 12000;
    const down2 = sm.handleEvent("down", clock);
    expect(down2.to).toBe("monologue");
    expect(down2.actions).toEqual(["noop"]);

    clock += 120;
    const up2 = sm.handleEvent("up", clock);
    expect(up2.from).toBe("monologue");
    expect(up2.to).toBe("idle");
    expect(up2.actions).toEqual(["stop-and-paste"]);
    expect(up2.sendEnter).toBe(false);
    expect(logs.length).toBe(4);
  });

  test("hold (>= 400ms) stops, pastes, and sends Enter on release", () => {
    let clock = 5000;
    const sm = new DictationStateMachine({ tapThresholdMs: 400 }, { now: () => clock });

    sm.handleEvent("down", clock);
    clock += 650;
    const release = sm.handleEvent("up", clock);

    expect(release.from).toBe("pressing");
    expect(release.to).toBe("idle");
    expect(release.actions).toEqual(["stop-paste-and-enter"]);
    expect(release.sendEnter).toBe(true);
    expect(release.pressDurationMs).toBe(650);
  });

  test("exact boundary around tapThresholdMs (399ms tap vs 400ms hold) and custom threshold", () => {
    const sm1 = new DictationStateMachine({ tapThresholdMs: 400 });
    sm1.handleEvent("down", 1000);
    const at399 = sm1.handleEvent("up", 1399);
    expect(at399.to).toBe("monologue");
    expect(at399.sendEnter).toBe(false);

    const sm2 = new DictationStateMachine({ tapThresholdMs: 400 });
    sm2.handleEvent("down", 1000);
    const at400 = sm2.handleEvent("up", 1400);
    expect(at400.to).toBe("idle");
    expect(at400.actions).toEqual(["stop-paste-and-enter"]);
    expect(at400.sendEnter).toBe(true);

    const smCustom = new DictationStateMachine({ tapThresholdMs: 250 });
    smCustom.handleEvent("down", 2000);
    expect(smCustom.tick(2249)).toBe("pressing");
    expect(smCustom.tick(2250)).toBe("hold");
    const customUp = smCustom.handleEvent("up", 2260);
    expect(customUp.actions).toEqual(["stop-paste-and-enter"]);
    expect(customUp.sendEnter).toBe(true);
  });

  test("ignores OS key-repeat down events while holding", () => {
    const sm = new DictationStateMachine({ tapThresholdMs: 400 });
    const first = sm.handleEvent("down", 1000);
    expect(first.actions).toEqual(["start-recording"]);

    const repeat1 = sm.handleEvent("down", 1250);
    expect(repeat1.actions).toEqual(["noop"]);
    expect(sm.getSnapshot().pressedAt).toBe(1000);

    const repeat2 = sm.handleEvent("down", 1450);
    expect(repeat2.actions).toEqual(["noop"]);
    expect(repeat2.to).toBe("hold");

    const up = sm.handleEvent("up", 1500);
    expect(up.pressDurationMs).toBe(500);
    expect(up.actions).toEqual(["stop-paste-and-enter"]);
    expect(up.sendEnter).toBe(true);
  });

  test("direct tap event toggles monologue mode cleanly without Enter", () => {
    const sm = new DictationStateMachine();
    const start = sm.handleEvent("tap", 1000);
    expect(start.to).toBe("monologue");
    expect(start.actions).toEqual(["start-recording"]);
    expect(start.sendEnter).toBe(false);

    const stop = sm.handleEvent("tap", 8000);
    expect(stop.to).toBe("idle");
    expect(stop.actions).toEqual(["stop-and-paste"]);
    expect(stop.sendEnter).toBe(false);
  });

  test("new-session starts preroll before opening session and pastes when finished", () => {
    const sm = new DictationStateMachine({ tapThresholdMs: 400 });
    const ns = sm.handleEvent("new-session", 1000);
    expect(ns.to).toBe("new-session");
    expect(ns.actions).toEqual(["start-preroll", "open-new-session"]);
    expect(ns.sendEnter).toBe(false);

    // Finish new-session dictation with a tap -> paste without Enter
    const finishTap = sm.handleEvent("tap", 5000);
    expect(finishTap.to).toBe("idle");
    expect(finishTap.actions).toEqual(["stop-and-paste"]);
    expect(finishTap.sendEnter).toBe(false);

    // Start another new-session and finish with hold (>= 400ms) -> paste and Enter
    sm.handleEvent("new-session", 6000);
    sm.handleEvent("down", 9000);
    const finishHold = sm.handleEvent("up", 9500);
    expect(finishHold.to).toBe("idle");
    expect(finishHold.actions).toEqual(["stop-paste-and-enter"]);
    expect(finishHold.sendEnter).toBe(true);
  });

  test("cancel discards active recording cleanly from pressing, monologue, and new-session", () => {
    for (const setupEvent of ["down", "tap", "new-session"] as const) {
      const sm = new DictationStateMachine();
      sm.handleEvent(setupEvent, 1000);
      const cancelled = sm.handleEvent("cancel", 1500);
      expect(cancelled.to).toBe("idle");
      expect(cancelled.actions).toEqual(["cancel-recording"]);
      expect(cancelled.sendEnter).toBe(false);
      expect(sm.getSnapshot().pressedAt).toBeNull();
      expect(sm.getSnapshot().recordingStartedAt).toBeNull();
    }

    // Cancel and stray up from idle are safe noops
    const idleSm = new DictationStateMachine();
    expect(idleSm.handleEvent("cancel", 2000).actions).toEqual(["noop"]);
    expect(idleSm.handleEvent("up", 2100).actions).toEqual(["noop"]);
  });

  test("persists state snapshot across processes and writes structured log file", () => {
    const statePath = join(TEST_CACHE_ROOT, "state.json");
    const logPath = join(TEST_CACHE_ROOT, "dictation.log");

    const sm1 = new DictationStateMachine(
      { statePath, logPath, cacheDir: TEST_CACHE_ROOT },
      { logger: createFileLogger(logPath), initialSnapshot: loadSnapshot(statePath) },
    );
    sm1.handleEvent("down", 10000);
    saveSnapshot(statePath, sm1.getSnapshot());

    // Simulate a separate CLI invocation 500ms later
    const sm2 = new DictationStateMachine(
      { statePath, logPath, cacheDir: TEST_CACHE_ROOT },
      { logger: createFileLogger(logPath), initialSnapshot: loadSnapshot(statePath) },
    );
    const res = sm2.handleEvent("up", 10500);
    saveSnapshot(statePath, sm2.getSnapshot());

    expect(res.actions).toEqual(["stop-paste-and-enter"]);
    expect(res.sendEnter).toBe(true);
    expect(loadSnapshot(statePath).state).toBe("idle");

    const logText = readFileSync(logPath, "utf-8");
    expect(logText).toContain("event=down idle->pressing");
    expect(logText).toContain("event=up pressing->idle duration=500ms");
    expect(logText).toContain("enter=true");
  });
});

describe("Config validation", () => {
  test("accepts default linux and macos configurations", () => {
    const linuxCfg = createDefaultConfig({ platform: "linux" }, TEST_CACHE_ROOT);
    const macCfg = createDefaultConfig({ platform: "macos" }, TEST_CACHE_ROOT);

    expect(validateConfig(linuxCfg).valid).toBe(true);
    expect(validateConfig(macCfg).valid).toBe(true);
  });

  test("rejects /tmp cacheDir and invalid timing bounds", () => {
    const badCache = createDefaultConfig({ cacheDir: "/tmp/lifeos-bad" });
    const cacheCheck = validateConfig(badCache);
    expect(cacheCheck.valid).toBe(false);
    expect(cacheCheck.errors.some((e) => e.includes("/tmp"))).toBe(true);

    const badThreshold = createDefaultConfig({ tapThresholdMs: 50 }, TEST_CACHE_ROOT);
    expect(validateConfig(badThreshold).valid).toBe(false);

    const badPreroll = createDefaultConfig(
      { prerollMs: 3000, ringBufferSeconds: 2 },
      TEST_CACHE_ROOT,
    );
    expect(validateConfig(badPreroll).valid).toBe(false);
  });
});

describe("DictationPreroll ring buffer and WAV stitching", () => {
  test("PcmRingBuffer rolls over old audio and preserves the exact preroll window", () => {
    // 1 second ring buffer = 32,000 bytes at 16kHz mono s16le
    const ring = new PcmRingBuffer(1);
    const chunkA = new Uint8Array(16000).fill(0x11); // 500ms
    const chunkB = new Uint8Array(16000).fill(0x22); // 500ms
    const chunkC = new Uint8Array(16000).fill(0x33); // 500ms (pushes out chunkA)

    ring.push(chunkA);
    ring.push(chunkB);
    ring.push(chunkC);

    expect(ring.bufferedBytes).toBe(DEFAULT_BYTES_PER_SECOND);
    expect(ring.bufferedMs).toBe(1000);

    // 350ms preroll should come exclusively from the tail of chunkC (0x33)
    const snap = ring.snapshot(350);
    const expectedBytes = Math.floor(0.35 * DEFAULT_BYTES_PER_SECOND);
    expect(snap.byteLength).toBe(expectedBytes);
    expect(snap[0]).toBe(0x33);
    expect(snap[snap.byteLength - 1]).toBe(0x33);
  });

  test("stitchPcmBuffers and buildWavBuffer produce a valid 16kHz mono PCM WAV", () => {
    const preroll = new Uint8Array([0x01, 0x02, 0x03, 0x04]);
    const live = new Uint8Array([0x05, 0x06, 0x07, 0x08, 0x09, 0x0a]);
    const stitched = stitchPcmBuffers(preroll, live);
    expect(Array.from(stitched)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

    const wav = buildWavBuffer(stitched, 16000, 1, 16);
    expect(wav.byteLength).toBe(44 + stitched.byteLength);

    const ascii = (start: number, len: number) =>
      String.fromCharCode(...wav.subarray(start, start + len));
    const view = new DataView(wav.buffer);

    expect(ascii(0, 4)).toBe("RIFF");
    expect(view.getUint32(4, true)).toBe(36 + stitched.byteLength);
    expect(ascii(8, 4)).toBe("WAVE");
    expect(ascii(12, 4)).toBe("fmt ");
    expect(view.getUint16(20, true)).toBe(1); // PCM
    expect(view.getUint16(22, true)).toBe(1); // mono
    expect(view.getUint32(24, true)).toBe(16000); // sample rate
    expect(view.getUint16(34, true)).toBe(16); // bits per sample
    expect(ascii(36, 4)).toBe("data");
    expect(view.getUint32(40, true)).toBe(stitched.byteLength);
    expect(Array.from(wav.subarray(44))).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  test("preroll_audio.py RollingPcmBuffer and stitch_preroll_wav produce valid WAV on disk", () => {
    const dictationDir = dirname(import.meta.path);
    const outWav = join(TEST_CACHE_ROOT, "py-stitched.wav");
    const pyCode = `
import json, sys, wave
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(dictationDir)})
import preroll_audio

ring = preroll_audio.RollingPcmBuffer(ring_seconds=1.0)
ring.push(b"\\x01\\x00" * 8000)
ring.push(b"\\x02\\x00" * 8000)
pre = ring.snapshot(350)
live = b"\\x03\\x00" * 4000
info = preroll_audio.stitch_preroll_wav(pre, live, Path(${JSON.stringify(outWav)}))
with wave.open(${JSON.stringify(outWav)}, "rb") as w:
    meta = {"channels": w.getnchannels(), "rate": w.getframerate(), "width": w.getsampwidth(), "frames": w.getnframes()}
print(json.dumps({"info": info, "meta": meta}))
`;
    const proc = spawnSync("python3", ["-c", pyCode], { encoding: "utf-8" });
    expect(proc.status).toBe(0);
    const parsed = JSON.parse(proc.stdout.trim());
    expect(parsed.info.preroll_ms).toBe(350);
    expect(parsed.info.duration_ms).toBe(600);
    expect(parsed.meta).toEqual({ channels: 1, rate: 16000, width: 2, frames: 9600 });
    expect(existsSync(outWav)).toBe(true);
  });
});

describe("macOS and Linux platform integrations", () => {
  test("WISPR_FLOW_PROFILE matches expected typed configuration", () => {
    expect(WISPR_FLOW_PROFILE.label).toBe("Wispr Flow");
    expect(WISPR_FLOW_PROFILE.cask).toBe("wispr-flow");
    expect(WISPR_FLOW_PROFILE.engine).toBe("wispr");
    expect(WISPR_FLOW_PROFILE.history.dbPath).toContain("Wispr Flow");
    expect(WISPR_FLOW_PROFILE.micSetting.prerollEnabled).toBe(true);
    expect(WISPR_FLOW_PROFILE.micSetting.wakeLatencyMs).toBe(30);
    expect(WISPR_FLOW_PROFILE.keyboardLayer.tapThresholdMs).toBe(400);

    const customHome = createWisprFlowProfile("/Users/example");
    expect(customHome.history.dbPath).toBe(
      "/Users/example/Library/Application Support/Wispr Flow/flow.sqlite",
    );
  });

  test("Stream Deck manifest and action mapping cover all three pedals", () => {
    const manifestPath = resolve(dirname(import.meta.path), "macos", "streamdeck", "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf-8")) as {
      Actions: Array<{ UUID: string; Name: string }>;
    };
    const uuids = manifest.Actions.map((a) => a.UUID);
    expect(uuids).toContain(ACTION_PEDAL);
    expect(uuids).toContain(ACTION_NEW_SESSION);
    expect(uuids).toContain(ACTION_CANCEL);

    expect(mapStreamDeckEventToTrigger({ event: "keyDown", action: ACTION_PEDAL })).toBe("down");
    expect(mapStreamDeckEventToTrigger({ event: "keyUp", action: ACTION_PEDAL })).toBe("up");
    expect(mapStreamDeckEventToTrigger({ event: "keyDown", action: ACTION_NEW_SESSION })).toBe(
      "new-session",
    );
    expect(mapStreamDeckEventToTrigger({ event: "keyDown", action: ACTION_CANCEL })).toBe("cancel");
    expect(mapStreamDeckEventToTrigger({ event: "keyUp", action: ACTION_CANCEL })).toBeNull();

    const parsedArgs = parseStreamDeckArgs([
      "-port",
      "28196",
      "-pluginUUID",
      "abc-123",
      "-registerEvent",
      "registerPlugin",
    ]);
    expect(parsedArgs).toEqual({
      port: "28196",
      pluginUUID: "abc-123",
      registerEvent: "registerPlugin",
      info: undefined,
    });

    const dryInstall = installStreamDeckPlugin({
      dryRun: true,
      targetPluginsDir: join(TEST_CACHE_ROOT, "sd-plugins"),
    });
    expect(dryInstall.dryRun).toBe(true);
    expect(existsSync(dryInstall.pluginDir)).toBe(false);
  });

  test("Linux Hyprland snippet and systemd unit generators produce ready-to-use config", () => {
    const hypr = generateHyprlandConfig({
      bunPath: "/usr/local/bin/bun",
      dictationCliPath: "/opt/lifeos/Dictation.ts",
    });
    expect(hypr).toContain("bind  = CONTROL_R, J, exec, /usr/local/bin/bun /opt/lifeos/Dictation.ts trigger down");
    expect(hypr).toContain("bindr = CONTROL_R, J, exec, /usr/local/bin/bun /opt/lifeos/Dictation.ts trigger up");
    expect(hypr).toContain("F13");
    expect(hypr).toContain("F14");
    expect(hypr).toContain("F15");

    const unit = generateSystemdUserUnit({
      cacheDir: "/home/example/.cache/lifeos-dictation",
    });
    expect(unit).toContain("preroll_audio.py");
    expect(unit).toContain("--cache-dir /home/example/.cache/lifeos-dictation");
    expect(unit).toContain("WantedBy=default.target");
  });

  test("CLI setup (--dry-run and real) and check behave safely without crashes", async () => {
    const fakeHome = join(TEST_CACHE_ROOT, "fake-home");
    mkdirSync(fakeHome, { recursive: true });

    const dryReport = runSetup({ dryRun: true, home: fakeHome, platform: "linux" });
    expect(dryReport.actions.some((a) => a.action === "would-create")).toBe(true);
    expect(
      existsSync(join(fakeHome, ".claude", "LIFEOS", "USER", "CUSTOMIZATIONS", "DICTATION", "config.json")),
    ).toBe(false);

    const realReport = runSetup({ dryRun: false, home: fakeHome, platform: "linux" });
    expect(realReport.actions.some((a) => a.action === "created")).toBe(true);
    expect(
      existsSync(join(fakeHome, ".claude", "LIFEOS", "USER", "CUSTOMIZATIONS", "DICTATION", "config.json")),
    ).toBe(true);
    expect(
      existsSync(
        join(fakeHome, ".claude", "LIFEOS", "USER", "CUSTOMIZATIONS", "DICTATION", "hyprland-dictation.conf"),
      ),
    ).toBe(true);

    // Re-running setup preserves existing user files instead of overwriting
    const secondRun = runSetup({ dryRun: false, home: fakeHome, platform: "linux" });
    expect(secondRun.actions.every((a) => a.action === "skipped-existing")).toBe(true);

    const linuxCheck = await runCheck({ home: fakeHome, platform: "linux" });
    expect(linuxCheck.hasFailures).toBe(false);

    const macCheck = await runCheck({ home: fakeHome, platform: "macos" });
    expect(macCheck.hasFailures).toBe(false);
  });
});
