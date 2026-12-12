import type { PluginTheme } from "@getpaseo/plugin";
import { Pressable, Text, View } from "react-native";
import type { DictationState } from "./controller";

const STATUS = {
  idle: "",
  loading: "Loading the model…",
  listening: "Listening…",
  finishing: "Finishing…",
} as const;

function Waveform({ levels, color, live, height }: { levels: readonly number[]; color: string; live: boolean; height: number }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", height, gap: 2 }}>
      {levels.map((v, i) => (
        <View
          key={i}
          style={{
            width: 3,
            height: Math.max(2, Math.round((live ? v : 0) * height)),
            borderRadius: 1.5,
            backgroundColor: color,
            opacity: 0.3 + 0.7 * (i / levels.length),
          }}
        />
      ))}
    </View>
  );
}

/**
 * What is being heard, in one row above the composer: a waveform, the end of the inserted text,
 * and a gray guess at the words being spoken now.
 */
export function LivePanel({
  state,
  theme,
  onStop,
  showText = true,
}: {
  state: DictationState;
  theme: PluginTheme;
  onStop?: () => void;
  showText?: boolean;
}) {
  const c = theme.colors;
  const tail = state.committed.length > 60 ? "…" + state.committed.slice(-60) : state.committed;
  const status = state.notice && state.phase === "listening" ? state.notice : STATUS[state.phase];
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        height: 30,
        paddingHorizontal: 10,
        borderRadius: 15,
        borderWidth: 1,
        borderColor: c.border,
        backgroundColor: c.surface1,
        maxWidth: 640,
      }}
    >
      <Waveform levels={state.levels.slice(-20)} color={c.accent} live={state.phase === "listening"} height={18} />
      {showText ? (
        <Text style={{ flexShrink: 1, fontSize: 13, color: c.foreground }} numberOfLines={1} ellipsizeMode="head">
          {tail || state.preview ? (
            <>
              {tail}
              <Text style={{ color: c.foregroundMuted }}>{state.preview}</Text>
            </>
          ) : (
            <Text style={{ color: c.foregroundMuted }}>{status}</Text>
          )}
        </Text>
      ) : (
        <Text style={{ fontSize: 12, color: c.foregroundMuted }}>{status}</Text>
      )}
      {onStop && state.phase === "listening" ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Stop dictation"
          onPress={onStop}
          style={{ paddingHorizontal: 8, paddingVertical: 2, borderRadius: 8, backgroundColor: c.surface2 }}
        >
          <Text style={{ fontSize: 12, color: c.foreground }}>Stop</Text>
        </Pressable>
      ) : null}
    </View>
  );
}
