/**
 * Schema-driven walk of an entry body, shared by the admin validating a write, the
 * build refusing content the admin could not save, and the build deciding which
 * assets an entry reaches, so all get the same answer from the same component manifest.
 *
 * A body is held to a small subset of its format, since the site serves the result to
 * every visitor: registered components with literal props and a few plain HTML wrappers.
 * Any other element, expression, handler or script is code, which belongs in a component.
 */
import type { Nodes, Root } from "mdast";
import { parse } from "acorn";
import GithubSlugger from "github-slugger";
import { fromMarkdown, type Extension } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import { mdxjs } from "micromark-extension-mdxjs";
import {
  mdxFromMarkdown,
  type MdxJsxAttribute,
  type MdxJsxExpressionAttribute,
} from "mdast-util-mdx";
import { attributeValue, isJsxElement, type StaticValue } from "@/shared/mdx-attributes";
import { childComponents, componentLookup } from "@/shared/component-lookup";
import { objectShape, type ComponentSchema, type ComponentSchemaMap } from "@/shared/field-schema";
import { fieldSchemaToZod } from "@/shared/field-to-zod";
import { collectResolvableLeaves, type ResolvableLeaf } from "@/shared/resolvable-leaves";
import {
  diagnostic,
  parseWithCmsWords,
  propPath,
  zodDiagnostics,
  type Diagnostic,
} from "@/shared/diagnostics";
import { isComment } from "@/shared/html-comments";
import { imageUrls } from "@/shared/markdown-images";
import { isAllowedLink, LINK_MESSAGE } from "@/shared/links";
import { errorMessage } from "@/shared/errors";
import { isDataFormat, type EntryFormat } from "@/shared/types";
import { textOf } from "@/shared/mdast-text";

// The HTML an MDX body may use directly, enough to wrap content in utility classes.
const HTML_ELEMENTS: ReadonlySet<string> = new Set(["div", "span"]);
const HTML_ATTRIBUTES: ReadonlySet<string> = new Set(["class"]);

// The nearest CMS-component ancestor of a node, or null at the document root.
type Parent = { name: string; def: ComponentSchema } | null;

// Everything the walk carries: the registry it validates against, the slugger that
// derives heading ids as astro does, plus the two output lists it appends to.
interface WalkContext {
  components: ComponentSchemaMap;
  index: ReadonlyMap<string, ComponentSchema>;
  topLevel: ReadonlySet<string>;
  slugger: GithubSlugger;
  diagnostics: Diagnostic[];
  leaves: ResolvableLeaf[];
}

// As MDX and Astro tell them apart: a name not starting with a lowercase letter,
// or a member expression, is a component, any other is plain HTML with no schema.
function isComponentName(name: string): boolean {
  return !/^[a-z]/.test(name) || name.includes(".");
}

// A heading is an anchor and a Markdown link may target one, so both are checked
// along with the anchors and links among the props.
function markdownLeaf(ctx: WalkContext, node: Nodes): ResolvableLeaf | null {
  switch (node.type) {
    case "heading": {
      const text = textOf(node);

      return { kind: "anchor", value: ctx.slugger.slug(text), path: [`heading "${text}"`] };
    }

    case "link":
    case "definition":
      return node.url ? { kind: "link", value: node.url, path: ["Markdown link"] } : null;

    default:
      return null;
  }
}

/** Whether braces hold nothing but comments. Parsed here, as only some parsers attach the program. */
function isEmptyExpression(source: string): boolean {
  try {
    return parse(source, { ecmaVersion: "latest", sourceType: "module" }).body.length === 0;
  } catch {
    return false;
  }
}

// Why a node that is not a JSX element breaks the subset, or null when it does not.
function nodeViolation(node: Nodes): string | null {
  switch (node.type) {
    case "mdxjsEsm":
      return "Imports and exports are not allowed, every component of cms.config is available by name.";

    case "mdxFlowExpression":
    case "mdxTextExpression":
      return isEmptyExpression(node.value)
        ? null
        : "JavaScript expressions in braces are not allowed, only {/* comments */}.";

    case "html":
      return isComment(node.value ?? "")
        ? null
        : "Raw HTML is not allowed, use a registered component instead.";

    case "link":
    case "image":
    case "definition":
      return isAllowedLink(node.url ?? "")
        ? null
        : `The URL "${node.url}" is not allowed. ${LINK_MESSAGE}`;

    default:
      return null;
  }
}

