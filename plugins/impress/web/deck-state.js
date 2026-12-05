/**
 * deck-state.js — the editor's command history (undo/redo) and the
 * autosave delta. Pure: no DOM, tested by `deck-state.test.mjs`.
 *
 * History keeps whole-deck snapshots (JSON strings of title, theme and
 * slides; pictures are referenced, never inlined, so a snapshot is small).
 * Every edit lands in the window's `markDirty`, which commits a snapshot:
 * at once for a discrete command (add a slide, move a picture), after a
 * short pause for typing, so a word is one step rather than a step per key.
 */

export function createHistory({ limit = 100 } = {}) {
  let undoStack = [];
  let redoStack = [];
  let base = null;
  return {
    /** Start over from a snapshot (a deck was opened). */
    reset(snapshot) {
      undoStack = [];
      redoStack = [];
      base = snapshot;
    },
    /** Record the state after a command. False when nothing changed. */
    commit(snapshot) {
      if (base === null) { base = snapshot; return false; }
      if (snapshot.json === base.json) {
        base = snapshot; // the selection may have moved
        return false;
      }
      undoStack.push(base);
      if (undoStack.length > limit) undoStack.shift();
      redoStack = [];
      base = snapshot;
      return true;
    },
    /** The snapshot to restore, or null. `current` is the live state (it
     *  may hold edits not committed yet: they become the redo step). */
    undo(current) {
      if (current && base && current.json !== base.json) {
        undoStack.push(base);
        base = current;
      }
      if (!undoStack.length) return null;
      redoStack.push(base);
      base = undoStack.pop();
      return base;
    },
    redo() {
      if (!redoStack.length) return null;
      undoStack.push(base);
      base = redoStack.pop();
      return base;
    },
    canUndo(current) { return undoStack.length > 0 || !!(current && base && current.json !== base.json); },
    canRedo() { return redoStack.length > 0; },
    get size() { return { undo: undoStack.length, redo: redoStack.length }; },
  };
}

/**
 * What an autosave sends. `saved` and `current` are the slides as JSON
 * strings (one per slide). With the same number of slides only the changed
 * ones go (`{ changes: [{ index, slide }] }`); a slide added, removed or
 * moved sends the whole deck (`{ full: true }`).
 */
export function slideDelta(saved, current) {
  if (!Array.isArray(saved) || saved.length !== current.length) return { full: true, changes: [] };
  const changes = [];
  current.forEach((json, index) => {
    if (json !== saved[index]) changes.push(index);
  });
  // A reorder shows as most slides changing: one full save is cheaper.
  if (changes.length > 1 && changes.length > current.length / 2) return { full: true, changes: [] };
  return { full: false, changes };
}
