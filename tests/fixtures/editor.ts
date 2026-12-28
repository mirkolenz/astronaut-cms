import {
  $getRoot,
  createEditor,
  type AnyLexicalExtension,
  type LexicalEditor,
  type LexicalNode,
} from "lexical";
import { buildEditorFromExtensions, getExtensionDependencyFromEditor } from "@lexical/extension";
import { $convertToMarkdownString } from "@lexical/mdast";
import { $dfs } from "@lexical/utils";
import { bodyExtensions } from "@/client/editor/extensions";
import { MarkdownSourceExtension, type MarkdownSource } from "@/client/editor/markdown-source";

// A headless editor that fails the test on any error.
export const newEditor = (): LexicalEditor =>
  createEditor({
    onError: (error) => {
      throw error;
    },
  });

/** A headless editor of Markdown, with its source and the way to find a node of it. */
export interface TestEditor extends MarkdownSource {
  editor: LexicalEditor;
  /** The Markdown of the content as if all of it was edited. */
  print: () => string;
  key: (is: (node: LexicalNode) => boolean) => string;
}

export function openEditor(
  source: string,
  extension: AnyLexicalExtension = bodyExtensions.mdx,
): TestEditor {
  const editor = buildEditorFromExtensions(extension);
  const markdown = getExtensionDependencyFromEditor(editor, MarkdownSourceExtension).output;
  const error = markdown.load(source);

  if (error !== undefined) throw new Error(error);

  return {
    ...markdown,
    editor,
    print: () => editor.read("latest", $convertToMarkdownString),
    key: (is) =>
      editor.read(() => {
        const found = $dfs($getRoot()).find(({ node }) => is(node));

        if (!found) throw new Error("No such node.");

        return found.node.getKey();
      }),
  };
}
