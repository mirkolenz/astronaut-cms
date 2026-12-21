import { useEffect, useRef, type ComponentProps, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  ArrowDown,
  ArrowUp,
  ChevronRight,
  CircleAlert,
  ClipboardPaste,
  Copy,
  CopyPlus,
  Plus,
  Scissors,
  Trash2,
  X,
} from "lucide-react";
import type { ComponentIcon } from "@/config";
import type { ClientComponentDef } from "@/internal/user-config";
import type { ItemActions } from "@/client/lib/item-actions";
import { select } from "@/client/stores/inspector-store";
import { useSidebar } from "@/client/components/ui/sidebar";
import { ButtonBreadcrumbs, type ButtonCrumb } from "@/client/components/button-breadcrumbs";
import { IconButton, LabelTooltip } from "@/client/components/icon-button";
import { ActionsMenu } from "@/client/components/actions-menu";
import { Button } from "@/client/components/ui/button";
import { Item, ItemContent, ItemDescription, ItemTitle } from "@/client/components/ui/item";
import { Empty, EmptyDescription } from "@/client/components/ui/empty";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/client/components/ui/dropdown-menu";

/**
 * The frame of what the inspector shows, a component or a value of a form: the
 * breadcrumbs leading back out, and a header with its actions, the one place
 * they are offered in.
 */
