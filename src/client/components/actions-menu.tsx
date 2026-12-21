import type { ComponentProps, ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Ellipsis } from "lucide-react";
import { IconButton } from "@/client/components/icon-button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/client/components/ui/dropdown-menu";

/** The actions of something behind one always reachable button, given as menu items. */
export function ActionsMenu({
  children,
  label,
  variant = "outline",
  size = "icon",
  finalFocus,
  ...props
}: Pick<ComponentProps<typeof IconButton>, "variant" | "size" | "className" | "style"> & {
  children: ReactNode;
  /** Names what the actions are for, where several menus share a page. */
  label?: string;
} & Pick<ComponentProps<typeof DropdownMenuContent>, "finalFocus">) {
  const { t } = useTranslation();

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <IconButton
            label={label ?? t(($) => $.common.actions)}
            variant={variant}
            size={size}
            {...props}
          />
        }
      >
        <Ellipsis />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" finalFocus={finalFocus}>
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
