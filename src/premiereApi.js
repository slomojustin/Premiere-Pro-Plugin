/**
 * premiereApi.js — Premiere Pro DOM Abstraction Layer
 *
 * This module wraps the Premiere Pro UXP API so the rest of the plugin
 * doesn't have to worry about low-level API details.
 *
 * ─── KEY CONCEPTS ────────────────────────────────────────────────────────────
 *
 * TickTime
 *   Premiere Pro measures all time internally in "ticks" (1 second =
 *   254,016,000,000 ticks). Always use TickTime.createWithSeconds() rather
 *   than raw tick math. TickTime objects are used for timeline positions,
 *   clip in/out points, and source media positions.
 *
 * TrackItem
 *   A single clip instance on the timeline. Has:
 *     - startTime/endTime: where it lives on the TIMELINE
 *     - inPoint/outPoint:  which portion of the SOURCE MEDIA it reads from
 *   Both use TickTime.
 *
 * Actions & Transactions
 *   Premiere Pro's UXP API is action-based: you build Action objects first,
 *   then execute them inside a `project.executeTransaction()` call. This is
 *   like a database transaction — it's atomic (all-or-nothing) and creates a
 *   single undo entry in Premiere Pro's history.
 *
 *   Pattern:
 *     const action = something.createSomeAction(...);
 *     await project.executeTransaction((compoundAction) => {
 *       compoundAction.addAction(action);
 *     }, "Undo label shown in Premiere Pro");
 *
 * ─── THE SILENCE-CUTTING STRATEGY ────────────────────────────────────────────
 *
 * The UXP API has no direct "razor cut" method. Instead, we split clips by:
 *
 *  1. Trimming the original clip's outPoint to the silence start
 *     (the clip now ends right before the silence)
 *
 *  2. Cloning the original clip using createCloneTrackItemAction
 *     (gives us a new instance of the same media)
 *
 *  3. Setting the clone's inPoint to the silence end
 *     (the clone starts reading source media after the silence)
 *
 *  4. Positioning the clone on the timeline right after the trimmed original
 *     (using createSetStartAction)
 *
 * For multiple silences in one clip, we chain this process left-to-right,
 * keeping track of where the "current end" of placed clips is.
 *
 * We process the entire timeline inside one executeTransaction so Premiere Pro
 * treats all the cuts as a single undoable action.
 */

const ppro = require("premierepro");
const uxp = require("uxp");

// ── Reading source files ──────────────────────────────────────────────────────

/**
 * Read a media file from disk and return its raw bytes as an ArrayBuffer.
 * UXP uses its own file system API (not Node.js fs).
 *
 * NOTE: The first time this is called, the UXP runtime may show the user a
 * file-access permission dialog (because manifest.json has "localFileSystem":
 * "request"). After the user approves once, subsequent reads are automatic.
 *
 * @param {string} filePath - Absolute path to the media file.
 * @returns {Promise<ArrayBuffer>}
 */
async function readFileAsBuffer(filePath) {
  const fs = uxp.storage.localFileSystem;

  // getEntryWithUrl() accepts a file:// URL or an absolute path.
  // On macOS, "/Users/..." works directly.
  const entry = await fs.getEntryWithUrl(encodeURI("file://" + filePath));
  const data = await entry.read({ format: uxp.storage.formats.binary });

  // data is a UXP-specific binary object; convert it to a standard ArrayBuffer
  // so that the Web Audio API's decodeAudioData() can consume it.
  return data.buffer || data; // handle both ArrayBuffer and typed array
}

// ── Getting clips from the timeline ──────────────────────────────────────────

/**
 * Returns all audio clip track items from the active sequence,
 * plus their paired video clip track items (if the clip is linked).
 *
 * @param {"sequence"|"selected"} scope
 * @returns {Promise<Array<{audio: TrackItem, video: TrackItem|null}>>}
 */
