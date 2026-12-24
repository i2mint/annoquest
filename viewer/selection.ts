/**
 * The passage the reader selected in a document, and what a new selection does to it.
 *
 * Once the comment box is open its passage is settled: a click in the page (which empties the
 * selection) or other selected words change nothing until the comment is saved or cancelled.
 */
import type { Target } from '../src/spec';

export interface Selected {
  doc: string;
  target: Target;
  text: string;
  /** The page it was selected on; the reader may follow a link while writing. */
  url?: string;
  /** The comment box is open on it. */
  open?: boolean;
  /** The comment kept from before a reload: the box opens with it. */
  restored?: string;
}

/** The selection after the page reported `next` (null: nothing is selected any more). */
export const select = (now: Selected | null, next: Selected | null): Selected | null => (now?.open ? now : next);