export function InspectorView({
  crumbs,
  icon: Icon,
  title,
  description,
  actions,
  children,
}: {
  crumbs: readonly ButtonCrumb[];
  icon?: ComponentIcon | null;
  title: string;
  description?: string | null;
  actions?: ItemActions;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  // Docked, the inspector stays. As a drawer over the content, it closes.
  const docked = !useSidebar().isMobile;
  const heading = useRef<HTMLHeadingElement>(null);

  // What led here may be gone or hidden, and the focus with it.
  useEffect(() => {
    const focused = document.activeElement;

    if (focused === document.body || !focused?.checkVisibility()) heading.current?.focus();
  }, []);

  return (
    <div className="space-y-5">
      {crumbs.length > 0 && <ButtonBreadcrumbs crumbs={crumbs} current={title} />}

      <div className="flex items-start gap-2">
        {Icon && <Icon className="mt-1 size-4 shrink-0 text-muted-foreground" />}
        <div className="min-w-0 flex-1">
          <h2 ref={heading} tabIndex={-1} className="text-base font-medium outline-none">
            {title}
          </h2>
          {description && <p className="text-sm text-muted-foreground">{description}</p>}
        </div>
        {actions && <ActionBar actions={actions} />}
        {!docked && (
          <IconButton label={t(($) => $.common.close)} onClick={() => select(null)}>
            <X />
          </IconButton>
        )}
      </div>

      {children}
    </div>
  );
}

/**
 * What can be done to a block, or an item of a list: moving it, the frequent
 * action, with a button each way greyed out where it cannot go, and the others behind one more.
 */
function ActionBar({ actions }: { actions: ItemActions }) {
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

/** What else can be done to a block, or an item of a list, as the items of a menu. */
export function ActionItems({ actions }: { actions: ItemActions }) {
  const { t } = useTranslation();

  return (
    <>
      <DropdownMenuItem onClick={actions.duplicate}>
        <CopyPlus />
        {t(($) => $.editors.duplicate)}
      </DropdownMenuItem>
      <DropdownMenuItem onClick={actions.copy}>
        <Copy />
        {t(($) => $.editors.copy)}
      </DropdownMenuItem>
      <DropdownMenuItem onClick={actions.cut}>
        <Scissors />
        {t(($) => $.editors.cut)}
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem variant="destructive" onClick={actions.remove}>
        <Trash2 />
        {t(($) => $.common.delete)}
      </DropdownMenuItem>
    </>
  );
}

/** The controls below a list: the way to add an item, and pasting items from the clipboard. */
export function ListControls({ onPaste, children }: { onPaste: () => void; children: ReactNode }) {
  const { t } = useTranslation();

  return (
    <div className="flex flex-wrap gap-1">
      {children}
      <Button type="button" variant="ghost" size="xs" onClick={onPaste}>
        <ClipboardPaste />
        {t(($) => $.editors.paste)}
      </Button>
    </div>
  );
}

/** A kind of item a list takes, such as a component or a variant of a union. */
export interface AddOption {
  key: string;
  /** Left out for the one kind of a list that takes plain items. */
  label?: string;
  icon?: ComponentIcon | null;
}

interface AddMenuProps {
  options: readonly AddOption[];
  onAdd: (key: string) => void;
  /** Names the button where it is an icon alone. */
  iconLabel?: string;
}

/** Adds an item to a list, of the one kind it takes or of one chosen from a menu. */
export function AddMenu({ options, onAdd, iconLabel }: AddMenuProps) {
  const { t } = useTranslation();
  const [first] = options;
  const button = (text: string, onClick?: () => void) =>
    iconLabel ? (
      <IconButton label={iconLabel} onClick={onClick}>
        <Plus />
      </IconButton>
    ) : (
      <Button type="button" variant="outline" size="xs" onClick={onClick}>
        <Plus />
        {text}
      </Button>
    );

  if (!first) return null;

  if (options.length === 1) {
    const { key, label } = first;

    return button(
      label === undefined ? t(($) => $.editors.addItem) : t(($) => $.editors.addNamed, { label }),
      () => onAdd(key),
    );
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={button(t(($) => $.editors.addChild))} />
      <DropdownMenuContent>
        {options.map(({ key, label, icon: Icon }) => (
          <DropdownMenuItem key={key} onClick={() => onAdd(key)}>
            {Icon && <Icon />}
            {label ?? key}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Adds one of the components another consists of. */
export function AddChildMenu({
  childDefs,
  onAdd,
  ...props
}: Pick<AddMenuProps, "iconLabel"> & {
  childDefs: Record<string, ClientComponentDef>;
  onAdd: (name: string, def: ClientComponentDef) => void;
}) {
  return (
    <AddMenu
      options={Object.entries(childDefs).map(([key, { label, icon }]) => ({ key, label, icon }))}
      onAdd={(name) => {
        const def = childDefs[name];

        if (def) onAdd(name, def);
      }}
      {...props}
    />
  );
}

/** Flags a block whose required props have no value yet. */
export function MissingProps({ labels }: { labels: readonly string[] }) {
  const { t } = useTranslation();

  if (labels.length === 0) return null;

  const message = t(($) => $.editors.missingProps, { props: labels.join(", ") });

  return (
    <LabelTooltip label={message}>
      <span className="shrink-0 text-destructive">
        <CircleAlert className="size-4" />
        <span className="sr-only">{message}</span>
      </span>
    </LabelTooltip>
  );
}

/** A hint where a list or form has nothing to show yet. */
export function EmptyHint({ children }: { children: ReactNode }) {
  return (
    <Empty className="border border-border p-4">
      <EmptyDescription>{children}</EmptyDescription>
    </Empty>
  );
}

/** A titled part of the inspector, such as a list. */
export function InspectorSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-2">
      <h3 className="text-xs font-medium text-muted-foreground">{title}</h3>
      {children}
    </section>
  );
}

/** Opens a list of items, or one of them, in the inspector. */
export function ItemButton({
  label,
  summary,
  count,
  missing,
  onOpen,
  variant,
}: {
  label: string;
  summary?: string;
  /** How many items it holds, for a list or record. */
  count?: number;
  /** The labels of the required fields without a value. */
  missing: readonly string[];
  onOpen: () => void;
} & Pick<ComponentProps<typeof Item>, "variant">) {
  const { t } = useTranslation();

  return (
    <Item
      render={<button type="button" onClick={onOpen} />}
      size="xs"
      variant={variant}
      className="min-w-0 flex-1 text-left hover:bg-muted"
    >
      <ItemContent className="min-w-0">
        <ItemTitle>{label}</ItemTitle>
        {summary && <ItemDescription className="line-clamp-1">{summary}</ItemDescription>}
      </ItemContent>
      <div className="flex items-center gap-1 text-muted-foreground">
        {count !== undefined && (
          <span className="text-xs">{t(($) => $.editors.items, { count })}</span>
        )}
        <MissingProps labels={missing} />
        <ChevronRight className="size-4" />
      </div>
    </Item>
  );
}
