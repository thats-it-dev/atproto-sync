import DiffMatchPatch from 'diff-match-patch';

export interface MergeResult {
  /** false when one or more local edits conflicted or could not be applied (their edits are absent from merged). */
  clean: boolean;
  merged: string;
}

const dmp = new DiffMatchPatch();

interface EditSpan {
  start: number;
  end: number;
  replacement: string;
}

/** Extract coalesced edit intervals in base-string coordinates from a diff. */
function editSpans(base: string, target: string): EditSpan[] {
  const diffs = dmp.diff_main(base, target);
  const spans: EditSpan[] = [];
  let pos = 0;
  let cur: EditSpan | null = null;
  for (const [op, text] of diffs) {
    if (op === 0) {
      if (cur) {
        spans.push(cur);
        cur = null;
      }
      pos += text.length;
    } else if (op === -1) {
      if (!cur) cur = { start: pos, end: pos + text.length, replacement: '' };
      else cur.end += text.length;
      pos += text.length;
    } else {
      if (!cur) cur = { start: pos, end: pos, replacement: text };
      else cur.replacement += text;
    }
  }
  if (cur) spans.push(cur);
  return spans;
}

function spansConflict(a: EditSpan, b: EditSpan): boolean {
  // Identical edit at identical base span does not conflict.
  if (a.start === b.start && a.end === b.end && a.replacement === b.replacement) return false;
  // Pure insertions at the exact same offset with different text conflict.
  if (a.start === a.end && b.start === b.end) return a.start === b.start;
  // Insertion inside or at the boundary of a non-empty edit span, or overlapping non-empty spans.
  if (a.start === a.end) return a.start >= b.start && a.start <= b.end;
  if (b.start === b.end) return b.start >= a.start && b.start <= a.end;
  return a.start < b.end && b.start < a.end;
}

/**
 * Character-level three-way merge (the algorithm Obsidian Sync uses for
 * markdown): patches base→local, fuzzily applied onto remote. Compatible edits
 * to the same line both survive; where both sides edit the same region
 * incompatibly or a patch cannot apply, remote's text stands and the caller is
 * told via clean=false so the local version can be stashed rather than silently lost.
 */
export function merge3(base: string, local: string, remote: string): MergeResult {
  if (local === base) return { clean: true, merged: remote };
  if (remote === base || remote === local) return { clean: true, merged: local };
  // Simultaneous creates on both sides with no common ancestor cannot be
  // fuzzily merged without concatenating unrelated documents.
  if (base === '') {
    if (local === '') return { clean: true, merged: remote };
    if (remote === '') return { clean: true, merged: local };
    return { clean: false, merged: remote };
  }
  // Detect overlapping incompatible edits before fuzzy patching can silently
  // overwrite one side's replacement while reporting clean=true.
  const localSpans = editSpans(base, local);
  const remoteSpans = editSpans(base, remote);
  for (const a of localSpans) {
    for (const b of remoteSpans) {
      if (spansConflict(a, b)) {
        return { clean: false, merged: remote };
      }
    }
  }
  const patches = dmp.patch_make(base, local);
  const [merged, applied] = dmp.patch_apply(patches, remote);
  return { clean: applied.every(Boolean), merged };
}