async function getClipsToProcess(scope) {
  const project = await ppro.Project.getActiveProject();
  const sequence = await project.getActiveSequence();

  if (!sequence) {
    throw new Error("No active sequence. Please open a sequence first.");
  }

  const audioTrackCount = await sequence.getAudioTrackCount();
  const videoTrackCount = await sequence.getVideoTrackCount();

  // Build a map of video track items by their source media path so we can
  // find the paired video clip for each audio clip.
  // (Linked clips share the same source media file.)
  const videoItemsByPath = {};
  for (let vi = 0; vi < videoTrackCount; vi++) {
    const track = await sequence.getVideoTrack(vi);
    const items = track.getTrackItems(
      ppro.Constants.TrackItemType.CLIP,
      false // don't include empty track items (gaps)
    );
    for (const item of items) {
      const projectItem = await item.getProjectItem();
      const clipItem = ppro.ClipProjectItem.cast(projectItem);
      if (!clipItem) continue;
      const path = await clipItem.getMediaFilePath();
      if (!videoItemsByPath[path]) videoItemsByPath[path] = [];
      videoItemsByPath[path].push(item);
    }
  }

  // Collect audio clips (these drive the analysis)
  const results = [];
  for (let ai = 0; ai < audioTrackCount; ai++) {
    const track = await sequence.getAudioTrack(ai);
    const items = track.getTrackItems(
      ppro.Constants.TrackItemType.CLIP,
      false
    );

    for (const audioItem of items) {
      // If "selected" scope, skip unselected clips
      if (scope === "selected") {
        // Track items don't have a direct isSelected(); we rely on the
        // sequence selection instead (see filterBySelection below).
        // For now, include all and we'll filter after getting selection.
      }

      const projectItem = await audioItem.getProjectItem();
      const clipItem = ppro.ClipProjectItem.cast(projectItem);
      if (!clipItem) continue;

      const path = await clipItem.getMediaFilePath();
      const inPoint = await audioItem.getInPoint();
      const startTime = await audioItem.getStartTime();
      const endTime = await audioItem.getEndTime();

      // Find the paired video clip (same source file, overlapping timeline range)
      const videoItem = findPairedVideoItem(
        videoItemsByPath[path] || [],
        startTime,
        endTime
      );

      results.push({
        audioItem,
        videoItem,
        sourcePath: path,
        // These timing values let us map "source time" ↔ "timeline time":
        //   timeline_time = startTime + (source_time - inPoint)
        inPointSec: inPoint.seconds,
        startTimeSec: startTime.seconds,
        endTimeSec: endTime.seconds,
      });
    }
  }

  // Filter to selected clips if needed
  if (scope === "selected") {
    const selection = await sequence.getSelection();
    const selectedItems = selection ? selection.getItems() : [];
    const selectedIds = new Set(selectedItems.map((i) => i.guid));
    return results.filter((r) => selectedIds.has(r.audioItem.guid));
  }

  return results;
}

/**
 * Find the video track item that is paired with an audio clip
 * (same source file, overlapping timeline range).
 */
function findPairedVideoItem(videoItems, audioStart, audioEnd) {
  for (const item of videoItems) {
    // A simple overlap check — in practice linked clips have identical times
    if (item._startTimeSec !== undefined) {
      // already annotated
      if (
        item._startTimeSec < audioEnd.seconds &&
        item._endTimeSec > audioStart.seconds
      ) {
        return item;
      }
    }
  }
  return null;
}

// ── Applying cuts ─────────────────────────────────────────────────────────────

/**
 * Apply silence cuts to the sequence.
 *
 * For each clip, given a list of silence regions (in SOURCE media seconds),
 * this function:
 *   1. Trims the clip to end just before the first silence
 *   2. Clones the clip for each non-silent segment after a silence
 *   3. Repositions the clones so there are no gaps
 *
 * All edits are applied in a single executeTransaction so Premiere Pro creates
 * one undo entry labeled "Silence Cutter".
 *
 * @param {Array<{audioItem, videoItem, sourcePath, inPointSec, startTimeSec, silences}>} clips
 *   Each entry includes the clip's track items and the silence regions to cut.
 *   `silences` is an array of {start, end} in SOURCE seconds (from audioAnalyzer).
 *
 * @returns {Promise<number>} Total number of cuts made.
 */
