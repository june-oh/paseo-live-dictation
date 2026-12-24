import { messages } from "./client/i18n";
import { useSettings, type PluginClientContext, type PluginComposerPillItemProps } from "@getpaseo/plugin/client";
import { dictationSettings, fieldsRpc } from "./shared/dictation";
import { useSyncExternalStore } from "react";
import { Platform } from "react-native";
import { DictationController } from "./client/controller";
import { createDictateItem, TOGGLE_ACTION } from "./client/dictate-item";
import { activeField, setAllowed, watchFields } from "./client/fields";
import { fieldButton, toggleField } from "./client/field-button";
import { LivePanel } from "./client/live-panel";
import { ModelPicker } from "./client/model-picker";
import { createSettingsScreen } from "./client/settings-screen";

export default function contribute(client: PluginClientContext) {
  const controller = new DictationController(client);
  const cleanups = [
    client.addComposerItem({ id: "dictate", Component: createDictateItem(controller) }),
    // Paseo's own dictation is Mod+D and voice mode Mod+Shift+D. The composer item handles it.
    // `run` covers a plugin's own screen, where no composer is open.
    client.addAction({
      id: TOGGLE_ACTION,
      title: messages.message("toggle"),
      context: "global",
      run: () => {
        const field = activeField();
        if (field) toggleField(controller, field);
      },
    }),
    client.addKeybinding({ action: TOGGLE_ACTION, combo: "Mod+Alt+D" }),
    client.addSettingsScreen({
      id: "settings",
      title: "Live Dictation",
      icon: "AudioLines",
      Component: createSettingsScreen(controller),
    }),
  ];

  // The live row sits in the pill track right above the composer.
  function LivePill({ theme, layout, openPopover }: PluginComposerPillItemProps) {
    const state = useSyncExternalStore(controller.subscribe, controller.getState);
    const chosen = useSettings(dictationSettings);
    if (state.phase === "idle" || layout.platform !== "web") return null;
    return (
      <LivePanel
        state={state}
        theme={theme}
        chosenModel={chosen.status === "ready" ? chosen.values.model : null}
        onStop={() => void controller.stop()}
        onCancel={() => controller.cancel()}
        onPickModel={() => openPopover(ModelPicker)}
      />
    );
  }
  cleanups.push(client.addComposerPillItem({ id: "live", title: "Live Dictation", Component: LivePill }));

  if (Platform.OS === "web") {
    cleanups.push(watchFields(), fieldButton(controller, () => client.rpc(fieldsRpc, {}).then(setAllowed)));
  }

  // Other plugins can dictate into their own fields with this. Mira's side question box does.
  // docs/for-plugins.md describes it, so change it only by adding, and raise `version` when you do.
  // Desktop only: a phone uses its own microphone instead of the host's.
  const shared = globalThis as unknown as Record<symbol, unknown>;
  const key = Symbol.for("june-oh.live-dictation");
  const { getState, subscribe } = controller;
  const door = {
    version: 1,
    getState,
    subscribe,
    start: controller.start.bind(controller),
    stop: controller.stop.bind(controller),
    cancel: controller.cancel.bind(controller),
  };
  if (Platform.OS === "web") shared[key] = door;

  return () => {
    if (shared[key] === door) delete shared[key];
    controller.cancel();
    for (const cleanup of cleanups) cleanup();
  };
}
