/**
 * What the admin build resolves `shiki/langs` and `shiki/themes` to, which
 * Lexical highlights code with. The languages are those of the highlighter of
 * the code blocks elsewhere, and the one theme takes its colors from the
 * stylesheet, so that it follows the mode of the page. The notices in
 * `vite.config.ts` name whom the languages are from.
 */
import { createCssVariablesTheme } from "shiki/core";

export const bundledLanguagesInfo = [
  {
    id: "shellscript",
    aliases: ["bash", "sh", "shell", "zsh"],
    import: () => import("shiki/langs/shellscript.mjs"),
  },
  { id: "css", import: () => import("shiki/langs/css.mjs") },
  { id: "diff", import: () => import("shiki/langs/diff.mjs") },
  { id: "html", import: () => import("shiki/langs/html.mjs") },
  { id: "javascript", aliases: ["js"], import: () => import("shiki/langs/javascript.mjs") },
  { id: "json", import: () => import("shiki/langs/json.mjs") },
  { id: "jsx", import: () => import("shiki/langs/jsx.mjs") },
  { id: "markdown", aliases: ["md"], import: () => import("shiki/langs/markdown.mjs") },
  { id: "python", aliases: ["py"], import: () => import("shiki/langs/python.mjs") },
  { id: "sql", import: () => import("shiki/langs/sql.mjs") },
  { id: "tsx", import: () => import("shiki/langs/tsx.mjs") },
  { id: "typescript", aliases: ["ts"], import: () => import("shiki/langs/typescript.mjs") },
  { id: "yaml", aliases: ["yml"], import: () => import("shiki/langs/yaml.mjs") },
];

export const bundledThemesInfo = [
  {
    id: "css-variables",
    import: () => Promise.resolve({ default: createCssVariablesTheme() }),
  },
];
