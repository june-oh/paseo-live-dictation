import { useSettings, type PluginClientContext, type PluginComposerPillItemProps } from "@getpaseo/plugin/client";
import { dictationSettings } from "./shared/dictation";
import { useSyncExternalStore } from "react";
import { DictationController } from "./client/controller";
import { createDictateItem } from "./client/dictate-item";
import { LivePanel } from "./client/live-panel";
import { ModelPicker } from "./client/model-picker";
import { createSettingsScreen } from "./client/settings-screen";

export default function contribute(client: PluginClientContext) {
  const controller = new DictationController(client);
  const cleanups = [
    client.addComposerItem({ id: "dictate", Component: createDictateItem(controller) }),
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
