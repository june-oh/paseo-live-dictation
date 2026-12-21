import { useMessages, modelCopy } from "./i18n";
import { useSettings, type PluginPopoverProps } from "@getpaseo/plugin/client";
import { Pressable, Text, View } from "react-native";
import { dictationSettings, MODELS } from "../shared/dictation";

/** Opened from the model name in the listening row. The choice applies from the next dictation. */
export function ModelPicker({ theme, close }: PluginPopoverProps) {
  const { t } = useMessages();
  const c = theme.colors;
  const settings = useSettings(dictationSettings);
  if (settings.status !== "ready") return null;
  const current = settings.values.model;
  return (
    <View style={{ padding: 6, minWidth: 280, gap: 2 }}>
      <Text style={{ fontSize: 12, color: c.foregroundMuted, paddingHorizontal: 10, paddingTop: 6, paddingBottom: 4 }}>
        {t("pick")}
      </Text>
      {MODELS.map((model) => {
        const selected = model === current;
        return (
          <Pressable
            key={model}
            accessibilityRole="radio"
            accessibilityState={{ checked: selected }}
            onPress={async () => {
              if (!selected) await settings.save({ ...settings.values, model }, settings.revision);
              close();
            }}
            style={({ hovered, pressed }: { hovered?: boolean; pressed: boolean }) => ({
              paddingHorizontal: 10,
              paddingVertical: 8,
              borderRadius: 6,
              backgroundColor: selected ? c.surface2 : pressed || hovered ? c.surface1 : "transparent",
            })}
          >
            <Text style={{ fontSize: 13, color: c.foreground, fontWeight: selected ? "600" : "400" }}>
              {modelCopy(t, model)[0]}
            </Text>
            <Text style={{ fontSize: 12, color: c.foregroundMuted, marginTop: 2 }}>{modelCopy(t, model)[1]}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}
