/** The toolbar over a selected text, and over a link the caret is in. */
import { useEffect, useEffectEvent, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { useTranslation } from "react-i18next";
import { Bold, Check, ChevronDown, Code, Italic, Link, Unlink } from "lucide-react";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { SelectionAlwaysOnDisplay } from "@lexical/react/LexicalSelectionAlwaysOnDisplay";
import { $isCodeNode } from "@lexical/code-core";
import { $isLinkNode, $toggleLink } from "@lexical/link";
import { createDOMRange } from "@lexical/selection";
import {
  $findMatchingParent,
  $getSelection,
  $isRangeSelection,
  BLUR_COMMAND,
  CLICK_COMMAND,
  COMMAND_PRIORITY_LOW,
  FORMAT_TEXT_COMMAND,
  KEY_DOWN_COMMAND,
  mergeRegister,
  type LexicalEditor,
} from "lexical";
import { normalizeLink } from "@/shared/links";
import { $selectedBlocks, $turnSelectionInto } from "@/client/editor/actions";
import { TextTypeItems } from "@/client/editor/block-menu";
import { $textBlockType, TEXT_BLOCKS, type TextBlockType } from "@/client/editor/block-types";
import { Floating } from "@/client/editor/floating";
import { useEditorValue } from "@/client/editor/use-editor-value";
import { matchesShortcut } from "@/client/hooks/use-shortcut";
import { IconButton } from "@/client/components/icon-button";
import { Button } from "@/client/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/client/components/ui/dropdown-menu";
import { Input } from "@/client/components/ui/input";

const FORMATS = [
  { format: "bold", icon: Bold, shortcut: ["mod", "B"] },
  { format: "italic", icon: Italic, shortcut: ["mod", "I"] },
  { format: "code", icon: Code, shortcut: undefined },
] as const;

const LINK_SHORTCUT = ["mod", "K"] as const;
const FOCUS_SHORTCUT = ["Alt", "F10"] as const;

// What the toolbar is for, or nothing without any text it could change.
function $target() {
  const selection = $getSelection();

  if (!$isRangeSelection(selection)) return undefined;

  const { anchor, focus } = selection;
  const link = $findMatchingParent(anchor.getNode(), $isLinkNode);
  const hasText = !selection.isCollapsed() && selection.getTextContent().trim() !== "";

  if ((!hasText && !link) || $findMatchingParent(anchor.getNode(), $isCodeNode)) return undefined;

  const [block] = $selectedBlocks();

  return {
    /** Tells this selection from the next. */
    id: [anchor.key, anchor.offset, focus.key, focus.offset].join(),
    formats: FORMATS.map(({ format }) => format).filter((format) => selection.hasFormat(format)),
    url: link?.getURL(),
    type: block && $textBlockType(block),
  };
}

// Read from the state, since the selection of the page may be in the toolbar.
function selectionRect(editor: LexicalEditor): DOMRect {
  const rect = editor.read("latest", () => {
    const selection = $getSelection();

    if (!$isRangeSelection(selection)) return undefined;

    const { anchor, focus } = selection;

    return selection.isCollapsed()
      ? editor.getElementByKey(anchor.getNode().getKey())?.getBoundingClientRect()
      : createDOMRange(
          editor,
          anchor.getNode(),
          anchor.offset,
          focus.getNode(),
          focus.offset,
        )?.getBoundingClientRect();
  });

  return rect ?? new DOMRect();
}

/** The formats and links of the text, with the `types` its blocks can have. */
export function TextToolbar({ types }: { types: readonly TextBlockType[] }) {
  const [editor] = useLexicalComposerContext();
  const target = useEditorValue(editor, $target);
  const [dismissed, setDismissed] = useState<string>();
  const [isLinking, setLinking] = useState(false);

  // Selecting the same text once more shows it again, also by a click too quick to tell.
  if (dismissed && target?.id !== dismissed) setDismissed(undefined);

  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (matchesShortcut(event, FOCUS_SHORTCUT)) {
      event.preventDefault();
      flushSync(() => setDismissed(undefined));
      document.querySelector<HTMLElement>("[data-text-toolbar] button")?.focus();

      return true;
    }

    if (!matchesShortcut(event, LINK_SHORTCUT) || !target) return false;

    event.preventDefault();
    setDismissed(undefined);
    setLinking(true);

    return true;
  });
  const close = () => {
    setDismissed(target?.id);
    setLinking(false);
  };
  const onBlur = useEffectEvent(({ relatedTarget }: FocusEvent) => {
    if (relatedTarget instanceof Element && !relatedTarget.closest("[data-text-toolbar]")) close();

    return false;
  });

  useEffect(
    () =>
      mergeRegister(
        editor.registerCommand(KEY_DOWN_COMMAND, (event) => onKeyDown(event), COMMAND_PRIORITY_LOW),
        editor.registerCommand(
          CLICK_COMMAND,
          () => {
            setDismissed(undefined);

            return false;
          },
          COMMAND_PRIORITY_LOW,
        ),
        editor.registerCommand(BLUR_COMMAND, (event) => onBlur(event), COMMAND_PRIORITY_LOW),
      ),
    [editor],
  );

  if (!target) return null;

  return (
    <>
      {isLinking && <SelectionAlwaysOnDisplay />}
      <Floating
        data-text-toolbar
        open={target.id !== dismissed}
        onOpenChange={(_, { reason }) => {
          if (reason === "escape-key") editor.focus();

          close();
        }}
        anchor={{
          getBoundingClientRect: () => selectionRect(editor),
          contextElement: editor.getRootElement() ?? undefined,
        }}
        // A touch screen has its own menu above the selection.
        side={matchMedia("(pointer: coarse)").matches ? "bottom" : "top"}
        // Out of the way while the text is being selected.
        className="flex items-center gap-0.5 rounded-2xl p-1 in-[body:has([data-lexical-editor]:active)]:invisible"
      >
        {isLinking ? (
          <LinkForm
            url={target.url}
            onSubmit={(url) => {
              editor.update(() => $toggleLink(url));
              setLinking(false);
              editor.focus();
            }}
          />
        ) : (
          <Tools editor={editor} target={target} types={types} onLink={() => setLinking(true)} />
        )}
      </Floating>
    </>
  );
}

