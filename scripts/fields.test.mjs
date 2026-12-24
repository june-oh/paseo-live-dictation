import assert from "node:assert/strict";
import { test } from "node:test";
import { require } from "./test-loader.mjs";

const listeners = {};
let typed = [];
globalThis.document = {
  activeElement: null,
  addEventListener: (name, run) => { listeners[name] = run; },
  removeEventListener: (name) => { delete listeners[name]; },
  execCommand: (_name, _ui, text) => {
    const el = document.activeElement;
    el.value = el.value.slice(0, el.start) + text + el.value.slice(el.end);
    el.start = el.end = el.start + text.length;
    typed.push(text);
  },
};
const { activeField, fieldKind, fieldSink, pluginOf, setAllowed, watchFields } = require("../client/fields.ts");
const { PLUGINS } = require("../shared/plugins.ts");
const { DictationController } = require("../client/controller.ts");

const plugin = (id) => ({ id, invoke() {} });
function field({ tag = "TEXTAREA", type = "textarea", mark, card, own, props, value = "" } = {}) {
  const el = {
    tagName: tag, type, readOnly: false, disabled: false, value, start: value.length, end: value.length, isConnected: true,
    closest: (selector) => (selector.includes("question") ? card && el : mark && { getAttribute: () => mark }) || null,
    matches: (selector) => selector === own,
    getClientRects: () => (el.hidden ? [] : [{}]),
    focus: () => { document.activeElement = el; },
    setSelectionRange: (start, end) => { el.start = start; el.end = end; },
  };
  if (props) el["__reactFiber$x1"] = { memoizedProps: {}, return: { memoizedProps: null, return: { memoizedProps: props, return: null } } };
  return el;
}

test("A plugin is recognised by what Paseo keeps above its field", () => {
  assert.equal(pluginOf(field({ props: { plugin: plugin("progress") } })), "progress");
  assert.equal(pluginOf(field({ props: { installation: plugin("genui") } })), "genui");
  assert.equal(pluginOf(field({ props: { environment: { installation: plugin("annotations") } } })), "annotations");
  assert.equal(pluginOf(field({ props: { plugin: "just a name" } })), null);
  assert.equal(pluginOf(field()), null);
});
test("Only plugins the user turned on get the button", () => {
  const bots = field({ props: { plugin: plugin("paseo-bots") } });
  setAllowed({ marked: true, plugins: [] });
  assert.equal(fieldKind(bots), null);
  setAllowed({ marked: true, plugins: ["paseo-bots", "genui"] });
  assert.equal(fieldKind(bots), "plugin");
  assert.equal(fieldKind(field({ props: { plugin: plugin("zerosub") } })), null);
  assert.equal(fieldKind(field({ tag: "INPUT", type: "text", props: { plugin: plugin("paseo-bots") } })), null);
  assert.equal(fieldKind(field({ tag: "INPUT", type: "text", props: { plugin: plugin("genui") } })), "plugin");
  assert.equal(fieldKind(field({ tag: "INPUT", type: "password", props: { plugin: plugin("genui") } })), null);
  // Annotations draws its field on the page itself, outside Paseo's React tree.
  const note = field({ own: "[data-paseo-annotations-field]" });
  assert.equal(fieldKind(note), null);
  setAllowed({ marked: true, plugins: ["annotations"] });
  assert.equal(fieldKind(note), "plugin");
  assert.equal(fieldKind(field()), null);
  assert.equal(new Set(PLUGINS.map((item) => item.id)).size, PLUGINS.length);
});
test("A plugin can mark a field, and can refuse", () => {
  setAllowed({ marked: true, plugins: ["genui"] });
  assert.equal(fieldKind(field({ mark: "on" })), "marked");
  assert.equal(fieldKind(field({ mark: "off", props: { plugin: plugin("genui") } })), null);
  assert.equal(fieldKind(field({ mark: "on", type: "password", tag: "INPUT" })), null);
  setAllowed({ marked: false, plugins: [] });
  assert.equal(fieldKind(field({ mark: "on" })), null);
  assert.equal(fieldKind(field({ card: true })), "question");
});
test("The field that was just left still counts", () => {
  const stop = watchFields(), card = field({ card: true });
  document.activeElement = null;
  listeners.focusout({ target: card });
  assert.equal(activeField(), card);
  assert.equal(fieldSink(card).gone(), false);
  card.hidden = true;
  assert.equal(fieldSink(card).gone(), true);
  card.isConnected = false;
  assert.equal(activeField(), null);
  stop();
  assert.equal(listeners.focusout, undefined);
});
test("Dictation fills a field and ends when the message is sent", async () => {
  let push, closed = 0;
  const controller = new DictationController({
    rpc: async () => ({ ok: true }),
    subscribe: (_def, _input, onEvent) => { push = onEvent; const stop = () => { closed++; }; stop.ready = Promise.resolve(); return stop; },
  });
  const el = field({ value: "먼저" }), owner = {};
  const started = controller.start(fieldSink(el), owner);
  push({ type: "started" });
  await started;
  push({ type: "text", text: "내일 만나요" });
  await new Promise((done) => setTimeout(done, 5));
  push({ type: "text", text: " 세 시에" });
  assert.equal(el.value, "먼저 내일 만나요 세 시에");
  await new Promise((done) => setTimeout(done, 350));
  el.value = "";
  el.start = el.end = 0;
  await new Promise((done) => setTimeout(done, 350));
  assert.equal(controller.getState().phase, "idle");
  assert.equal(closed, 1);
  assert.equal(el.value, "");
});
