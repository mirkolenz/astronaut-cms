import { Puzzle } from "lucide-react";
import { icons } from "virtual:astronaut-cms/ui";
import type { IconName } from "@/config";
import type { ClientComponentDef } from "@/internal/user-config";

export const iconFor = (name?: IconName | null) => (name ? icons[name] : undefined);

/** The icon for a component in the insert menu and outline. */
export const componentIcon = (def?: ClientComponentDef) => iconFor(def?.icon) ?? Puzzle;