function Tools({
  editor,
  target: { formats, url, type },
  types,
  onLink,
}: {
  editor: LexicalEditor;
  target: NonNullable<ReturnType<typeof $target>>;
  types: readonly TextBlockType[];
  onLink: () => void;
}) {
  const { t } = useTranslation();
  const labels = {
    bold: t(($) => $.editors.bold),
    italic: t(($) => $.editors.italic),
    code: t(($) => $.editors.inlineCode),
  };

  return (
    <>
      {types.length > 0 && (
        <DropdownMenu>
          <DropdownMenuTrigger
            render={<Button variant="ghost" size="sm" />}
            aria-label={t(($) => $.editors.turnInto)}
          >
            {type ? TEXT_BLOCKS[type].label() : t(($) => $.editors.turnInto)}
            <ChevronDown />
          </DropdownMenuTrigger>
          <DropdownMenuContent finalFocus={() => editor.getRootElement()}>
            <TextTypeItems
              types={types}
              current={type}
              onSelect={(next) => editor.update(() => $turnSelectionInto(next))}
            />
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {FORMATS.map(({ format, icon: Icon, shortcut }) => (
        <Tool
          key={format}
          label={labels[format]}
          shortcut={shortcut}
          isPressed={formats.includes(format)}
          onClick={() => editor.dispatchCommand(FORMAT_TEXT_COMMAND, format)}
        >
          <Icon />
        </Tool>
      ))}
      <Tool
        label={t(($) => $.editors.link)}
        shortcut={LINK_SHORTCUT}
        isPressed={url !== undefined}
        onClick={onLink}
      >
        <Link />
      </Tool>
    </>
  );
}

function Tool({
  isPressed,
  children,
  ...props
}: {
  label: string;
  shortcut?: readonly string[];
  isPressed: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <IconButton
      size="icon-sm"
      aria-pressed={isPressed}
      className="aria-pressed:bg-accent"
      // The selection stays in the text.
      onMouseDown={(event) => event.preventDefault()}
      {...props}
    >
      {children}
    </IconButton>
  );
}

function LinkForm({
  url = "",
  onSubmit,
}: {
  url?: string;
  onSubmit: (url: string | null) => void;
}) {
  const { t } = useTranslation();
  const [value, setValue] = useState(url);
  const [isInvalid, setInvalid] = useState(false);

  return (
    <form
      className="w-72 max-w-[90vw]"
      onSubmit={(event) => {
        event.preventDefault();

        // An address left as it is stays so, also one that a typed address would be completed from.
        const link = value === url ? url : normalizeLink(value);

        if (link) onSubmit(link);
        else if (url && !value.trim()) onSubmit(null);
        else setInvalid(true);
      }}
    >
      <div className="flex items-center gap-0.5">
        <Input
          autoFocus
          type="text"
          inputMode="url"
          value={value}
          placeholder="https://"
          aria-label={t(($) => $.editors.linkAddress)}
          aria-invalid={isInvalid}
          aria-describedby={isInvalid ? "link-error" : undefined}
          onChange={(event) => {
            setValue(event.target.value);
            setInvalid(false);
          }}
          className="h-8 flex-1"
        />
        <IconButton type="submit" size="icon-sm" label={t(($) => $.editors.applyLink)}>
          <Check />
        </IconButton>
        {url && (
          <IconButton
            type="button"
            size="icon-sm"
            label={t(($) => $.editors.removeLink)}
            onClick={() => onSubmit(null)}
          >
            <Unlink />
          </IconButton>
        )}
      </div>
      {isInvalid && (
        <p id="link-error" role="alert" className="px-2 py-1.5 text-xs text-destructive">
          {t(($) => $.editors.linkInvalid)}
        </p>
      )}
    </form>
  );
}
