import type { FlagsDocument } from "@pallattu/flags";

export interface DocumentDiff {
  addedFlags: string[];
  removedFlags: string[];
  modifiedFlags: string[];
  addedSegments: string[];
  removedSegments: string[];
  modifiedSegments: string[];
  hasChanges: boolean;
}

function diffMaps(
  left: Record<string, unknown>,
  right: Record<string, unknown>
): { added: string[]; removed: string[]; modified: string[] } {
  const leftKeys = new Set(Object.keys(left));
  const rightKeys = new Set(Object.keys(right));

  const added: string[] = [];
  const removed: string[] = [];
  const modified: string[] = [];

  for (const key of rightKeys) {
    if (!leftKeys.has(key)) {
      added.push(key);
    } else if (JSON.stringify(left[key]) !== JSON.stringify(right[key])) {
      modified.push(key);
    }
  }
  for (const key of leftKeys) {
    if (!rightKeys.has(key)) {
      removed.push(key);
    }
  }

  added.sort();
  removed.sort();
  modified.sort();
  return { added, removed, modified };
}

/** Computes structural additions, removals, and modifications between two FlagsDocuments. */
export function diffDocuments(left: FlagsDocument, right: FlagsDocument): DocumentDiff {
  const flagsDiff = diffMaps(left.flags, right.flags);
  const segDiff = diffMaps(left.segments ?? {}, right.segments ?? {});

  const hasChanges =
    flagsDiff.added.length > 0 ||
    flagsDiff.removed.length > 0 ||
    flagsDiff.modified.length > 0 ||
    segDiff.added.length > 0 ||
    segDiff.removed.length > 0 ||
    segDiff.modified.length > 0;

  return {
    addedFlags: flagsDiff.added,
    removedFlags: flagsDiff.removed,
    modifiedFlags: flagsDiff.modified,
    addedSegments: segDiff.added,
    removedSegments: segDiff.removed,
    modifiedSegments: segDiff.modified,
    hasChanges,
  };
}
