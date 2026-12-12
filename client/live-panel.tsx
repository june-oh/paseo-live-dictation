import type { PluginTheme } from "@getpaseo/plugin";
import { Pressable, Text, View } from "react-native";
import { MODEL_LABELS } from "../shared/dictation";
import type { DictationState } from "./controller";

const BARS = 24;
const HEIGHT = 16;

function Waveform({ levels, color, live }: { levels: readonly number[]; color: string; live: boolean }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", height: HEIGHT, gap: 2 }}>
      {levels.slice(-BARS).map((v, i) => (
        <View
          key={i}
          style={{
            width: 2,
            // A resting floor keeps the shape readable in silence; the newest bars sit on the right.
            height: live ? Math.max(3, Math.round(v * HEIGHT)) : 3,
            borderRadius: 1,
            backgroundColor: color,
            opacity: 0.35 + 0.65 * (i / BARS),
          }}
        />
      ))}
    </View>
  );
}

/** "GPU 1.0 GB · RAM 0.9 GB": what the speech worker holds while you dictate. */
function memoryLabel(state: DictationState): string | null {
  const gb = (bytes: number) => `${(bytes / 1e9).toFixed(1)} GB`;
  const parts = [
    state.gpuBytes ? `GPU ${gb(state.gpuBytes)}` : null,
    state.ramBytes ? `RAM ${gb(state.ramBytes)}` : null,
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : null;
}

function statusText(state: DictationState): string {
  if (state.phase === "loading") return "Starting…";
  if (state.phase === "finishing") return "Finishing";
  return "Listening";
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
  onPickModel,
  chosenModel,
}: {
  state: DictationState;
  theme: PluginTheme;
  onStop?: () => void;
  onPickModel?: () => void;
  /** The model in settings; differs from the listening one until the next dictation. */
  chosenModel?: string | null;
}) {
  const c = theme.colors;
  const name = (m: string) => MODEL_LABELS[m as keyof typeof MODEL_LABELS]?.short ?? m;
  const model = state.model ? name(state.model) : null;
  const next = chosenModel && state.model && chosenModel !== state.model ? name(chosenModel) : null;
  const memory = memoryLabel(state);
  const modelText = model
    ? `${model}${memory ? ` · ${memory}` : ""}${next ? ` → ${next} next time` : state.notice ? ` · ${state.notice}` : ""}`
    : null;
  const listening = state.phase === "listening";
  return (
    <View
      accessibilityRole="summary"
      accessibilityLabel={`Live Dictation ${statusText(state).toLowerCase()}${model ? `, ${model}` : ""}`}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        height: 28,
        paddingLeft: 10,
        paddingRight: onStop && listening ? 3 : 10,
        borderRadius: 14,
        borderWidth: 1,
        borderColor: listening ? c.statusDanger : c.border,
        backgroundColor: c.surface1,
      }}
    >
      {listening ? <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: c.statusDanger }} /> : null}
      <Waveform levels={state.levels} color={listening ? c.statusDanger : c.foregroundMuted} live={listening} />
      <Text style={{ fontSize: 12, color: listening ? c.statusDanger : c.foreground }}>{statusText(state)}</Text>
      {modelText && onPickModel ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Dictation model: ${modelText}. Change model`}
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
          accessibilityLabel="Stop dictation"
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
          <Text style={{ fontSize: 12, color: c.foreground }}>Stop</Text>
        </Pressable>
      ) : null}
    </View>
  );
}
