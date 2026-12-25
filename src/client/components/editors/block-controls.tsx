import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { CircleAlert, ClipboardPaste, Copy, CopyPlus, Plus, Scissors, Trash2 } from "lucide-react";
import type { ComponentIcon } from "@/config";
import { iconFor } from "@/client/lib/icons";
import type { ClientComponentDef } from "@/internal/user-config";
import type { ClipboardActions } from "@/client/lib/item-actions";
import { IconButton, LabelTooltip } from "@/client/components/icon-button";
import { Button } from "@/client/components/ui/button";
import { Empty, EmptyDescription } from "@/client/components/ui/empty";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/client/components/ui/dropdown-menu";

/** What else can be done to a block, or an item of a list, as the items of a menu. */
export function ActionItems({ actions }: { actions: ClipboardActions }) {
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

/** The controls below a list: the way to add an item, and pasting items from the clipboard where it takes them. */
export function ListControls({ onPaste, children }: { onPaste?: () => void; children: ReactNode }) {
  const { t } = useTranslation();

  return (
    <div className="flex flex-wrap gap-1">
      {children}
      {onPaste && (
        <Button type="button" variant="ghost" size="xs" onClick={onPaste}>
          <ClipboardPaste />
          {t(($) => $.editors.paste)}
        </Button>
      )}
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
      options={Object.entries(childDefs).map(([key, { label, icon }]) => ({
        key,
        label,
        icon: iconFor(icon),
      }))}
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
