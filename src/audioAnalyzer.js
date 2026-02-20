/**
 * audioAnalyzer.js — Silence Detection Engine
 *
 * This module has ZERO Premiere Pro dependencies. It works purely on raw audio
 * data, so you can test it in any browser (or Node.js with a Web Audio polyfill)
 * without opening Premiere Pro at all.
 *
 * ─── HOW IT WORKS ────────────────────────────────────────────────────────────
 *
 * 1. DECODE: We receive the audio file as an ArrayBuffer (raw bytes). The Web
 *    Audio API's `AudioContext.decodeAudioData()` handles the codec work — it
 *    can decode MP4/AAC, WAV, AIFF, MP3, etc. automatically.
 *
 * 2. MIX TO MONO: Multi-channel audio (stereo, 5.1…) is averaged down to a
 *    single array of float samples in the range [-1.0, 1.0].
 *
 * 3. WINDOW RMS: We slide a small analysis window (default 50ms) across the
 *    samples. For each window we compute the RMS (Root Mean Square), which is
 *    a measure of "loudness" that matches how our ears perceive volume.
 *
 *    RMS formula:
 *      rms = sqrt( (1/N) * Σ(sample²) )
 *
 * 4. CONVERT TO dBFS: We convert the RMS value to decibels relative to full
 *    scale (dBFS), which is the unit Premiere Pro uses for audio levels.
 *
 *    dBFS formula:
 *      dBFS = 20 * log10(rms)     (0 dBFS = maximum, -∞ = silence)
 *
 *    We add a tiny epsilon (1e-9) before the log to avoid log(0) = -Infinity.
 *
 * 5. FIND SILENCE: Any window whose dBFS is below the user's threshold is
 *    marked "silent". Adjacent silent windows are merged into silence regions.
 *
 * 6. FILTER BY MIN DURATION: Regions shorter than `minSilenceMs` are ignored
 *    (e.g., brief stops between syllables shouldn't trigger a cut).
 *
 * 7. APPLY PADDING: Each region is shrunk by `paddingMs` on each side, so a
 *    tiny sliver of silence remains at each cut point. This prevents the audio
 *    from feeling brutally clipped.
 *
 * ─── OUTPUT FORMAT ───────────────────────────────────────────────────────────
 *
 *   [ { start: 2.31, end: 3.95 }, { start: 7.02, end: 8.40 }, … ]
 *
 * Times are in SECONDS from the start of the audio file.
 * These regions should be cut and ripple-deleted from the timeline.
 */

/**
 * Detect silence regions in an audio file.
 *
 * @param {ArrayBuffer} arrayBuffer - Raw bytes of the audio/video file.
 * @param {object} settings
 * @param {number} settings.thresholdDb    - Level below which audio is "silent" (e.g. -40).
 * @param {number} settings.minSilenceMs   - Minimum silence length to cut (e.g. 500ms).
 * @param {number} settings.paddingMs      - Silence to leave at each edge of a cut (e.g. 50ms).
 * @param {number} [settings.windowMs=50]  - Analysis window size in ms (default 50ms).
 * @returns {Promise<Array<{start: number, end: number}>>} Silence regions in seconds.
 */
async function detectSilence(arrayBuffer, settings) {
  const {
    thresholdDb,
    minSilenceMs,
    paddingMs,
    windowMs = 50,
  } = settings;

  // ── Step 1: Decode audio ────────────────────────────────────────────────────
  // AudioContext is a Web API available in UXP's Chromium environment.
  // decodeAudioData handles codec decoding (AAC, WAV, MP3, etc.).
  const audioCtx = new AudioContext();
  let audioBuffer;
  try {
    // decodeAudioData expects an ArrayBuffer. It returns an AudioBuffer with:
    //   .sampleRate     — samples per second (e.g. 48000)
    //   .numberOfChannels — 1 for mono, 2 for stereo, etc.
    //   .getChannelData(ch) — Float32Array of samples for one channel
    audioBuffer = await audioCtx.decodeAudioData(arrayBuffer);
  } finally {
    // Always close the AudioContext when done — it holds OS audio resources.
    audioCtx.close();
  }

  const sampleRate = audioBuffer.sampleRate; // samples per second

  // ── Step 2: Mix to mono ─────────────────────────────────────────────────────
  // Average all channels so we analyze overall loudness, not just one channel.
  const numChannels = audioBuffer.numberOfChannels;
  const numSamples = audioBuffer.length;
  const mono = new Float32Array(numSamples);

  for (let ch = 0; ch < numChannels; ch++) {
    const channelData = audioBuffer.getChannelData(ch);
    for (let i = 0; i < numSamples; i++) {
      mono[i] += channelData[i] / numChannels;
    }
  }

  // ── Step 3 & 4: Windowed RMS → dBFS ────────────────────────────────────────
  const windowSamples = Math.round((windowMs / 1000) * sampleRate);
  const numWindows = Math.floor(numSamples / windowSamples);

  // We'll store the dBFS level for each window.
  const levels = new Float32Array(numWindows);

  for (let w = 0; w < numWindows; w++) {
    const start = w * windowSamples;
    const end = start + windowSamples;

    // Sum of squares for RMS
    let sumOfSquares = 0;
    for (let i = start; i < end; i++) {
      sumOfSquares += mono[i] * mono[i];
    }
    const rms = Math.sqrt(sumOfSquares / windowSamples);

    // Convert to dBFS. Add epsilon to avoid log10(0) = -Infinity.
    levels[w] = 20 * Math.log10(rms + 1e-9);
  }

  // ── Step 5: Find silence regions ────────────────────────────────────────────
  // A window is "silent" if its level is below the threshold.
  const windowDurationSec = windowMs / 1000;
  const silenceRegions = [];
  let silenceStart = null;

  for (let w = 0; w <= numWindows; w++) {
    const isSilent = w < numWindows && levels[w] < thresholdDb;

    if (isSilent && silenceStart === null) {
      // Silence begins
      silenceStart = w * windowDurationSec;
    } else if (!isSilent && silenceStart !== null) {
      // Silence ends
      const silenceEnd = w * windowDurationSec;
      silenceRegions.push({ start: silenceStart, end: silenceEnd });
      silenceStart = null;
    }
  }

  // ── Step 6: Filter by minimum duration ─────────────────────────────────────
  const minSilenceSec = minSilenceMs / 1000;
  const longEnough = silenceRegions.filter(
    (r) => r.end - r.start >= minSilenceSec
  );

  // ── Step 7: Apply padding ───────────────────────────────────────────────────
  // Shrink each silence region by paddingMs on each side.
  // This leaves a natural breath of silence at each cut point.
  const paddingSec = paddingMs / 1000;
  const padded = longEnough
    .map((r) => ({
      start: r.start + paddingSec,
      end: r.end - paddingSec,
    }))
    .filter((r) => r.end > r.start); // Discard if padding ate the whole region

  return padded;
}

// Export for use by index.js
// (UXP uses CommonJS-style module.exports)
module.exports = { detectSilence };
