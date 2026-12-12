import { useComposer, type PluginComposerItemProps } from "@getpaseo/plugin/client";
import { Toggle } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useSyncExternalStore } from "react";
import type { DictationController, Phase } from "./controller";

const TITLES: Record<Phase, string> = {
  idle: "Transcribe 2: live dictation",
  loading: "Transcribe 2: loading the model",
  listening: "Transcribe 2: listening (press to stop)",
  finishing: "Transcribe 2: finishing the last words",
};

// A waveform, not a microphone, so it is not mistaken for Paseo's own dictation button.
const ICONS: Record<Phase, string> = {
  idle: "AudioLines",
  loading: "Loader",
  listening: "CircleStop",
  finishing: "Loader",
};

export function createDictateItem(controller: DictationController) {
  return function DictateItem({ layout }: PluginComposerItemProps) {
    const composer = useComposer();
    const state = useSyncExternalStore(controller.subscribe, controller.getState);
    const owner = useRef({}).current;
    const desktop = layout.platform === "web";

    useEffect(() => {
      if (desktop) controller.warm();
    }, [desktop]);

    // Stop when the message this dictation filled is sent (the prompt empties).
    useEffect(() => {
      controller.observePrompt(owner, composer.prompt);
    }, [composer.prompt, owner]);

    // The microphone belongs to the daemon's computer, so a phone would record the wrong room.
    if (!desktop) return null;
    const mine = state.phase === "idle" || controller.isOwner(owner);
    return (
      <Toggle
        title={mine ? TITLES[state.phase] : "Transcribe 2: dictating in another composer"}
        icon={mine ? ICONS[state.phase] : "AudioLines"}
        value={state.phase !== "idle" && mine}
        disabled={!mine || state.phase === "loading" || state.phase === "finishing"}
        onValueChange={({ value }) => (value ? controller.start(composer, owner) : controller.stop())}
      />
    );
  };
}
