import {
  useRef,
  useEffect,
  useLayoutEffect,
  useMemo,
  useImperativeHandle,
  type ClipboardEvent,
  type CSSProperties,
  type MouseEvent,
  type Ref,
} from "react";
import { useTranslation } from "react-i18next";
import type { Root } from "mdast";
import { defaultHandlers } from "mdast-util-to-markdown";
import {
  $getRoot,
  $getSelection,
  $isNodeSelection,
  COMMAND_PRIORITY_BEFORE_CRITICAL,
  COMMAND_PRIORITY_HIGH,
  COMMAND_PRIORITY_LOW,
  COPY_COMMAND,
  CUT_COMMAND,
  KEY_BACKSPACE_COMMAND,
  KEY_DELETE_COMMAND,
  KEY_DOWN_COMMAND,
  getNearestEditorFromDOMNode,
  mergeRegister,
  type LexicalEditor,
} from "lexical";
import {
  MDXEditor,
  type MDXEditorMethods,
  type MDXEditorProps,
  type Realm,
  NESTED_EDITOR_UPDATED_COMMAND,
  activeEditor$,
  addComposerChild$,
  addExportVisitor$,
  addToMarkdownExtension$,
  createActiveEditorSubscription$,
  createRootEditorSubscription$,
  historyState$,
  rootEditor$,
  setMarkdown$,
  realmPlugin,
  headingsPlugin,
  listsPlugin,
  quotePlugin,
  thematicBreakPlugin,
  markdownShortcutPlugin,
  linkPlugin,
  linkDialogPlugin,
  imagePlugin,
  tablePlugin,
  codeBlockPlugin,
  codeMirrorPlugin,
  CodeMirrorEditor,
  diffSourcePlugin,
  toolbarPlugin,
  jsxPlugin,
  BoldItalicUnderlineToggles,
  CodeToggle,
  ListsToggle,
  BlockTypeSelect,
  CreateLink,
  DiffSourceToggleWrapper,
} from "@mdxeditor/editor";
import { components } from "virtual:astronaut-cms/user-config";
import { toJsxDescriptors } from "@/client/lib/component-descriptors";
import {
  $caretBetweenBlocks,
  $caretBlock,
  $gapAt,
  $isBlank,
  $isEmptyLine,
  $isSkippedLine,
  pruneEmptyLines,
} from "@/client/lib/empty-lines";
import { isComponentMdx, parseMdx, pasteText } from "@/client/lib/editor-content";
import { textEditorAt } from "@/client/lib/text-editors";
import { createSourcePreserver } from "@/client/lib/markdown-source";
import { blockActions, isJsxNode } from "@/client/lib/block-editing";
import {
  $isNodeSelected,
  getSelectedBlock,
  select,
  setBodyRealm,
} from "@/client/stores/inspector-store";
import { syncHistory } from "@/client/stores/form-store";
import { pageHistory, registerSkipUnchanged } from "@/client/lib/page-history";
import { CmsImageDialog } from "@/client/components/editors/cms-image-dialog";
import { useAssetResolver } from "@/client/queries/use-media";
import { InsertButton, InsertMenu, insertEditor$ } from "@/client/components/editors/insert-menu";

// The style edited blocks are written in. The others keep their source text.
const MARKDOWN_STYLE: MDXEditorProps["toMarkdownOptions"] = {
  bullet: "-",
  emphasis: "_",
  strong: "*",
  rule: "-",
  listItemIndent: "one",
};

/**
 * The preview of an image no media library lists. Loading its own source would
 * reach whatever host the content names, before anyone reviewed it.
 */
const UNLISTED_IMAGE = `data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96"><rect x="1" y="1" width="94" height="94" fill="none" stroke="gray" stroke-dasharray="4"/></svg>',
)}`;

export interface MdxEditorHandle {
  /** The current markdown, with an edit still pending in a nested editor written back first. */
  flush: () => string;
}

interface MdxEditorProps {
  markdown: string;
  onChange: (markdown: string) => void;
  /**
   * Called on each edit inside a component, which reaches `onChange` only once
   * its nested editor loses focus or the editor is flushed.
   */
  onDirty: () => void;
  format: "md" | "mdx";
  ref?: Ref<MdxEditorHandle>;
}