// The props of any element as static values. A spread or a braced prop that
// only a runtime can evaluate is code, so it is reported here.
function readAttributes(
  ctx: WalkContext,
  name: string,
  attributes: Array<MdxJsxAttribute | MdxJsxExpressionAttribute>,
): Map<string, StaticValue> {
  const values = new Map<string, StaticValue>();

  for (const attr of attributes) {
    if (attr.type === "mdxJsxExpressionAttribute") {
      ctx.diagnostics.push(diagnostic(`<${name}> spreads props, which is not allowed.`));
      continue;
    }

    const value = attributeValue(attr);

    if (!value.known) {
      ctx.diagnostics.push(
        diagnostic(`<${name}> prop "${attr.name}" must be a literal value, not an expression.`),
      );
    }

    values.set(attr.name, value);
  }

  return values;
}

function validateHtml(ctx: WalkContext, name: string, values: Map<string, StaticValue>): void {
  if (!HTML_ELEMENTS.has(name)) {
    ctx.diagnostics.push(
      diagnostic(
        `<${name}> is not allowed, only ${[...HTML_ELEMENTS].map((e) => `<${e}>`).join(", ")}. Use a registered component instead.`,
      ),
    );

    return;
  }

  for (const attr of new Set(values.keys()).difference(HTML_ATTRIBUTES)) {
    ctx.diagnostics.push(
      diagnostic(
        `<${name}> attribute "${attr}" is not allowed, only ${[...HTML_ATTRIBUTES].join(", ")}.`,
      ),
    );
  }
}

function validateProps(
  ctx: WalkContext,
  name: string,
  def: ComponentSchema,
  values: Map<string, StaticValue>,
): void {
  // A component without an object schema takes no props, so every attribute,
  // an Astro directive such as `set:html` included, is an unknown one.
  const shape = objectShape(def.props) ?? {};
  const given: Record<string, unknown> = {};
  const expressions = new Set<string>();

  for (const [prop, attr] of values) {
    // Own keys only, since `__proto__` would name the prototype and smuggle in directives.
    const field = Object.hasOwn(shape, prop) ? shape[prop] : undefined;

    if (!field) {
      ctx.diagnostics.push(diagnostic(`<${name}> has an unknown prop "${prop}".`));

      continue;
    }

    if (!attr.known) {
      expressions.add(prop);

      continue;
    }

    given[prop] = attr.value;

    // Collected before the type check, so an unrelated prop diagnostic can never
    // quietly narrow what a build bundles. A value of the wrong shape walks to no leaves.
    ctx.leaves.push(...collectResolvableLeaves(field, attr.value, [propPath(name, prop)]));
  }

  if (def.props.type !== "object") return;

  // The whole object, as the component parses it, so an omitted prop is told from an explicit null.
  const { error } = parseWithCmsWords(fieldSchemaToZod(def.props), given);
  const issues = (error?.issues ?? []).flatMap(({ message, path: [key, ...rest] }) => {
    if (typeof key === "string" && expressions.has(key)) return [];

    if (key === undefined) return [{ message, path: [`<${name}>`] }];

    const isMissing = typeof key === "string" && rest.length === 0 && !values.has(key);

    return [
      {
        message: isMissing ? "This prop is required." : message,
        path: [propPath(name, String(key)), ...rest],
      },
    ];
  });

  ctx.diagnostics.push(...zodDiagnostics(issues));
}

// Which component names may appear directly under a given parent, the top-level set at the document root.
function allowedChildren(ctx: WalkContext, parent: Parent): ReadonlySet<string> {
  return parent ? new Set(Object.keys(childComponents(parent.def, ctx.components))) : ctx.topLevel;
}

