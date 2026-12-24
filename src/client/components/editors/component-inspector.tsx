/**
 * What is selected, next to the body on a wide screen and as a drawer over it
 * otherwise: the props of a component with the components in it. Without a
 * selection, the panel shows the outline of the body.
 */
import { memo, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "@tanstack/react-router";
import { ArrowDown, ArrowUp, X } from "lucide-react";
import { $getNodeByKey, type LexicalEditor, type LexicalNode, type NodeKey } from "lexical";
import type { ClientComponentDef } from "@/internal/user-config";
import { objectShape } from "@/shared/field-schema";
import { addChild, pasteChildren, setProp, useBlockActions } from "@/client/editor/actions";
import {
  $getComponent,
  $isComponentNode,
  definitionOf,
} from "@/client/editor/nodes/component-nodes";
import { $isImageNode } from "@/client/editor/nodes/image-node";
import { $ancestorsOf, $describeNode } from "@/client/editor/outline";
import { useNodeValue } from "@/client/editor/use-editor-value";
import { collectionIcon, collectionLabel } from "@/client/lib/collections";
import { readProps, type Component } from "@/client/lib/component-tree";
import {
  collectionItems,
  collectionOf,
  fieldsAlong,
  fromItems,
  setAt,
  stepLabel,
  type FieldStep,
  type ValuePath,
} from "@/client/lib/field-values";
import { collectionItemActions, type ItemActions } from "@/client/lib/item-actions";
import { usePageStore } from "@/client/stores/page-store";
import { textEditorAt } from "@/client/lib/text-editors";
import { select, useBodyEditor, useSelection } from "@/client/stores/inspector-store";
import { FieldNav, FieldRenderer, FormFields } from "@/client/components/editors/field-renderer";
import {
  ActionItems,
  AddChildMenu,
  EmptyHint,
  InspectorSection,
  ListControls,
} from "@/client/components/editors/block-controls";
import { ActionsMenu } from "@/client/components/actions-menu";
import { ButtonBreadcrumbs } from "@/client/components/button-breadcrumbs";
import { IconButton } from "@/client/components/icon-button";
import { BlockTree } from "@/client/components/editors/block-outline";
import { buttonVariants } from "@/client/components/ui/button";
import { Drawer, DrawerContent, DrawerTitle } from "@/client/components/ui/drawer";
import { useIsWide } from "@/client/hooks/use-is-wide";

export const InspectorPanel = memo(function InspectorPanel() {
  const { t } = useTranslation();
  const block = useSelection();
  const editor = useBodyEditor();
  const docked = useIsWide();
  const content = block && editor && hasInspector(editor, block) && (
    <BlockInspector key={block} editor={editor} block={block} />
  );

  if (docked) {
    return (
      editor && (
        <aside
          aria-label={t(($) => $.editors.inspector)}
          className="flex w-80 shrink-0 rounded-3xl bg-muted/50 *:w-full *:overflow-y-auto *:p-5"
        >
          {content}
          {/* Kept, so what is folded and scrolled to stays so on the way back,
              and without `Activity`, which would set up each row of it again. */}
          <div hidden={Boolean(content)}>
            <InspectorSection title={t(($) => $.editors.outline)}>
              <BlockTree editor={editor} empty={t(($) => $.editors.outlineEmpty)} />
            </InspectorSection>
          </div>
        </aside>
      )
    );
  }

  // A drawer over the lower part of the page, which leaves the content above it to work in.
  // Opened from the text, it leaves the focus there.
  return (
    <Drawer
      modal={false}
      disablePointerDismissal
      showSwipeHandle
      open={Boolean(content)}
      onOpenChange={(open) => !open && select(null)}
    >
      <DrawerContent
        className="data-[swipe-axis=y]:[--drawer-content-max-height:55dvh]"
        initialFocus={() => {
          const focused = document.activeElement;

          return !(focused && textEditorAt(focused));
        }}
      >
        <DrawerTitle className="sr-only">{t(($) => $.editors.inspector)}</DrawerTitle>
        {/* Swiped away by its handle alone, since blocks and items are dragged in here. */}
        <div data-base-ui-swipe-ignore className="min-h-0 overflow-y-auto p-6">
          {content}
        </div>
      </DrawerContent>
    </Drawer>
  );
});

// An image has all there is to it in the popover next to it.
const hasInspector = (editor: LexicalEditor, block: NodeKey): boolean =>
  editor.read("latest", () => !$isImageNode($getNodeByKey(block)));

const $componentOf = (node: LexicalNode): Component | undefined =>
  $isComponentNode(node) ? $getComponent(node) : undefined;

interface BlockProps {
  editor: LexicalEditor;
  block: NodeKey;
}

// The steps that open on a page of their own: the items of lists and records.
const opens = (step: FieldStep): boolean => collectionOf(step.parent) !== undefined;

/**
 * How the item at the end of `steps` moves and goes among the items of its
 * list, which `write` sets, with the page following it to its new place.
 */
function itemActions(
  steps: readonly FieldStep[],
  path: ValuePath,
  write: (path: ValuePath, value: unknown) => void,
  open: (path: ValuePath) => void,
): ItemActions | undefined {
  const step = steps.at(-1);
  const collection = step && collectionOf(step.parent);

  if (!step || !collection) return undefined;

  const listPath = path.slice(0, -1);
  const items = collectionItems(collection, steps.at(-2)?.value);
  const index = items.findIndex(([key]) => key === step.key);

  return collectionItemActions(
    collection,
    items,
    index,
    (next) => write(listPath, fromItems(collection, next)),
    (key) => open(key === undefined ? pageOf(steps.slice(0, -1), listPath) : [...listPath, key]),
  );
}

// The page a path is on: that of the innermost item along it.
const pageOf = (steps: readonly FieldStep[], path: ValuePath): ValuePath =>
  path.slice(0, steps.findLastIndex(opens) + 1);

/** A block of the body selected as a whole, or the component around the caret. */
function BlockInspector({ editor, block }: BlockProps) {
  const { t } = useTranslation();
  const docked = useIsWide();
  const description = useNodeValue(editor, block, $describeNode);
  const component = useNodeValue(editor, block, $componentOf);
  const ancestors = useNodeValue(editor, block, $ancestorsOf) ?? [];
  const blockActions = useBlockActions(editor, block);
  const heading = useRef<HTMLHeadingElement>(null);
  // The item of a list in the props that is open, on a page of its own.
  const [path, setPath] = useState<ValuePath>([]);
  const revealing = usePageStore((state) => state.revealing === block);

  // What led here may be gone or hidden, and the focus with it.
  useEffect(() => {
    const focused = document.activeElement;

    if (focused === document.body || !focused?.checkVisibility()) heading.current?.focus();
  }, [path]);

  // The drawer leaves less of the page to see the block in.
  useEffect(() => {
    if (!docked) editor.getElementByKey(block)?.scrollIntoView({ block: "nearest" });
  }, [docked, editor, block]);

  // The block is gone, and the selection goes with it.
  if (!description) return null;

  const { icon: Icon, label, kind } = description;
  const def = component && definitionOf(component);
  const childDefs = typeof def?.children === "object" ? def.children : undefined;
  const crumbs = [
    // As a drawer, the inspector closes instead.
    ...(docked ? [{ label: t(($) => $.editors.outline), onSelect: () => select(null) }] : []),
    ...ancestors.map((ancestor) => ({
      label: ancestor.summary ?? ancestor.label,
      onSelect: () => select(ancestor.key, { reveal: true }),
    })),
  ];
  const form = {
    shape: objectShape(def?.props) ?? {},
    values: component ? readProps(component) : {},
    onChange: (name: string, value: unknown) => setProp(editor, block, name, value),
  };
  const hasProps = Object.keys(form.shape).length > 0;
  const steps = path.length > 0 ? fieldsAlong(form.shape, form.values, path) : undefined;
  const step = steps?.at(-1);

  // The item is gone, such as by an undo, or a refused save shows what is invalid from the top.
  if (path.length > 0 && (!step || revealing)) setPath([]);

  const write = (at: ValuePath, value: unknown) => {
    const [name, ...rest] = at;

    if (typeof name === "string") form.onChange(name, setAt(form.values[name], rest, value));
  };
  const nav = { path, open: setPath };
  const actions = step && steps ? itemActions(steps, path, write, setPath) : blockActions;
  const title = step ? stepLabel(step) : label;

  return (
    <div className="space-y-5">
      <ButtonBreadcrumbs
        label={t(($) => $.editors.inspector)}
        crumbs={[
          ...crumbs,
          ...(steps
            ? [
                { label, onSelect: () => setPath([]) },
                ...steps.slice(0, -1).flatMap((ancestor, index) =>
                  opens(ancestor)
                    ? [
                        {
                          label: stepLabel(ancestor),
                          onSelect: () => setPath(path.slice(0, index + 1)),
                        },
                      ]
                    : [],
                ),
              ]
            : []),
        ]}
        current={title}
      />

      <div className="flex items-start gap-2">
        {!step && <Icon className="mt-1 size-4 shrink-0 text-muted-foreground" />}
        <div className="min-w-0 flex-1">
          <h2 ref={heading} tabIndex={-1} className="text-base font-medium outline-none">
            {title}
          </h2>
          {!step && def?.description && (
            <p className="text-sm text-muted-foreground">{def.description}</p>
          )}
        </div>
        {actions && <BlockActions actions={actions} />}
        {/* Docked, the inspector stays. As a drawer over the content, it closes. */}
        {!docked && (
          <IconButton label={t(($) => $.common.close)} onClick={() => select(null)}>
            <X />
          </IconButton>
        )}
      </div>

      {step ? (
        <FieldNav value={nav}>
          {/* Fields keeping state of their own start over with another item. */}
          <FieldRenderer
            key={JSON.stringify(path)}
            schema={step.field}
            value={step.value}
            onChange={(value) => write(path, value)}
            label={title}
            hideLabel
            item
          />
        </FieldNav>
      ) : (
        <>
          {kind === "raw" && <EmptyHint>{t(($) => $.editors.sourceOnly)}</EmptyHint>}
          {hasProps && (
            <FieldNav value={nav}>
              <FormFields target={block} {...form} />
            </FieldNav>
          )}
          {childDefs && <ChildTree editor={editor} block={block} childDefs={childDefs} />}
          {component && !hasProps && !childDefs && (
            <EmptyHint>{t(($) => $.editors.noProps)}</EmptyHint>
          )}
          {def?.collections.map((name) => (
            <CollectionLink key={name} name={name} />
          ))}
        </>
      )}
    </div>
  );
}

/** Moving a block or an item, the frequent action, with a button each way greyed out where it cannot go, and the others behind one more. */
function BlockActions({ actions }: { actions: ItemActions }) {
  const { t } = useTranslation();

  return (
    <>
      {([-1, 1] as const).map((offset) => (
        <IconButton
          key={offset}
          label={offset < 0 ? t(($) => $.editors.moveUp) : t(($) => $.editors.moveDown)}
          disabled={!actions.move[offset]}
          // The last move possible would lose the focus otherwise.
          focusableWhenDisabled
          className="data-disabled:opacity-50"
          onClick={actions.move[offset]}
        >
          {offset < 0 ? <ArrowUp /> : <ArrowDown />}
        </IconButton>
      ))}
      <ActionsMenu variant="ghost" size="icon-xs">
        <ActionItems actions={actions} />
      </ActionsMenu>
    </>
  );
}

/** The components a component consists of, with the ways to add one. */
function ChildTree({
  editor,
  block,
  childDefs,
}: BlockProps & { childDefs: Record<string, ClientComponentDef> }) {
  const { t } = useTranslation();

  return (
    <InspectorSection title={t(($) => $.editors.contents)}>
      <BlockTree editor={editor} root={block} empty={t(($) => $.editors.noChildren)} />
      <ListControls onPaste={() => void pasteChildren(editor, block)}>
        <AddChildMenu
          childDefs={childDefs}
          onAdd={(name, def) => addChild(editor, block, name, def)}
        />
      </ListControls>
    </InspectorSection>
  );
}

/** A collection the selected block renders, whose entries are its content. */
function CollectionLink({ name }: { name: string }) {
  const { t } = useTranslation();
  const Icon = collectionIcon(name);

  return (
    <Link
      to="/collections/$collection"
      params={{ collection: name }}
      className={buttonVariants({
        variant: "outline",
        size: "sm",
        className: "w-full justify-start",
      })}
    >
      <Icon />
      {t(($) => $.editors.editCollection, { collection: collectionLabel(name) })}
    </Link>
  );
}
