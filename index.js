/**
 * Silence Cutter — Premiere Pro UXP Plugin
 *
 * index.js: Entry point. Registers the UXP panel, wires up UI controls,
 * and orchestrates the full pipeline:
 *
 *   1. Get settings from the UI (threshold, min duration, padding, scope)
 *   2. Ask Premiere Pro for the clips to process (all or selected)
 *   3. For each clip: read its source file → detect silence regions
 *   4. Apply cuts to the timeline (trim + clone + reposition)
 *
 * ─── HOW UXP MODULES WORK ────────────────────────────────────────────────────
 *
 * `require("uxp")` and `require("premierepro")` are NOT npm packages —
 * they are runtime-injected modules provided by Premiere Pro's UXP host.
 * You won't find them in node_modules. They only work inside Premiere Pro.
 *
 * Our own modules (audioAnalyzer, premiereApi) ARE regular files loaded
 * with relative paths, just like Node.js.
 */

// ── UXP runtime modules (injected by Premiere Pro) ───────────────────────────
const uxp = require("uxp");

// ── Our modules ───────────────────────────────────────────────────────────────
const { detectSilence } = require("./src/audioAnalyzer");
const { readFileAsBuffer, getClipsToProcess, applyOneCutAtATime } = require("./src/premiereApi");

// ── Panel lifecycle ───────────────────────────────────────────────────────────
uxp.entrypoints.setup({
  panels: {
    mainPanel: {
      show() {
        console.log("[SilenceCutter] Panel shown");
      },
      hide() {
        console.log("[SilenceCutter] Panel hidden");
      },
    },
  },
});

// ── UI element references ─────────────────────────────────────────────────────
const scopeEl = document.getElementById("scope");
const thresholdEl = document.getElementById("threshold");
const thresholdDisplay = document.getElementById("threshold-display");
const minDurationEl = document.getElementById("min-duration");
const minDurationDisplay = document.getElementById("min-duration-display");
const paddingEl = document.getElementById("padding");
const paddingDisplay = document.getElementById("padding-display");
const runBtn = document.getElementById("run-btn");
const statusEl = document.getElementById("status");

// ── Slider live-update displays ───────────────────────────────────────────────
thresholdEl.addEventListener("input", () => {
  thresholdDisplay.textContent = thresholdEl.value;
});

minDurationEl.addEventListener("input", () => {
  minDurationDisplay.textContent = parseFloat(minDurationEl.value).toFixed(1);
});

paddingEl.addEventListener("input", () => {
  paddingDisplay.textContent = parseFloat(paddingEl.value).toFixed(2);
});

// ── Status helpers ────────────────────────────────────────────────────────────
function setStatus(message, type = "info") {
  statusEl.textContent = message;
  statusEl.className = "status";
  if (type === "error") statusEl.classList.add("error");
  if (type === "success") statusEl.classList.add("success");
}

// ── Main pipeline ─────────────────────────────────────────────────────────────
runBtn.addEventListener("click", async () => {
  runBtn.disabled = true;

  try {
    // ── Step 1: Read settings from the UI ─────────────────────────────────
    const settings = {
      scope: scopeEl.value,                                  // "sequence" | "selected"
      thresholdDb: parseFloat(thresholdEl.value),            // e.g. -40
      minSilenceMs: parseFloat(minDurationEl.value) * 1000,  // convert s → ms
      paddingMs: parseFloat(paddingEl.value) * 1000,         // convert s → ms
    };

    console.log("[SilenceCutter] Starting with settings:", settings);
    setStatus("Getting clips from timeline…");

    // ── Step 2: Get clips to process from Premiere Pro ────────────────────
    const clips = await getClipsToProcess(settings.scope);

    if (clips.length === 0) {
      setStatus(
        settings.scope === "selected"
          ? "No clips selected. Select clips in the timeline first."
          : "No clips found in the active sequence.",
        "error"
      );
      return;
    }

    setStatus(`Analyzing ${clips.length} clip(s)…`);

    // ── Step 3: For each clip, read the source audio and detect silence ────
    //
    // We deduplicate by source file path so we don't re-analyze the same
    // media file if it appears on multiple tracks (e.g., video + audio
    // linked clips pointing to the same source).
    const analysisCache = {}; // sourcePath → silence regions in source seconds

    for (let i = 0; i < clips.length; i++) {
      const clip = clips[i];
      setStatus(`Analyzing clip ${i + 1} of ${clips.length}…`);

      if (analysisCache[clip.sourcePath] === undefined) {
        // Read the raw file bytes
        const arrayBuffer = await readFileAsBuffer(clip.sourcePath);

        // Run the silence detector on the full source file
        const silencesInFile = await detectSilence(arrayBuffer, {
          thresholdDb: settings.thresholdDb,
          minSilenceMs: settings.minSilenceMs,
          paddingMs: settings.paddingMs,
        });

        analysisCache[clip.sourcePath] = silencesInFile;
        console.log(
          `[SilenceCutter] ${clip.sourcePath}: found ${silencesInFile.length} silence region(s)`
        );
      }

      // Filter silence regions to only those that fall within THIS clip's
      // used portion of the source file (inPoint → outPoint).
      //
      // A clip might only use part of a longer source file. Silence regions
      // outside [inPointSec, endTimeSec - startTimeSec + inPointSec] are
      // irrelevant for this clip instance.
      const clipInSrc = clip.inPointSec;
      const clipOutSrc = clipInSrc + (clip.endTimeSec - clip.startTimeSec);

      clip.silences = analysisCache[clip.sourcePath].filter(
        (r) => r.start >= clipInSrc && r.end <= clipOutSrc
      );

      console.log(
        `[SilenceCutter] Clip at ${clip.startTimeSec.toFixed(2)}s: ` +
          `${clip.silences.length} silence(s) to cut`
      );
    }

    // ── Step 4: Apply cuts to the timeline ───────────────────────────────
    const totalSilences = clips.reduce((s, c) => s + c.silences.length, 0);

    if (totalSilences === 0) {
      setStatus("No silences found with the current settings.", "info");
      return;
    }

    setStatus(`Cutting ${totalSilences} silence region(s)…`);

    const cutsMade = await applyOneCutAtATime(
      clips,
      (current, total) => {
        setStatus(`Cutting… ${current} of ${total}`);
      }
    );

    setStatus(`Done! Made ${cutsMade} cut(s).`, "success");
    console.log("[SilenceCutter] Finished. Cuts made:", cutsMade);

  } catch (err) {
    console.error("[SilenceCutter] Error:", err);
    setStatus("Error: " + err.message, "error");
  } finally {
    runBtn.disabled = false;
  }
});
