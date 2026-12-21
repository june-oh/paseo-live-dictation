import { useMessages, type Translate } from "./i18n";
import type { PluginTheme } from "@getpaseo/plugin";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Animated, Easing, Pressable, Text, View } from "react-native";
import { MODEL_LABELS } from "../shared/dictation";
import type { DictationState } from "./controller";

const BARS = 24;
const HEIGHT = 16;

const BAR_STEP = 4; // bar width 2 + gap 2
// Loudness values are decibels mapped to 0..1 (-60 dBFS to -10 dBFS). Speech on a desk microphone
// sits around -35 to -15 dBFS, so loud speech never filled the row. The row shows -45 to -15 dBFS:
// soft speech fills about half, loud speech the whole height. A scale that followed the recent
// peak made soft and loud speech look the same, so the scale stays fixed.
const FLOOR = 0.3; // -45 dBFS
const TOP = 0.9; // -15 dBFS

function Waveform({ levels, bars, color, live }: { levels: readonly number[]; bars: number; color: string; live: boolean }) {
  // Slide smoothly by one bar over the 100 ms each bar covers, instead of jumping 10 times a second.
  const slide = useRef(new Animated.Value(0)).current;
  // Before paint: set after paint, the shifted bars showed for one frame at the old offset, a jump.
  useLayoutEffect(() => {
    if (!live) return;
    slide.setValue(BAR_STEP);
    Animated.timing(slide, { toValue: 0, duration: 100, easing: Easing.linear, useNativeDriver: false }).start();
  }, [bars, live, slide]);
  const shown = levels.slice(-(BARS + 1));
  return (
    <View style={{ width: BARS * BAR_STEP, height: HEIGHT, overflow: "hidden" }}>
      <Animated.View style={{ flexDirection: "row", alignItems: "center", height: HEIGHT, gap: 2, transform: [{ translateX: slide }], marginLeft: -BAR_STEP }}>
        {shown.map((v, i) => {
          const scaled = Math.min(1, Math.max(0, (v - FLOOR) / (TOP - FLOOR)));
          return (
            <View
              key={i}
              style={{
                width: 2,
                // A resting floor keeps the shape readable in silence; the newest bars sit on the right.
                height: live ? Math.max(3, Math.round(scaled * HEIGHT)) : 3,
                borderRadius: 1,
                backgroundColor: color,
                opacity: 0.35 + 0.65 * (i / shown.length),
              }}
            />
          );
        })}
      </Animated.View>
    </View>
  );
}

