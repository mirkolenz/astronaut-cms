/** Carries edits over to the source of a content, so what nobody edited stays as it is written there. */
import { diffArrays } from "diff";
import type { Nodes } from "mdast";
import { $parseMarkdown, treeContent } from "@/client/editor/markdown";
import { descendants, effectiveDefinitions } from "@/shared/markdown-images";
import { weakMemo } from "@/shared/memo";

/** The text a content was read from, and how it prints without an edit. */
export interface Origin {
  source: string;
  /** Missing until it is loaded. */
  print?: string;
}

/** A block, or the start or end of a container, whose blocks are pieces of their own. */
interface Piece {
  type: string;
  /** What it says, however it is written. */
  content: string;
  /** The space before it. */
  gap: string;
  text: string;
}

/** A text cut into its pieces, which leave out nothing. */
function $piecesOf(source: string): Piece[] {
  const root = $parseMarkdown(source);
  const definitions = effectiveDefinitions(root);
  const pieces: Piece[] = [];
  let end = 0;

  // With what its references lead to, which another definition can change.
  const contentOf = (node: Nodes): string =>
    treeContent([
      node,
      ...descendants(node).flatMap((child) =>
        child.type === "linkReference" || child.type === "imageReference"
          ? [definitions.get(child.identifier)]
          : [],
      ),
    ]);

  const add = ({ type }: Nodes, content: string, to = source.length): void => {
    const text = source.slice(end, to).trim();
    const start = text ? source.indexOf(text, end) : to;

    pieces.push({ type, content, gap: source.slice(end, start), text });
    end = start + text.length;
  };

  const walk = (node: Nodes): void => {
    const isContainer =
      node.type === "root" || node.type === "list" || node.type === "mdxJsxFlowElement";
    const items: Nodes[] = isContainer ? node.children : [];
    // A component on one line has none, since its text is no block of its own.
    const start = items[0]?.position?.start.offset;

    if (start === undefined) return add(node, contentOf(node), node.position?.end.offset);

    add(node, treeContent({ ...node, children: [] }), start);
    items.forEach(walk);
    add(node, "end", node.position?.end.offset);
  };

  walk(root);

  return pieces;
}

const $originPieces = weakMemo(({ source, print = source }: Origin) => ({
  from: $piecesOf(source),
  was: $piecesOf(print),
}));

/**
 * The Markdown `next` with everything that is as in the print of `origin` spelled as in its source.
 * It is `next` itself where that would not read as the same content.
 */
export function $mergeEdits(origin: Origin, next: string): string {
  if (origin.print === undefined || next === origin.print) return origin.source;

  try {
    const { from, was } = $originPieces(origin);
    const now = $piecesOf(next);
    const merged: Piece[] = [];
    let at = 0;
    let removed = 0;

    const changes = diffArrays(was, now, {
      comparator: (a, b) => a.text === b.text && a.content === b.content,
    });

    for (const change of changes) {
      if (change.removed) {
        removed = change.value.length;
        continue;
      }

      if (!change.added) at += removed;

      for (const [index, piece] of change.value.entries()) {
        // An edited piece takes the place of a removed one.
        const old = change.added && index >= removed ? undefined : from[at + index];
        const isSamePlace =
          old?.type === piece.type && from[at + index - 1]?.type === merged.at(-1)?.type;

        merged.push({
          ...(change.added || !old ? piece : old),
          gap: isSamePlace ? old.gap : piece.gap,
        });
      }

      at += change.added ? removed : change.value.length;
      removed = 0;
    }

    const text = merged.map((piece) => piece.gap + piece.text).join("");
    const read = $piecesOf(text);
    const isSame =
      read.length === merged.length &&
      read.every(({ content }, index) => content === merged[index]?.content);

    return isSame ? text : next;
  } catch {
    return next;
  }
}
