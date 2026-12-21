/** Content the editor cannot represent, such as a comment or an expression, kept as its source text. */
import type { ReactNode } from "react";
import {
  $create,
  $getDocument,
  $getState,
  $setState,
  DecoratorNode,
  createState,
  enumValue,
  stringValue,
  type DOMExportOutput,
  type LexicalNode,
} from "lexical";
import { RawView } from "@/client/editor/views";

const kindState = createState("kind", { parse: enumValue(["block", "inline", "module"]) });
const sourceState = createState("source", { parse: stringValue() });

export class RawNode extends DecoratorNode<ReactNode> {
  override $config() {
    return this.config("raw", {
      extends: DecoratorNode,
      stateConfigs: [
        { stateConfig: sourceState, flat: true },
        { stateConfig: kindState, flat: true },
      ],
    });
  }

  override createDOM(): HTMLElement {
    return $getDocument().createElement(this.isInline() ? "span" : "div");
  }

  override updateDOM(): false {
    return false;
  }

  override exportDOM(): DOMExportOutput {
    return { element: null };
  }

  override isInline(): boolean {
    return $getState(this, kindState) === "inline";
  }

  getSource(): string {
    return $getState(this, sourceState);
  }

  override decorate(): ReactNode {
    return <RawView nodeKey={this.getKey()} />;
  }
}

export const $createRawNode = (source: string, kind: "inline" | "block" | "module"): RawNode =>
  $setState($setState($create(RawNode), sourceState, source), kindState, kind);

export const $isModuleCode = (node: LexicalNode): boolean =>
  $isRawNode(node) && $getState(node, kindState) === "module";

export const $isRawNode = (node: LexicalNode | null | undefined): node is RawNode =>
  node instanceof RawNode;