/** "GPU 1.0 GB · RAM 0.9 GB": what the speech worker holds while you dictate. */
function memoryLabel(state: DictationState): string | null {
  const gb = (bytes: number) => `${(bytes / 1e9).toFixed(1)} GB`;
  const parts = [
    state.device === "cpu" ? "CPU" : null,
    state.gpuBytes && state.device !== "cpu" ? `GPU ${gb(state.gpuBytes)}` : null,
    state.ramBytes ? `RAM ${gb(state.ramBytes)}` : null,
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : null;
}

/** A dot that pulses while the model loads, so a long first start does not look frozen. */
function PulsingDot({ color }: { color: string }) {
  const opacity = useRef(new Animated.Value(1)).current;
  useEffect(() => {
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(opacity, { toValue: 0.2, duration: 600, useNativeDriver: false }),
        Animated.timing(opacity, { toValue: 1, duration: 600, useNativeDriver: false }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [opacity]);
  return <Animated.View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: color, opacity }} />;
}

/** Seconds since the row appeared in the loading phase. */
function useLoadingSeconds(loading: boolean): number {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    if (!loading) return;
    const started = Date.now();
    setSeconds(0);
    const timer = setInterval(() => setSeconds(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => clearInterval(timer);
  }, [loading]);
  return seconds;
}

/**
 * How long the wait should be. Measured on an RTX 4090: Nano is ready about 7 s after a cold press,
 * 2B about 6 s after that. After one load, the time it actually took here.
 */
function loadHint(t: Translate, last: number | null, model: string, seconds: number): string {
  const expected = last ?? (model === "2b" ? 15 : 10);
  if (seconds > expected + 10) return t("longWait");
  return last !== null ? t("lastTime", { seconds: last }) : t("firstTime", { seconds: expected });
}

function statusText(t: Translate, state: DictationState): string {
  if (state.phase === "loading") return t("loading");
  if (state.phase === "finishing") return t("finishing");
  return t("listen");
}

/**
 * One row above the composer while the microphone is open: a waveform, what is happening, and
 * the model listening. The words themselves go straight into the composer, so they are not
 * repeated here.
 */
export function LivePanel({
  state,
  theme,
  onStop,
  onCancel,
  onPickModel,
  chosenModel,
}: {
  state: DictationState;
  theme: PluginTheme;
  onStop?: () => void;
  /** Gives up while the model is still loading. */
  onCancel?: () => void;
  onPickModel?: () => void;
  /** The model in settings; differs from the listening one until the next dictation. */
  chosenModel?: string | null;
}) {
  const { t } = useMessages();
  const c = theme.colors;
  const name = (m: string) => MODEL_LABELS[m as keyof typeof MODEL_LABELS]?.short ?? m;
  const model = state.model ? name(state.model) : null;
  const next = chosenModel && state.model && chosenModel !== state.model ? name(chosenModel) : null;
  const memory = memoryLabel(state);
  const modelText = model
    ? `${model}${memory ? ` · ${memory}` : ""}${next ? ` → ${t("nextModel", { model: next })}` : state.notice ? ` · ${state.notice}` : ""}`
    : null;
  const listening = state.phase === "listening";
  const loading = state.phase === "loading";
  const seconds = useLoadingSeconds(loading);
  const loadingName = name(chosenModel ?? "nano");
  if (loading) {
    return (
      <View
        accessibilityRole="summary"
        accessibilityLabel={t("loadingModel", { model: loadingName })}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          height: 28,
          paddingLeft: 10,
          paddingRight: onCancel ? 3 : 10,
          borderRadius: 14,
          borderWidth: 1,
          borderColor: c.border,
          backgroundColor: c.surface1,
        }}
      >
        <PulsingDot color={c.statusWarning} />
        <Text style={{ fontSize: 12, color: c.foreground }}>
          {t("loadingModel", { model: loadingName })}{seconds > 0 ? ` ${seconds} s` : ""}
        </Text>
        <Text style={{ fontSize: 12, color: c.foregroundMuted }} numberOfLines={1}>
          {loadHint(t, state.lastLoadSeconds, chosenModel ?? "nano", seconds)}
        </Text>
        {onCancel ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("cancelDictation")}
            onPress={onCancel}
            style={({ hovered, pressed }: { hovered?: boolean; pressed: boolean }) => ({
              height: 22,
              justifyContent: "center",
              paddingHorizontal: 9,
              borderRadius: 11,
              backgroundColor: pressed || hovered ? c.surface2 : "transparent",
              borderWidth: 1,
              borderColor: c.border,
            })}
          >
            <Text style={{ fontSize: 12, color: c.foreground }}>{t("cancel")}</Text>
          </Pressable>
        ) : null}
      </View>
    );
  }
  return (
    <View
      accessibilityRole="summary"
      accessibilityLabel={`Live Dictation ${statusText(t, state).toLowerCase()}${model ? `, ${model}` : ""}`}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        height: 28,
        paddingLeft: 10,
        paddingRight: onStop && listening ? 3 : 10,
        borderRadius: 14,
        borderWidth: 1,
        borderColor: listening ? c.accent : c.border,
        backgroundColor: c.surface1,
      }}
    >
      {listening ? <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: c.accent }} /> : null}
      <Waveform levels={state.levels} bars={state.bars} color={listening ? c.accent : c.foregroundMuted} live={listening} />
      <Text style={{ fontSize: 12, color: listening ? c.accent : c.foreground }}>{statusText(t, state)}</Text>
      {modelText && onPickModel ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("changeModel", { model: modelText })}
          onPress={onPickModel}
          style={({ hovered, pressed }: { hovered?: boolean; pressed: boolean }) => ({
            flexDirection: "row",
            alignItems: "center",
            gap: 3,
            height: 22,
            paddingHorizontal: 7,
            borderRadius: 11,
            backgroundColor: pressed || hovered ? c.surface2 : "transparent",
          })}
        >
          <Text style={{ fontSize: 12, color: c.foregroundMuted }} numberOfLines={1}>
            {modelText}
          </Text>
          <Text style={{ fontSize: 12, color: c.foregroundMuted }}>▾</Text>
        </Pressable>
      ) : modelText ? (
        <Text style={{ fontSize: 12, color: c.foregroundMuted }} numberOfLines={1}>
          {modelText}
        </Text>
      ) : null}
      {onStop && listening ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("stopDictation")}
          onPress={onStop}
          style={({ hovered, pressed }: { hovered?: boolean; pressed: boolean }) => ({
            height: 22,
            justifyContent: "center",
            paddingHorizontal: 9,
            borderRadius: 11,
            backgroundColor: pressed || hovered ? c.surface2 : "transparent",
            borderWidth: 1,
            borderColor: c.border,
          })}
        >
          <Text style={{ fontSize: 12, color: c.foreground }}>{t("stop")}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}
