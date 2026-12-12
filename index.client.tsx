import type { PluginClientContext, PluginComposerPillItemProps } from "@getpaseo/plugin/client";
import { useSyncExternalStore } from "react";
import { DictationController } from "./client/controller";
import { createDictateItem } from "./client/dictate-item";
import { LivePanel } from "./client/live-panel";
import { ModelItem } from "./client/model-item";
import { createSettingsScreen } from "./client/settings-screen";

export default function contribute(client: PluginClientContext) {
  const controller = new DictationController(client);
  const cleanups = [
    client.addComposerItem({ id: "dictate", Component: createDictateItem(controller) }),
    client.addComposerItem({ id: "model", Component: ModelItem }),
    client.addSettingsScreen({
      id: "settings",
      title: "Transcribe 2 dictation",
      icon: "AudioLines",
      Component: createSettingsScreen(controller),
    }),
  ];

  // The live row sits in the pill track right above the composer.
  function LivePill({ theme, layout }: PluginComposerPillItemProps) {
    const state = useSyncExternalStore(controller.subscribe, controller.getState);
    if (state.phase === "idle" || layout.platform !== "web") return null;
    return <LivePanel state={state} theme={theme} onStop={() => void controller.stop()} />;
  }
  cleanups.push(client.addComposerPillItem({ id: "live", title: "Transcribe 2 dictation", Component: LivePill }));

  return () => {
    controller.cancel();
    for (const cleanup of cleanups) cleanup();
  };
}
