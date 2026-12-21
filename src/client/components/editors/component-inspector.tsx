/**
 * What is selected, next to the body on a wide screen and as a drawer over it
 * otherwise: the props of a component with the components in it, or a value of
 * a form that opens here, such as a list of items. Without a selection, the panel shows the outline of the body and those values of the forms.
 */
import { memo, useEffect, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "@tanstack/react-router";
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
import type { ValuePath } from "@/client/lib/field-values";
import { textEditorAt } from "@/client/lib/text-editors";
import {
  select,
  useBodyEditor,
  useSelectedField,
  useSelection,
} from "@/client/stores/inspector-store";
import { FieldList, FieldNavContext } from "@/client/components/editors/field-renderer";
import {
  FieldInspector,
  FormInspector,
  FormOutline,
  useHasFormOutline,
} from "@/client/components/editors/field-inspector";
import {
  AddChildMenu,
  EmptyHint,
  InspectorSection,
  InspectorView,
  ListControls,
} from "@/client/components/editors/block-controls";
import { BlockTree } from "@/client/components/editors/block-outline";
import { buttonVariants } from "@/client/components/ui/button";
import { Drawer, DrawerContent, DrawerTitle } from "@/client/components/ui/drawer";
import { usePageStore } from "@/client/stores/page-store";
import { useSidebar } from "@/client/components/ui/sidebar";

export const InspectorPanel = memo(function InspectorPanel() {
  const { t } = useTranslation();
  const selection = useSelection();
  const field = useSelectedField();
  const editor = useBodyEditor();
  const form = selection && "form" in selection ? selection.form : undefined;
  const locked = usePageStore((state) => form !== undefined && form === state.creating);
  const docked = !useSidebar().isMobile;
  const hasFormOutline = useHasFormOutline();
  const block = selection && "block" in selection ? selection.block : undefined;
  const content = form ? (
    <FormInspector key={form} form={form} field={field} />
  ) : (
    block &&
    editor &&
    hasInspector(editor, block) && (
      <BlockInspector key={block} editor={editor} block={block} field={field} />
    )
  );

  if (docked) {
    return (
      (content || editor || hasFormOutline) && (
        <aside
          aria-label={t(($) => $.editors.inspector)}
          className="flex w-80 shrink-0 rounded-3xl bg-muted/50 *:w-full *:overflow-y-auto *:p-5"
        >
          {content && (
            <div data-inspector-form={form} inert={locked}>
              {content}
            </div>
          )}
          {/* Kept, so what is folded and scrolled to stays so on the way back,
              and without `Activity`, which would set up each row of it again. */}
          <div hidden={Boolean(content)} className="space-y-6">
            {editor && (
              <InspectorSection title={t(($) => $.editors.outline)}>
                <BlockTree editor={editor} empty={t(($) => $.editors.outlineEmpty)} />
              </InspectorSection>
            )}
            {hasFormOutline && <FormOutline />}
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
        <div
          data-base-ui-swipe-ignore
          data-inspector-form={form}
          inert={locked}
          className="min-h-0 overflow-y-auto p-6"
        >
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

/** A block of the body selected as a whole, or the component around the caret. */
function BlockInspector({ editor, block, field }: BlockProps & { field: ValuePath }) {
  const { t } = useTranslation();
  const docked = !useSidebar().isMobile;
  const description = useNodeValue(editor, block, $describeNode);
  const component = useNodeValue(editor, block, $componentOf);
  const ancestors = useNodeValue(editor, block, $ancestorsOf) ?? [];
  const actions = useBlockActions(editor, block);
  const nav = useMemo(
    () => ({ selected: field, open: (next: ValuePath) => select({ block }, { field: next }) }),
    [block, field],
  );

  // The drawer leaves less of the page to see the block in.
  useEffect(() => {
    if (!docked) editor.getElementByKey(block)?.scrollIntoView({ block: "nearest" });
  }, [docked, editor, block]);

  // The block is gone, and the selection goes with it.
  if (!description) return null;

  const { icon, label, kind } = description;
  const def = component && definitionOf(component);
  const childDefs = typeof def?.children === "object" ? def.children : undefined;
  const crumbs = [
    // As a drawer, the inspector closes instead.
    ...(docked ? [{ label: t(($) => $.editors.outline), onSelect: () => select(null) }] : []),
    ...ancestors.map((ancestor) => ({
      label: ancestor.summary ?? ancestor.label,
      onSelect: () => select({ block: ancestor.key }, { reveal: true }),
    })),
  ];
  const form = {
    shape: objectShape(def?.props) ?? {},
    values: component ? readProps(component) : {},
    onChange: (name: string, value: unknown) => setProp(editor, block, name, value),
  };
  const hasProps = Object.keys(form.shape).length > 0;

  return (
    <FieldNavContext value={nav}>
      {field.length > 0 ? (
        <FieldInspector crumbs={crumbs} label={label} {...form} />
      ) : (
        <InspectorView
          crumbs={crumbs}
          icon={icon}
          title={label}
          description={def?.description}
          actions={actions}
        >
          {kind === "raw" && <EmptyHint>{t(($) => $.editors.sourceOnly)}</EmptyHint>}
          {hasProps && <FieldList {...form} />}
          {childDefs && <ChildTree editor={editor} block={block} childDefs={childDefs} />}
          {component && !hasProps && !childDefs && (
            <EmptyHint>{t(($) => $.editors.noProps)}</EmptyHint>
          )}
          {def?.collections.map((name) => (
            <CollectionLink key={name} name={name} />
          ))}
        </InspectorView>
      )}
    </FieldNavContext>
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
