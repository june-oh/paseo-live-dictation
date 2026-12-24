import { useMessages } from "./i18n";
import { useActionHandler, useComposer, type PluginComposerItemProps } from "@getpaseo/plugin/client";
import { Toggle } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useSyncExternalStore, type ComponentType } from "react";
import { View } from "react-native";
import type { DictationController, Phase } from "./controller";
import { activeField } from "./fields";
import { FIELD_OWNER, setLook, toggleField } from "./field-button";

/** The action that starts and stops dictation by keyboard; index.client.tsx binds it to Mod+Alt+D. */
export const TOGGLE_ACTION = "toggle";



const ICONS: Record<Exclude<Phase, "idle">, string> = {
  loading: "Loader",
  listening: "CircleStop",
  finishing: "Loader",
};

/**
 * The idle icon: the plugin's logo, sound bars and a text caret in the theme's accent color. Paseo's own dictation
 * button is a plain waveform, so a Lucide waveform looked the same next to it.
 */
function logoIcon(caret: string): ComponentType<{ size: number; color: string }> {
  return function LogoIcon({ size, color }) {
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
        <View style={{ width: 4.2 * u, height: 1.6 * u, borderRadius: 0.8 * u, backgroundColor: caret }} />
        <View style={{ width: 1.6 * u, flex: 1, backgroundColor: caret }} />
        <View style={{ width: 4.2 * u, height: 1.6 * u, borderRadius: 0.8 * u, backgroundColor: caret }} />
      </View>
    </View>
  );
  };
}

/**
 * The recording icon: a ring with a stop square, in the theme's accent color, like the rest of the
 * plugin's UI.
 */
function recordingIcon(accent: string): ComponentType<{ size: number; color: string }> {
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
            borderColor: accent,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <View style={{ width: square, height: square, borderRadius: 2, backgroundColor: accent }} />
        </View>
      </View>
    );
  };
}

export function createDictateItem(controller: DictationController) {
  return function DictateItem({ layout, theme }: PluginComposerItemProps) {
    const { t, locale } = useMessages();
    const titles = { idle: "Live Dictation", loading: t("loadTip"), listening: t("listenTip"), finishing: t("finishTip") };
    const composer = useComposer();
    const state = useSyncExternalStore(controller.subscribe, controller.getState);
    const owner = useRef({}).current;
    const desktop = layout.platform === "web";
    const accent = theme.colors.accent;
    const RecordingIcon = useMemo(() => recordingIcon(accent), [accent]);
    const LogoIcon = useMemo(() => logoIcon(accent), [accent]);

    useEffect(() => {
      if (desktop) controller.warm();
    }, [desktop]);

    useEffect(() => setLook({ accent, locale }), [accent, locale]);

    // Stop when the message this dictation filled is sent (the prompt empties).
    useEffect(() => {
      controller.observePrompt(owner, composer.prompt);
    }, [composer.prompt, owner]);

    // Starts in a question card's answer or another supported field when the user is in it (or just
    // left it to press the button); otherwise in this composer.
    const toggle = () => {
      if (state.phase === "idle") {
        const field = activeField();
        if (field) return toggleField(controller, field);
        return void controller.start(composer, owner).catch(() => undefined);
      }
      if (!controller.isOwner(owner) && !controller.isOwner(FIELD_OWNER)) return;
      if (state.phase === "loading" || state.phase === "finishing") controller.cancel();
      else void controller.stop();
    };
    // The shortcut does not take focus away, so it works in the supported fields too.
    useActionHandler(TOGGLE_ACTION, () => toggle(), { enabled: desktop });

    // The microphone belongs to the daemon's computer, so a phone would record the wrong room.
    if (!desktop) return null;
    const mine = state.phase === "idle" || controller.isOwner(owner) || controller.isOwner(FIELD_OWNER);
    const recording = mine && state.phase === "listening";
    // `value` stays false so the button keeps its normal background; the icon marks recording.
    return (
      <Toggle
        title={mine ? titles[state.phase] : t("other")}
        icon={recording ? RecordingIcon : mine && state.phase !== "idle" ? ICONS[state.phase] : LogoIcon}
        value={false}
        disabled={!mine}
        onValueChange={toggle}
      />
    );
  };
}