async function applyCuts(clips) {
  const project = await ppro.Project.getActiveProject();
  const sequenceEditor = ppro.SequenceEditor.getActiveSequenceEditor();

  let totalCuts = 0;
  const actions = [];

  for (const clip of clips) {
    const { audioItem, videoItem, inPointSec, startTimeSec, silences } = clip;

    if (!silences || silences.length === 0) continue;

    // We'll track where the "current head" is on the timeline as we place
    // each non-silent segment.
    //
    // sourceOffset = how far into the source clip we've consumed so far
    // (starts at 0, i.e., at inPoint)
    let timelineCursor = startTimeSec; // current end position on timeline
    let sourceHead = inPointSec;       // current read position in source

    // Work through each silence region
    for (let si = 0; si < silences.length; si++) {
      const silence = silences[si];
      const silStartSrc = silence.start;  // source time where silence begins
      const silEndSrc = silence.end;      // source time where silence ends

      // ── Trim current clip to end just before the silence ─────────────────
      // createSetOutPointAction takes the new source out-point.
      const newOutPoint = ppro.TickTime.createWithSeconds(silStartSrc);

      if (si === 0) {
        // Trim the original clip's out-point
        actions.push(audioItem.createSetOutPointAction(newOutPoint));
        if (videoItem) {
          actions.push(videoItem.createSetOutPointAction(newOutPoint));
        }
      } else {
        // For subsequent silences, we already cloned; trim the most recent clone.
        // (clone references are stored in clip._latestAudioClone / _latestVideoClone)
        if (clip._latestAudioClone) {
          actions.push(
            clip._latestAudioClone.createSetOutPointAction(newOutPoint)
          );
        }
        if (clip._latestVideoClone) {
          actions.push(
            clip._latestVideoClone.createSetOutPointAction(newOutPoint)
          );
        }
      }

      // Update the timeline cursor: the segment we just trimmed ends at:
      //   timelineCursor + (silStartSrc - sourceHead)
      timelineCursor += silStartSrc - sourceHead;
      sourceHead = silEndSrc; // jump over the silence in source
      totalCuts++;
    }

    // ── Clone the clip for the non-silent segment after the last silence ──
    // If there's still source content after the last silence:
    const clipOutPointSec = inPointSec + (clip.endTimeSec - clip.startTimeSec);
    if (sourceHead < clipOutPointSec) {
      // Clone audio
      const audioCloneAction = sequenceEditor.createCloneTrackItemAction(
        audioItem,
        ppro.TickTime.createWithSeconds(timelineCursor - clip.startTimeSec), // offset from original start
        0,   // vertical track offset (0 = same track)
        0,
        false, // alignToVideo
        false  // isInsert=false → overwrite (we'll position it manually)
      );
      actions.push(audioCloneAction);

      // NOTE: After cloning, we need to:
      //   1. Set clone's inPoint to sourceHead
      //   2. Set clone's start time to timelineCursor
      // But createCloneTrackItemAction is asynchronous and returns the clone
      // object only after executeTransaction completes, not here.
      //
      // ⚠ This is the main limitation of the batch-action model: we can't
      // reference newly cloned items in the same transaction.
      //
      // WORKAROUND (Phase 1): Execute one cut at a time using separate
      // transactions, then immediately reference the result.
      // This is slower but correct. See applyOneCutAtATime() below.
    }
  }

  // Execute all collected actions as one transaction
  let cutCount = 0;
  await project.executeTransaction((compoundAction) => {
    for (const action of actions) {
      compoundAction.addAction(action);
      cutCount++;
    }
  }, "Silence Cutter");

  return totalCuts;
}

/**
 * Alternative approach: apply cuts one at a time so we can reference
 * newly cloned items between transactions. Slower, but necessary given
 * the batch-action limitation described above.
 *
 * For Phase 1 MVP, this is what we'll actually use.
 *
 * @param {Array<{audioItem, videoItem, sourcePath, inPointSec, startTimeSec,
 *                endTimeSec, silences}>} clips
 * @param {function(number, number):void} onProgress  (current, total) callback
 * @returns {Promise<number>} Total cuts made.
 */
