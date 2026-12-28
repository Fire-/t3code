import type { Extensions, Node } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";

const TYPE_ATTRIBUTE = "data-composer-chip";
const ATTRS_ATTRIBUTE = "data-composer-chip-attrs";

/**
 * The browser's own edits (on Android, any delete that joins two lines) rebuild moved chips as
 * copies of their markup, which the editor reads as new content. Unless that markup carries the
 * node, a chip turns into its label text and loses what it refers to.
 */
export function keepChipsThroughDomCopies(extensions: Extensions): Extensions {
  return extensions.map((extension) =>
    extension.type === "node" && extension.name.startsWith("composer-")
      ? keepChip(extension as Node)
      : extension,
  );
}

function keepChip(chip: Node) {
  return chip.extend({
    parseHTML() {
      return [
        ...(this.parent?.() ?? []),
        {
          tag: `span[${TYPE_ATTRIBUTE}="${this.name}"]`,
          getAttrs: (element: HTMLElement) => JSON.parse(element.getAttribute(ATTRS_ATTRIBUTE)!),
        },
      ];
    },
    addNodeView() {
      const createView = this.parent?.();
      if (!createView) return null;
      return (props) => {
        const view = createView(props);
        // Tiptap returns an empty view until its React host mounts.
        const dom = view.dom as HTMLElement | undefined;
        if (!dom) return view;
        const stamp = (node: ProseMirrorNode) => {
          dom.setAttribute(TYPE_ATTRIBUTE, node.type.name);
          dom.setAttribute(ATTRS_ATTRIBUTE, JSON.stringify(node.attrs));
        };
        stamp(props.node);
        const update = view.update?.bind(view);
        if (update) {
          view.update = (node, decorations, innerDecorations) => {
            const kept = update(node, decorations, innerDecorations);
            if (kept) stamp(node);
            return kept;
          };
        }
        return view;
      };
    },
  });
}
