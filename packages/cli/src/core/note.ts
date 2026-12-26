import type { FindingType, PhrenResult } from "../shared.js";
import { forwardErr, phrenErr, phrenOk, PhrenError } from "../shared.js";
import { addFinding, applyFindingTypePrefix } from "./finding.js";
import { getNote, markNotePromoted, type NoteItem } from "../data/notes.js";
import { readFindings } from "../data/access.js";
import { normalizeFindingText, withoutTypeTag } from "../content/metadata.js";

export interface PromoteNoteResult {
  note: NoteItem;
  finding: string;
  message: string;
}

/** Copy a note into durable findings while retaining and marking its daily-note source. */
export function promoteNote(
  phrenPath: string,
  project: string,
  selector: string,
  findingType?: FindingType,
): PhrenResult<PromoteNoteResult> {
  const found = getNote(phrenPath, project, selector);
  if (!found.ok) return forwardErr(found);
  if (found.data.promoted) {
    return phrenErr(`Note ${found.data.id} has already been promoted.`, PhrenError.VALIDATION_ERROR);
  }
  const added = addFinding(phrenPath, project, found.data.text, undefined, findingType);
  if (!added.ok) return phrenErr(added.message, PhrenError.VALIDATION_ERROR);
  const finding = applyFindingTypePrefix(found.data.text, findingType);
  if (added.status === "skipped") {
    const active = readFindings(phrenPath, project);
    if (!active.ok) return forwardErr(active);
    const expected = withoutTypeTag(normalizeFindingText(finding));
    if (!expected || !active.data.some((item) =>
      item.status === "active" && withoutTypeTag(normalizeFindingText(item.text)) === expected
    )) {
      return phrenErr("A similar finding exists. The note is still open. Review the wording and retry.", PhrenError.VALIDATION_ERROR);
    }
  }
  const marked = markNotePromoted(phrenPath, project, found.data.id);
  if (!marked.ok) return forwardErr(marked);
  return phrenOk({ note: marked.data, finding, message: added.message });
}
