import { useComposer, type PluginComposerItemProps } from "@getpaseo/plugin/client";
import { Toggle } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useSyncExternalStore, type ComponentType } from "react";
import { View } from "react-native";
import type { DictationController, Phase } from "./controller";

const TITLES: Record<Phase, string> = {
  idle: "Live Dictation",
  loading: "Live Dictation: loading the model (press to cancel)",
  listening: "Live Dictation: listening (press to stop)",
  finishing: "Live Dictation: finishing the last words (press to cancel)",
};

const ICONS: Record<Exclude<Phase, "idle">, string> = {
  loading: "Loader",
  listening: "CircleStop",
  finishing: "Loader",
};

/**
 * The idle icon: the plugin's logo, sound bars and an orange text caret. Paseo's own dictation
 * button is a plain waveform, so a Lucide waveform looked the same next to it.
 */
const CARET = "#ff6b3d";
function LogoIcon({ size, color }: { size: number; color: string }) {
  const u = size / 16; // the logo on a 16-unit grid
  const bar = (h: number) => (
    <View style={{ width: 1.6 * u, height: h * u, borderRadius: 0.8 * u, backgroundColor: color }} />
  );
  return (
    <View style={{ width: size, height: size, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 0.9 * u }}>
      {bar(5)}
      {bar(10)}
      {bar(7)}
      {bar(9)}
      <View style={{ width: 4.2 * u, height: 12 * u, marginLeft: 0.6 * u, alignItems: "center", justifyContent: "space-between" }}>
        <View style={{ width: 4.2 * u, height: 1.6 * u, borderRadius: 0.8 * u, backgroundColor: CARET }} />
        <View style={{ width: 1.6 * u, flex: 1, backgroundColor: CARET }} />
        <View style={{ width: 4.2 * u, height: 1.6 * u, borderRadius: 0.8 * u, backgroundColor: CARET }} />
      </View>
    </View>
  );
}

/**
 * The recording icon: a red ring with a red stop square, drawn in the theme's danger color so it
 * reads as "recording" rather than as a selected (blue) button.
 */
function recordingIcon(red: string): ComponentType<{ size: number; color: string }> {
  return function RecordingIcon({ size }) {
    const ring = Math.round(size * 0.9);
    const square = Math.round(size * 0.36);
    return (
      <View style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }}>
        <View
          style={{
            width: ring,
            height: ring,
            borderRadius: ring / 2,
            borderWidth: Math.max(1.5, size / 12),
            borderColor: red,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <View style={{ width: square, height: square, borderRadius: 2, backgroundColor: red }} />
        </View>
      </View>
    );
  };
}

export function createDictateItem(controller: DictationController) {
  return function DictateItem({ layout, theme }: PluginComposerItemProps) {
    const composer = useComposer();
    const state = useSyncExternalStore(controller.subscribe, controller.getState);
    const owner = useRef({}).current;
    const desktop = layout.platform === "web";
    const red = theme.colors.statusDanger;
    const RecordingIcon = useMemo(() => recordingIcon(red), [red]);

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
    const recording = mine && state.phase === "listening";
    // `value` stays false so the button never turns accent blue; the red icon marks recording.
    return (
      <Toggle
        title={mine ? TITLES[state.phase] : "Live Dictation: dictating in another composer"}
        icon={recording ? RecordingIcon : mine && state.phase !== "idle" ? ICONS[state.phase] : LogoIcon}
        value={false}
        disabled={!mine}
        onValueChange={() =>
          state.phase === "idle"
            ? controller.start(composer, owner)
            : state.phase === "loading" || state.phase === "finishing"
              ? controller.cancel()
              : controller.stop()
        }
      />
    );
  };
}
