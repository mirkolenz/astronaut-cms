import type { ComponentSchema } from "@/shared/field-schema";
import { weakMemo } from "@/shared/memo";

/** A component as far as its nesting goes. */
interface ComponentNode<T> {
  children?: "markdown" | Record<string, T>;
}

/**
 * Every component in the tree with its name, nested child sets included. Generic
 * over the definition so the admin gets its full `ClientComponentDef` back, the
 * build the structural shape it walks with, and the site its live definitions.
 */
export function* componentEntries<T extends ComponentNode<T>>(
  tree: Record<string, T>,
): Generator<[string, T]> {
  for (const [name, def] of Object.entries(tree)) {
    yield [name, def];

    if (typeof def.children === "object") yield* componentEntries(def.children);
  }
}

/** A name MDX renders as a component, and one that is safe as an identifier and a file name. */
const COMPONENT_NAME = /^[A-Z][A-Za-z0-9]*$/;

/**
 * Every component by name. An MDX body names a component alone, so a name
 * stands for one definition, which a child set may repeat but not redefine.
 * Names may not differ in case alone either, since each names a generated file.
 */
export function componentIndex<T extends ComponentNode<T>>(
  tree: Record<string, T>,
): Map<string, T> {
  const index = new Map<string, T>();
  // Each name by its lower case, so one differing in case alone is found too.
  const names = new Map<string, string>();

  for (const [name, def] of componentEntries(tree)) {
    if (!COMPONENT_NAME.test(name)) {
      throw new Error(
        `Component name "${name}" in cms.config has to be an uppercase letter followed by letters and digits, such as "HeroBanner", since MDX renders only such names as components.`,
      );
    }

    const previous = index.get(name);

    if (previous && previous !== def) {
      throw new Error(
        `Component name "${name}" is defined twice in cms.config: names must be unique.`,
      );
    }

    const other = names.get(name.toLowerCase());

    if (other !== undefined && other !== name) {
      throw new Error(
        `Component names "${other}" and "${name}" in cms.config differ in case alone: names must be unique.`,
      );
    }

    names.set(name.toLowerCase(), name);
    index.set(name, def);
  }

  return index;
}

/** Every component by name, nested child sets included, built once per registry. */
export const componentLookup = weakMemo(
  <T extends ComponentNode<T>>(tree: Record<string, T>): Map<string, T> =>
    new Map(componentEntries(tree)),
);

/** Finds a component by name anywhere in the tree, including nested child sets. */
export function findComponent<T extends ComponentSchema>(
  name: string,
  tree: Record<string, T>,
): T | undefined {
  return componentLookup(tree).get(name);
}

/**
 * The components written directly inside one: its declared children, the
 * top-level ones inside markdown children, and none inside a leaf.
 */
export function childComponents<T extends ComponentSchema>(
  def: T,
  topLevel: Record<string, T>,
): Record<string, T> {
  if (def.children === undefined) return {};

  return def.children === "markdown" ? topLevel : def.children;
}
