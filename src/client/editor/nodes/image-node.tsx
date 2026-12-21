import type { ReactNode } from "react";
import { z } from "astro/zod";
import {
  $create,
  $getDocument,
  $getState,
  $setState,
  DecoratorNode,
  createState,
  type DOMExportOutput,
  type LexicalNode,
} from "lexical";
import { ImageView } from "@/client/editor/views";

const imageSchema = z.object({
  src: z.string(),
  alt: z.string().default(""),
  title: z.string().default(""),
});

export type Image = z.infer<typeof imageSchema>;

const imageState = createState("image", {
  parse: (value): Image => imageSchema.safeParse(value).data ?? { src: "", alt: "", title: "" },
});

/** An image of the Markdown, which sits within a line of text. */
export class ImageNode extends DecoratorNode<ReactNode> {
  override $config() {
    return this.config("image", {
      extends: DecoratorNode,
      stateConfigs: [{ stateConfig: imageState, flat: true }],
    });
  }

  override createDOM(): HTMLElement {
    const element = $getDocument().createElement("span");
    element.className = "not-prose inline-block max-w-full";

    return element;
  }

  override updateDOM(): false {
    return false;
  }

  override exportDOM(): DOMExportOutput {
    const { src, alt, title } = this.getImage();
    const element = $getDocument().createElement("img");

    Object.assign(element, { src, alt, title });

    return { element };
  }

  getImage(): Image {
    return $getState(this, imageState);
  }

  setImage(image: Image): this {
    return $setState(this, imageState, image);
  }

  override decorate(): ReactNode {
    return <ImageView nodeKey={this.getKey()} />;
  }
}

export const $createImageNode = ({
  alt = "",
  title = "",
  ...image
}: z.input<typeof imageSchema>): ImageNode => $create(ImageNode).setImage({ ...image, alt, title });

export const $isImageNode = (node: LexicalNode | null | undefined): node is ImageNode =>
  node instanceof ImageNode;