export function MdxEditor({ markdown, onChange, onDirty, format, ref }: MdxEditorProps) {
  const { t } = useTranslation();
  const editorRef = useRef<MDXEditorMethods>(null);
  const realmRef = useRef<Realm | null>(null);
  const onDirtyRef = useRef(onDirty);
  const prevMarkdownRef = useRef(markdown);
  // The markdown the editor content was last loaded from.
  const sourceRef = useRef(markdown);
  const resolveAsset = useAssetResolver();

  useLayoutEffect(() => {
    onDirtyRef.current = onDirty;
  }, [onDirty]);

  useEffect(() => {
    setBodyRealm(realmRef.current);

    return () => setBodyRealm(null);
  }, []);

  useEffect(() => {
    if (markdown !== prevMarkdownRef.current) {
      prevMarkdownRef.current = markdown;
      editorRef.current?.setMarkdown(markdown);
    }
  }, [markdown]);

  useImperativeHandle(
    ref,
    () => ({
      flush: () => {
        realmRef.current
          ?.getValue(activeEditor$)
          ?.dispatchCommand(NESTED_EDITOR_UPDATED_COMMAND, undefined);

        return editorRef.current?.getMarkdown() ?? prevMarkdownRef.current;
      },
    }),
    [],
  );

  // Normalizing the initial markdown is not an edit.
  const handleChange = (value: string, initialMarkdownNormalize: boolean) => {
    if (initialMarkdownNormalize) return;

    prevMarkdownRef.current = value;
    onChange(value);
  };

  // A click in the text outside every component leaves nothing selected.
  const handleClick = (event: MouseEvent<HTMLDivElement>) => {
    const target = event.target;

    if (
      target instanceof Element &&
      event.currentTarget.contains(target) &&
      target.closest(".mdxeditor-root-contenteditable") &&
      !target.closest("[data-cms-block]")
    ) {
      select(null);
    }
  };

  // A click between two blocks without text, such as components, puts the caret in the gap between them.
  const handleMouseDown = (event: MouseEvent<HTMLDivElement>) => {
    const root = event.target;

    if (!(root instanceof HTMLElement) || !root.hasAttribute("data-lexical-editor")) return;

    const editor = getNearestEditorFromDOMNode(root);
    const index = editor?.read(() => $gapAt(event.clientY));

    if (!editor || index === undefined) return;

    event.preventDefault();
    root.focus({ preventScroll: true });
    editor.update(() => $getRoot().select(index, index), { discrete: true });
  };

  const isMdx = format === "mdx";

  // Text written as a component, such as a copied one, is pasted as that component.
  const handlePaste = (event: ClipboardEvent<HTMLDivElement>) => {
    const realm = realmRef.current;
    const text = event.clipboardData.getData("text/plain");
    const target = event.target;
    // Code blocks and dialogs take the text as it is.
    const editable = target instanceof Element ? textEditorAt(target) : null;
    const editor = editable?.hasAttribute("data-lexical-editor")
      ? getNearestEditorFromDOMNode(editable)
      : null;

    if (!isMdx || !realm || !editor || !isComponentMdx(realm, text)) return;

    event.preventDefault();
    event.stopPropagation();
    pasteText(realm, editor, text);
  };

  const plugins = useMemo(() => {
    const list = [
      headingsPlugin(),
      listsPlugin(),
      quotePlugin(),
      thematicBreakPlugin(),
      markdownShortcutPlugin(),
      linkPlugin(),
      linkDialogPlugin(),
      imagePlugin({
        ImageDialog: CmsImageDialog,
        imagePreviewHandler: async (src) => (await resolveAsset(src)) ?? UNLISTED_IMAGE,
      }),
      tablePlugin(),
      codeBlockPlugin({
        defaultCodeBlockLanguage: "",
        codeBlockEditorDescriptors: [
          {
            priority: 0,
            match: () => true,
            Editor: CodeMirrorEditor,
          },
        ],
      }),
      codeMirrorPlugin({ codeBlockLanguages: {} }),
      diffSourcePlugin({ viewMode: "rich-text" }),
      toolbarPlugin({
        toolbarContents: () => (
          <DiffSourceToggleWrapper options={["rich-text", "source"]}>
            <BoldItalicUnderlineToggles />
            <CodeToggle />
            <ListsToggle />
            <BlockTypeSelect />
            <CreateLink />
            <InsertButton />
          </DiffSourceToggleWrapper>
        ),
      }),
      realmPlugin({
        init: (realm) => {
          realmRef.current = realm;

          const preserveSource = createSourcePreserver((value) => parseMdx(realm, value));
          let previousEditor: LexicalEditor | null = null;

          realm.sub(setMarkdown$, (value) => {
            sourceRef.current = value;
          });
          // Leaving an editor leaves no empty lines behind in it.
          realm.sub(activeEditor$, (editor) => {
            if (previousEditor && previousEditor !== editor && previousEditor.getRootElement()) {
              pruneEmptyLines(previousEditor, { keepCaret: false });
            }

            previousEditor = editor;
          });
          realm.pub(addComposerChild$, InsertMenu);
          realm.pub(addExportVisitor$, {
            testLexicalNode: $isSkippedLine,
            visitLexicalNode: () => {},
            priority: 1,
          });
          realm.pub(addToMarkdownExtension$, {
            handlers: {
              root: (node: Root, parent, state, info) =>
                preserveSource(sourceRef.current, defaultHandlers.root(node, parent, state, info)),
            },
          });
          // The body's editors share the page's history with its forms, and the
          // buttons follow it, which also changes as a nested editor writes itself back.
          realm.pub(historyState$, pageHistory);
          realm.pub(createRootEditorSubscription$, (editor: LexicalEditor) =>
            editor.registerUpdateListener(syncHistory),
          );
          realm.pub(createActiveEditorSubscription$, [
            registerSkipUnchanged,
            (editor: LexicalEditor) => editor.registerUpdateListener(syncHistory),
            // The root editor reports its edits through `onChange` right away.
            (editor: LexicalEditor) =>
              editor.registerUpdateListener(({ dirtyElements, dirtyLeaves }) => {
                if (
                  editor !== realm.getValue(rootEditor$) &&
                  (dirtyElements.size > 0 || dirtyLeaves.size > 0)
                ) {
                  onDirtyRef.current();
                }
              }),
            // An empty line goes once the caret has left it.
            (editor: LexicalEditor) => {
              let caret: string | null | undefined;

              return editor.registerUpdateListener(({ editorState }) => {
                const next = editorState.read(() => $caretBlock()?.getKey() ?? null);

                if (next === caret) return;

                caret = next;
                pruneEmptyLines(editor);
              });
            },
            // MDXEditor removes a component once its emptied content is
            // backspaced, which for a structured child's content would remove
            // the whole parent. Its menu or the Delete key removes a component instead.
            (editor: LexicalEditor) =>
              editor.registerCommand(
                KEY_BACKSPACE_COMMAND,
                (event) => {
                  if (
                    editor === realm.getValue(rootEditor$) ||
                    !editor.getEditorState().read($isBlank)
                  )
                    return false;

                  event.preventDefault();

                  return true;
                },
                COMMAND_PRIORITY_BEFORE_CRITICAL,
              ),
            // The selected component takes the clipboard and delete keys of its
            // editor, as its menu does, while those of an editor inside it pass.
            (editor: LexicalEditor) => {
              const act =
                (action: "copy" | "cut" | "remove") =>
                (event: Event | null, origin: LexicalEditor) => {
                  const block = getSelectedBlock();

                  if (
                    origin !== editor ||
                    block?.editor !== editor ||
                    !$isNodeSelected(block.nodeKey)
                  )
                    return false;

                  event?.preventDefault();
                  blockActions(block)[action]();

                  return true;
                };

              return mergeRegister(
                editor.registerCommand(COPY_COMMAND, act("copy"), COMMAND_PRIORITY_HIGH),
                editor.registerCommand(CUT_COMMAND, act("cut"), COMMAND_PRIORITY_HIGH),
                editor.registerCommand(KEY_BACKSPACE_COMMAND, act("remove"), COMMAND_PRIORITY_HIGH),
                editor.registerCommand(KEY_DELETE_COMMAND, act("remove"), COMMAND_PRIORITY_HIGH),
              );
            },
            // Another block selected as a whole, such as with the arrow keys, shows
            // it as a component does.
            (editor: LexicalEditor) => {
              let selected: HTMLElement[] = [];
              const mark = (elements: HTMLElement[]) => {
                for (const element of selected) element.removeAttribute("data-cms-selected");
                selected = elements;
                for (const element of selected) element.setAttribute("data-cms-selected", "");
              };
              const unregister = editor.registerUpdateListener(({ editorState }) =>
                mark(
                  editorState.read(() => {
                    const selection = $getSelection();

                    return $isNodeSelection(selection)
                      ? selection
                          .getNodes()
                          .flatMap((node) =>
                            isJsxNode(node) ? [] : (editor.getElementByKey(node.getKey()) ?? []),
                          )
                      : [];
                  }),
                ),
              );

              return () => {
                unregister();
                mark([]);
              };
            },
            // Typing `/` on an empty line, or between blocks, opens the insert menu.
            (editor: LexicalEditor) =>
              editor.registerCommand(
                KEY_DOWN_COMMAND,
                (event) => {
                  if (event.key !== "/" || !($isEmptyLine($caretBlock()) || $caretBetweenBlocks()))
                    return false;

                  event.preventDefault();
                  realm.pub(insertEditor$, editor);

                  return true;
                },
                COMMAND_PRIORITY_LOW,
              ),
          ]);
        },
      })(),
    ];

    if (isMdx) {
      const descriptors = toJsxDescriptors(components);
      if (descriptors.length > 0) {
        list.push(jsxPlugin({ jsxComponentDescriptors: descriptors }));
      }
    }

    return list;
  }, [isMdx, resolveAsset]);

  return (
    <div
      onClick={handleClick}
      onMouseDown={handleMouseDown}
      onPasteCapture={handlePaste}
      style={{ "--cms-empty-line": JSON.stringify(t(($) => $.editors.emptyLine)) } as CSSProperties}
    >
      <MDXEditor
        ref={editorRef}
        markdown={markdown}
        onChange={handleChange}
        plugins={plugins}
        toMarkdownOptions={MARKDOWN_STYLE}
        contentEditableClassName="prose dark:prose-invert min-h-48 max-w-none p-3"
      />
    </div>
  );
}
