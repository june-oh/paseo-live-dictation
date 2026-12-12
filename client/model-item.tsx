import { useSettings, type PluginComposerItemProps } from "@getpaseo/plugin/client";
import { Select } from "@getpaseo/plugin/client/ui";
import { dictationSettings, MODEL_LABELS, MODELS, type Model } from "../shared/dictation";

const OPTIONS = MODELS.map((value) => ({
  value,
  label: MODEL_LABELS[value].label,
  description: MODEL_LABELS[value].description,
}));

/** Picks the dictation model from the composer; the choice is saved for the whole host. */
export function ModelItem({ layout }: PluginComposerItemProps) {
  const settings = useSettings(dictationSettings);
  if (layout.platform !== "web" || settings.status !== "ready") return null;
  const values = settings.values;
  return (
    <Select<Model>
      title={`Dictation model: ${MODEL_LABELS[values.model].label}`}
      icon="Gauge"
      value={values.model}
      options={OPTIONS}
      onValueChange={async ({ value }) => {
        if (value === values.model) return;
        const saved = await settings.save({ ...values, model: value }, settings.revision);
        if (!saved) throw new Error(settings.saveError ?? "Could not save the model choice.");
      }}
    />
  );
}