function placementMessage(name: string, parent: Parent, allowed: ReadonlySet<string>): string {
  if (!parent) return `<${name}> is not a top-level component and cannot be used here.`;

  const list = allowed.size ? `; allowed children: ${[...allowed].join(", ")}` : "";

  return `<${name}> is not allowed inside <${parent.name}>${list}.`;
}

function walk(ctx: WalkContext, nodes: Nodes[], parent: Parent): void {
  const allowed = allowedChildren(ctx, parent);

  for (const node of nodes) {
    const violation = nodeViolation(node);

    if (violation) ctx.diagnostics.push(diagnostic(violation));

    const leaf = markdownLeaf(ctx, node);

    if (leaf) ctx.leaves.push(leaf);

    // A fragment has no name and passes its component context through.
    if (isJsxElement(node) && node.name) {
      const { name } = node;
      const values = readAttributes(ctx, name, node.attributes);
      const def = ctx.index.get(name);

      if (def) {
        if (!allowed.has(name)) {
          ctx.diagnostics.push(diagnostic(placementMessage(name, parent, allowed)));
        }

        validateProps(ctx, name, def, values);

        walk(ctx, node.children, { name, def });

        continue;
      }

      if (isComponentName(name)) {
        ctx.diagnostics.push(
          diagnostic(`Unknown component <${name}>: it is not defined in this project.`),
        );
      } else {
        validateHtml(ctx, name, values);
      }
    }

    // Plain markdown nodes, fragments and HTML wrappers pass the component context through.
    if ("children" in node) walk(ctx, node.children, parent);
  }
}

export interface BodyValidation {
  diagnostics: Diagnostic[];
  /**
   * Asset, reference, link and anchor props found on components, plus the links
   * and headings of the Markdown, for the caller to resolve.
   */
  leaves: ResolvableLeaf[];
  /** URLs the body embeds as markdown images. */
  images: string[];
}

/**
 * The tree of a body, null for a data format, which has none. It is read with GFM as astro
 * does, since a table or a footnote turns what CommonMark reads as code or a link into markup.
 * Markdoc is read the same way, which is all its links, images and raw HTML need.
 * Its tags have no schema in `cms.config`.
 */
export function parseBody(
  body: string,
  format: EntryFormat,
  mdastExtensions: Extension[] = [],
): Root | null {
  if (isDataFormat(format)) return null;

  const isMdx = format === "mdx";

  return fromMarkdown(body, {
    extensions: [gfm(), ...(isMdx ? [mdxjs()] : [])],
    mdastExtensions: [gfmFromMarkdown(), ...(isMdx ? [mdxFromMarkdown()] : []), ...mdastExtensions],
  });
}

/**
 * Validates an entry body against the subset the CMS allows: registered MDX
 * components with well-typed props where their parent allows them, a few plain
 * HTML wrappers, and links and images with a safe URL. The props that name
 * another resource come back as {@link ResolvableLeaf}s for the caller to check.
 * A data format has no body, so it yields nothing.
 * The site's parser may read the same text differently, so this tells an editor early,
 * and `bodyGuard` decides in the build.
 */
export function validateBody(
  body: string,
  format: EntryFormat,
  components: ComponentSchemaMap,
): BodyValidation {
  const empty = (diagnostics: Diagnostic[] = []): BodyValidation => ({
    diagnostics,
    leaves: [],
    images: [],
  });

  let root: Root | null;

  try {
    root = parseBody(body, format);
  } catch (err) {
    const message = errorMessage(err);

    return empty([diagnostic(`Failed to parse the body: ${message}`)]);
  }

  return root ? validateTree(root, components) : empty();
}

/** {@link validateBody} for a body already parsed. */
export function validateTree(root: Root, components: ComponentSchemaMap): BodyValidation {
  const ctx: WalkContext = {
    components,
    index: componentLookup(components),
    topLevel: new Set(Object.keys(components)),
    slugger: new GithubSlugger(),
    diagnostics: [],
    leaves: [],
  };

  walk(ctx, root.children, null);

  return { diagnostics: ctx.diagnostics, leaves: ctx.leaves, images: imageUrls(root) };
}
