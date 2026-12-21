import { messages } from "./client/i18n";
import { useSettings, type PluginClientContext, type PluginComposerPillItemProps } from "@getpaseo/plugin/client";
import { dictationSettings } from "./shared/dictation";
import { useSyncExternalStore } from "react";
import { DictationController } from "./client/controller";
import { createDictateItem, TOGGLE_ACTION } from "./client/dictate-item";
import { LivePanel } from "./client/live-panel";
import { ModelPicker } from "./client/model-picker";
import { createSettingsScreen } from "./client/settings-screen";

export default function contribute(client: PluginClientContext) {
  const controller = new DictationController(client);
  const cleanups = [
    client.addComposerItem({ id: "dictate", Component: createDictateItem(controller) }),
    // Paseo's own dictation is Mod+D and voice mode Mod+Shift+D. The composer item handles it.
    client.addAction({ id: TOGGLE_ACTION, title: messages.message("toggle"), context: "global" }),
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

  return () => {
    controller.cancel();
    for (const cleanup of cleanups) cleanup();
  };
}
