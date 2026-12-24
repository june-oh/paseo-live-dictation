/**
 * Plugins whose message boxes can show the microphone button. `id` is the plugin's own id in Paseo.
 * Every text area of the plugin counts. `oneLine` adds its one-line text fields. `selector` finds fields
 * that the plugin draws on the page itself, outside Paseo's React tree.
 * Mira is not here: it has its own button and calls Live Dictation itself.
 */
export const PLUGINS = [
  { id: "progress", name: "Progress", hint: "plug_progress" },
  { id: "genui", name: "Generative UI", hint: "plug_genui", oneLine: true },
  { id: "paseo-sidechat", name: "Side Chat", hint: "plug_sidechat" },
  { id: "paseo-bots", name: "Bots", hint: "plug_bots" },
  { id: "paseo-doc-viewer", name: "Doc Viewer", hint: "plug_docs" },
  { id: "design-canvas", name: "Design Canvas", hint: "plug_canvas" },
  { id: "annotations", name: "Annotations", hint: "plug_annotations", selector: "[data-paseo-annotations-field]" },
  { id: "paseo-workboard", name: "Workboard", hint: "plug_workboard", oneLine: true },
] as const satisfies readonly { id: string; name: string; hint: string; oneLine?: boolean; selector?: string }[];

type Found = { id: string; oneLine?: boolean; selector?: string };

export function findPlugin(id: string | null, el?: Element): Found | undefined {
  return (PLUGINS as readonly Found[]).find((plugin) => (id ? plugin.id === id : !!plugin.selector && !!el?.matches(plugin.selector)));
}