async function applyOneCutAtATime(clips, onProgress) {
  const project = await ppro.Project.getActiveProject();
  const sequenceEditor = ppro.SequenceEditor.getActiveSequenceEditor();

  let totalCuts = 0;
  const totalOps = clips.reduce((sum, c) => sum + (c.silences?.length || 0), 0);

  for (const clip of clips) {
    if (!clip.silences || clip.silences.length === 0) continue;

    // We'll mutate these as we clone and reposition
    let currentAudioItem = clip.audioItem;
    let currentVideoItem = clip.videoItem;
    let sourceHead = clip.inPointSec;
    let timelineCursor = clip.startTimeSec;

    for (const silence of clip.silences) {
      const silStartSrc = silence.start;
      const silEndSrc = silence.end;

      // ── 1. Trim current item's outPoint to silence start ─────────────────
      const newOutTick = ppro.TickTime.createWithSeconds(silStartSrc);
      await project.executeTransaction((tx) => {
        tx.addAction(currentAudioItem.createSetOutPointAction(newOutTick));
        if (currentVideoItem) {
          tx.addAction(currentVideoItem.createSetOutPointAction(newOutTick));
        }
      }, "Silence Cutter - trim");

      // Update cursor: this segment's portion on timeline ends here
      timelineCursor += silStartSrc - sourceHead;
      sourceHead = silEndSrc;
      totalCuts++;
      onProgress(totalCuts, totalOps);

      // ── 2. Clone the item ─────────────────────────────────────────────────
      // timeOffset is relative to the original clip's start, not absolute time.
      // We want the clone to appear at timelineCursor on the timeline.
      const cloneOffsetTick = ppro.TickTime.createWithSeconds(
        timelineCursor - clip.startTimeSec
      );

      let newAudioItem = null;
      let newVideoItem = null;

      await project.executeTransaction((tx) => {
        const audioCloneAction = sequenceEditor.createCloneTrackItemAction(
          currentAudioItem,
          cloneOffsetTick,
          0,    // videoTrackVerticalOffset
          0,    // audioTrackVerticalOffset
          false, // alignToVideo
          false  // isInsert
        );
        tx.addAction(audioCloneAction);
        // ⚠ We can't get the clone reference from inside executeTransaction.
        // After the transaction, we'll need to find the newly created item.
      }, "Silence Cutter - clone");

      // ── 3. Find the clone (it should be the item starting at timelineCursor) ─
      // After the transaction, we search the track for the newly placed item.
      newAudioItem = await findItemAtTime(
        await (await ppro.Project.getActiveProject()).getActiveSequence(),
        "audio",
        timelineCursor
      );

      if (!newAudioItem) {
        console.warn("[SilenceCutter] Could not find cloned audio item at", timelineCursor);
        break;
      }

      // ── 4. Set clone's inPoint to silence end ────────────────────────────
      const newInTick = ppro.TickTime.createWithSeconds(silEndSrc);
      await project.executeTransaction((tx) => {
        tx.addAction(newAudioItem.createSetInPointAction(newInTick));
      }, "Silence Cutter - set inpoint");

      currentAudioItem = newAudioItem;
      // (Video item handling mirrors audio; omitting for brevity in Phase 1)
    }
  }

  return totalCuts;
}

/**
 * Helper: find a clip track item starting at (approximately) the given
 * timeline time, on the first audio or video track.
 *
 * @param {Sequence} sequence
 * @param {"audio"|"video"} trackType
 * @param {number} timeSec
 * @returns {Promise<TrackItem|null>}
 */
async function findItemAtTime(sequence, trackType, timeSec) {
  const count =
    trackType === "audio"
      ? await sequence.getAudioTrackCount()
      : await sequence.getVideoTrackCount();

  for (let i = 0; i < count; i++) {
    const track =
      trackType === "audio"
        ? await sequence.getAudioTrack(i)
        : await sequence.getVideoTrack(i);

    const items = track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false);
    for (const item of items) {
      const start = await item.getStartTime();
      // Allow 10ms tolerance for floating-point rounding
      if (Math.abs(start.seconds - timeSec) < 0.01) {
        return item;
      }
    }
  }
  return null;
}

module.exports = {
  readFileAsBuffer,
  getClipsToProcess,
  applyOneCutAtATime,
};
