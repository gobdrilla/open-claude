// Anzeige fuer ctx.ui.markdown: die Markdown.svelte der App in ein Element eines Plugins haengen.
import { mount, unmount } from "svelte";
import Markdown from "../components/Markdown.svelte";

export function mountMarkdown(target: Element, text: string, root: string | undefined, onLink: (href: string) => void) {
  const props = $state({ text, root, onLink, onerror: (e: string) => console.error(e) });
  const view = mount(Markdown, { target, props });
  return {
    update(text: string, root?: string) {
      props.text = text;
      if (root !== undefined) props.root = root;
    },
    destroy: () => void unmount(view),
  };
}
