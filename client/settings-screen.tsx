import { useMessages, modelCopy, type Translate } from "./i18n";
import { useRpc, useSettings, useSubscription, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Text } from "react-native";
import {
  dictationSettings,
  downloadSubscription,
  type Engine,
  LANGUAGES,
  MODEL_LABELS,
  MODELS,
  resolveEngine,
  setupSubscription,
  statusRpc,
} from "../shared/dictation";
import { PLUGINS } from "../shared/plugins";
import { setAllowed } from "./fields";
import type { DictationController } from "./controller";
import { LivePanel } from "./live-panel";

function options(t: Translate) {
  const MODEL_OPTIONS = MODELS.map(value => ({value, label: modelCopy(t,value).join(" · ")}));

  const ENGINE_OPTIONS = [
    { value: "builtin", label: t("builtin") },
    { value: "python", label: t("python") },
  ];

  const LATENCY_OPTIONS = [
    { value: "low", label: t("fast") },
    { value: "balanced", label: t("balanced") },
    { value: "accurate", label: t("accurate") },
  ];

  const DEVICE_OPTIONS = [
    { value: "auto", label: t("auto") },
    { value: "cpu", label: t("cpu") },
  ];

  const SPEECH_SERVER_OPTIONS = [
    { value: "off", label: t("off") },
    { value: "on", label: t("on") },
  ];

  const LOG_OPTIONS = [
    { value: "off", label: t("off") },
    { value: "on", label: t("logOn") },
  ];

  const UNLOAD_OPTIONS = [
    { value: "10", label: t("ten") },
    { value: "20", label: t("twenty") },
    { value: "60", label: t("hour") },
    { value: "never", label: t("never") },
  ];

  return { MODEL_OPTIONS, ENGINE_OPTIONS, LATENCY_OPTIONS, DEVICE_OPTIONS, SPEECH_SERVER_OPTIONS, LOG_OPTIONS, UNLOAD_OPTIONS };
}

/** Download size in GB for a model on this engine and device. */
function downloadSize(engine: Engine, model: "nano" | "2b", gpu: boolean): string {
  if (engine === "python") return model === "nano" ? "0.9" : "4.3";
  if (model === "2b") return "4.5";
  return gpu ? "1.0" : "2.1";
}
function gb(bytes: number | null | undefined): string | null {
  return typeof bytes === "number" ? `${(bytes / 1e9).toFixed(1)} GB` : null;
}

function memoryText(t: Translate, s: { device?: string | null; loaded?: string[]; gpuBytes?: number | null; ramBytes?: number | null }): string {
  const loaded = (s.loaded ?? []).map((m) => MODEL_LABELS[m as keyof typeof MODEL_LABELS]?.short ?? m);
  if (loaded.length === 0) return t("empty");
  const parts = [gb(s.gpuBytes) && `${gb(s.gpuBytes)} GPU`, gb(s.ramBytes) && `${gb(s.ramBytes)} RAM`].filter(Boolean);
  return [...loaded, s.device === "cpu" ? "CPU" : null, ...parts].filter(Boolean).join(" · ");
}

function Download({ model, onDone }: { model: "nano" | "2b"; onDone: (error: string | null) => void }) {
  const { t } = useMessages();
  const [message, setMessage] = useState<string | null>(null);
  const state = useSubscription(downloadSubscription, { model }, (event) => {
    if (event.type === "progress") return setMessage(event.line);
    onDone(event.type === "done" ? null : event.message);
  });
  // The connection dropped before an answer: say so instead of going quietly back to the button.
  const failed = state.status === "error" ? state.error.message : null;
  useEffect(() => {
    if (failed) onDone(failed);
  }, [failed]);
  return <SettingsRow label={t("download")} hint={message ?? t("fetching")} />;
}

function Setup({ engine, force, onDone }: { engine: Engine; force?: boolean; onDone: (result: { ok: boolean; python?: string; message: string }) => void }) {
  const { t } = useMessages();
  const [line, setLine] = useState(t("starting"));
  const state = useSubscription(setupSubscription, { force }, (event) => {
    if (event.type === "log") setLine(event.line);
    else if (event.type === "done") onDone({ ok: true, python: event.python, message: engine === "python" ? t("pyDone") : t("builtinDone") });
    else onDone({ ok: false, message: event.message });
  });
  // The connection dropped before an answer: say so instead of staying on the last log line.
  const failed = state.status === "error" ? state.error.message : null;
  useEffect(() => {
    if (failed) onDone({ ok: false, message: `${t("failed")}: ${failed}` });
  }, [failed]);
  return <SettingsRow label={engine === "python" ? t("pyBusy") : t("builtinBusy")} hint={line} />;
}

export function createSettingsScreen(controller: DictationController) {
  return function SettingsScreen({ theme, layout }: PluginSurfaceProps) {
    const { t } = useMessages();
    const { MODEL_OPTIONS, ENGINE_OPTIONS, LATENCY_OPTIONS, DEVICE_OPTIONS, SPEECH_SERVER_OPTIONS, LOG_OPTIONS, UNLOAD_OPTIONS } = options(t);
    const mobile = layout.platform !== "web";
    const settings = useSettings(dictationSettings);
    const getStatus = useRpc(statusRpc);
    const status = useQuery({ queryKey: ["dictation-status"], queryFn: () => getStatus({}), retry: false });
    const pythonInput = useRef<{ getText(): string } | null>(null);
    const portInput = useRef<{ getText(): string } | null>(null);
    const [portError, setPortError] = useState<string | null>(null);
    const [downloading, setDownloading] = useState<"nano" | "2b" | null>(null);
    // The model the one-button install was pressed for; changing the select meanwhile does not move it.
    const installFor = useRef<"nano" | "2b">("nano");
    // What the running setup was started for: the one-button install, or a reinstall.
    const [settingUp, setSettingUp] = useState<"download" | "reinstall" | null>(null);
    const [setupMessage, setSetupMessage] = useState<string | null>(null);
    // Why the last download failed; shown under the button until the next try.
    const [downloadError, setDownloadError] = useState<string | null>(null);
    const [preview, setPreview] = useState("");
    const previewRef = useRef("");
    const live = useSyncExternalStore(controller.subscribe, controller.getState);
    const phase = live.phase;
    const owner = useRef({}).current;
    const [previewError, setPreviewError] = useState<string | null>(null);

    if (settings.status !== "ready") {
      return <Text style={{ color: theme.colors.foreground }}>{settings.status === "loading" ? t("loading") : "error" in settings ? settings.error : ""}</Text>;
    }
    const values = settings.values;
    const save = (patch: Partial<typeof values>) => settings.save({ ...values, ...patch }, settings.revision);
    const fieldPlugins = values.fieldPlugins ?? [];
    const saveFields = async (patch: Partial<Pick<typeof values, "fieldPlugins" | "markedFields">>) => {
      await save(patch);
      setAllowed({ marked: (patch.markedFields ?? values.markedFields) !== "off", plugins: patch.fieldPlugins ?? fieldPlugins });
    };
    const s = status.data;
    const cached = s?.models?.[values.model] === true;
    const engine = resolveEngine(values);
    const gpu = values.device !== "cpu" && (s?.cuda ?? true);
    const size = downloadSize(engine, values.model, gpu);
    const noBuiltin2b = engine === "builtin" && values.model === "2b" && s !== undefined && s.cuda === false;
    // The built-in engine installs on the first download, so the user only presses one button.
    const needsEngine = engine === "builtin" && s?.engineReady === false;

    const base = `http://127.0.0.1:${values.speechServerPort}/v1`;
    const serverToggle = (
      <SettingsSelect
        label={t("endpoint")}
        hint={s?.speechServerError ?? base}
        value={values.speechServer}
        options={SPEECH_SERVER_OPTIONS}
        onValueChange={(speechServer) => void save({ speechServer: speechServer as typeof values.speechServer }).then(() => status.refetch())}
      />
    );
    const phoneGuide = (
      <SettingsSection title={t("phone")}>
        <SettingsCard>
          <SettingsRow label="Paseo" hint={t("guide")} />
          {mobile ? serverToggle : null}
          <SettingsRow label={t("base")} hint={base} />
          <SettingsRow label={t("key")} hint={t("local")} />
          <SettingsRow label={t("model")} hint={values.model} />
          {values.speechServerLog === "on" ? <SettingsRow label={t("log")} hint={t("recordingNotice")} /> : null}
        </SettingsCard>
      </SettingsSection>
    );
    const sink = {
      get prompt() {
        return previewRef.current;
      },
      insertText(text: string) {
        previewRef.current += text;
        setPreview(previewRef.current);
      },
    };

    return (
      <>
        {mobile ? phoneGuide : null}
        <SettingsSection title={t("modelTitle")}>
          <SettingsCard>
            <SettingsSelect label={t("model")} value={values.model} options={MODEL_OPTIONS} onValueChange={(model) => void save({ model: model as "nano" | "2b" })} />
            <SettingsSelect label={t("language")} value={values.language} options={LANGUAGES.map((l) => ({ ...l, label: t(`lang_${l.value}` as const) }))} onValueChange={(language) => void save({ language })} />
            <SettingsSelect label={t("latency")} value={values.latency} options={LATENCY_OPTIONS} onValueChange={(latency) => void save({ latency: latency as typeof values.latency })} />
            <SettingsSelect
              label={t("device")}
              hint={t("deviceHelp")}
              value={values.device}
              options={DEVICE_OPTIONS}
              onValueChange={(device) => void save({ device: device as typeof values.device }).then(() => status.refetch())}
            />
            <SettingsSelect
              label={t("unload")}
              hint={t("unloadHelp")}
              value={values.unloadAfter}
              options={UNLOAD_OPTIONS}
              onValueChange={(unloadAfter) => void save({ unloadAfter: unloadAfter as typeof values.unloadAfter })}
            />
            {settingUp === "download" ? (
              <Setup
                engine={engine}
                onDone={({ message, ok }) => {
                  setSettingUp(null);
                  setSetupMessage(message);
                  if (ok) setDownloading(installFor.current);
                  else void status.refetch();
                }}
              />
            ) : downloading ? (
              <Download
                model={downloading}
                onDone={(error) => {
                  setDownloading(null);
                  setDownloadError(error);
                  void status.refetch();
                }}
              />
            ) : (
              <SettingsAction
                label={cached ? t("installed") : noBuiltin2b ? t("gpuRequired") : t("missing")}
                hint={
                  cached
                    ? undefined
                    : downloadError
                      ? t("downloadFail", { reason: downloadError })
                    : needsEngine
                      ? (setupMessage ?? t("installHelp", { size }))
                      : noBuiltin2b
                      ? t("chooseNano")
                      : engine === "python"
                        ? t("hfHelp", { size })
                        : t("onnxHelp", { size })
                }
                actionLabel={cached ? t("downloaded") : needsEngine ? t("install") : t("download")}
                disabled={cached || (!s?.ok && !needsEngine) || Boolean(noBuiltin2b)}
                onPress={() => {
                  setDownloadError(null);
                  if (!needsEngine) return setDownloading(values.model);
                  installFor.current = values.model;
                  setSetupMessage(null);
                  setSettingUp("download");
                }}
              />
            )}
          </SettingsCard>
        </SettingsSection>

        <SettingsSection title={t("engine")}>
          <SettingsCard>
            <SettingsSelect
              label={t("engine")}
              hint={t("engineHelp")}
              value={engine}
              options={ENGINE_OPTIONS}
              onValueChange={(next) => void save({ engine: next as Engine }).then(() => status.refetch())}
            />
            {settingUp === "reinstall" ? (
              <Setup
                engine={engine}
                force
                onDone={async ({ python, message }) => {
                  setSettingUp(null);
                  setSetupMessage(message);
                  if (python) await save({ python });
                  void status.refetch();
                }}
              />
            ) : needsEngine ? null : (
              <SettingsAction
                label={engine === "python" ? t("setupPy") : t("setupBuiltin")}
                hint={
                  setupMessage ??
                  (engine === "python"
                    ? t("pyHelp")
                    : t("reHelp"))
                }
                actionLabel={s?.ok ? t("reinstall") : t("setup")}
                onPress={() => {
                  setSetupMessage(null);
                  setSettingUp("reinstall");
                }}
              />
            )}
            {engine === "python" ? (
              <>
            <SettingsInput
              key={values.python}
              ref={pythonInput as never}
              label={t("pythonPath")}
              hint={t("pathHelp")}
              initialValue={values.python}
              placeholder="python"
              onChangeText={() => undefined}
            />
            <SettingsAction
              label={t("saveCheck")}
              actionLabel={t("check")}
              onPress={async () => {
                const python = pythonInput.current?.getText().trim() || "python";
                if (python !== values.python) await save({ python });
                await status.refetch();
              }}
            />
              </>
            ) : null}
            <SettingsRow
              label={t("status")}
              hint={
                status.isFetching
                  ? t("checking")
                  : !s
                    ? String(status.error ?? "")
                    : !s.ok
                      ? s.message
                      : `${engine === "python" ? `Python ${s.python}` : s.python}\n${s.cuda ? `GPU: ${s.gpu}` : engine === "python" ? t("noCuda") : t("cpuNano")}\n${t("microphone")}: ${s.microphone ?? t("noMic")}\n${t("memory")}: ${memoryText(t, s)}`
              }
              error={s && !s.ok ? t("notReady") : undefined}
            />
          </SettingsCard>
        </SettingsSection>

        <SettingsSection title={t("speech")}>
          <SettingsCard>
            {!mobile ? serverToggle : null}
            <SettingsSelect
              label={t("log")}
              hint={t("logHelp")}
              value={values.speechServerLog}
              options={LOG_OPTIONS}
              onValueChange={(speechServerLog) => void save({ speechServerLog: speechServerLog as typeof values.speechServerLog })}
            />
            <SettingsInput
              key={`port-${values.speechServerPort}`}
              ref={portInput as never}
              label={t("port")}
              hint={s?.speechServerError ? `${t("serverFail")}: ${s.speechServerError}` : portError ?? t("range")}
              error={s?.speechServerError ? t("notRunning") : portError ? t("invalid") : undefined}
              initialValue={String(values.speechServerPort)}
              placeholder="8791"
              onChangeText={() => setPortError(null)}
            />
            <SettingsAction
              label={t("savePort")}
              actionLabel={t("save")}
              onPress={async () => {
                const port = Number(portInput.current?.getText().trim());
                if (!Number.isInteger(port) || port < 1024 || port > 65535) return setPortError(t("number"));
                if (port !== values.speechServerPort) await save({ speechServerPort: port });
                await status.refetch();
              }}
            />
          </SettingsCard>
        </SettingsSection>

        {!mobile ? <SettingsSection title={t("plugins")}>
          <SettingsCard>
            <SettingsRow label={t("howTo")} hint={t("pluginsHelp")} />
            <SettingsRow label="Mira" hint={t("miraHelp")}><Text style={{ color: theme.colors.foregroundMuted }}>{t("always")}</Text></SettingsRow>
            {PLUGINS.map((plugin) => (
              <SettingsSwitch
                key={plugin.id}
                label={plugin.name}
                hint={t(plugin.hint)}
                value={fieldPlugins.includes(plugin.id)}
                onValueChange={(on) => void saveFields({ fieldPlugins: on ? [...fieldPlugins, plugin.id] : fieldPlugins.filter((id) => id !== plugin.id) })}
              />
            ))}
            <SettingsSwitch label={t("marked")} hint={t("markedHelp")} value={values.markedFields !== "off"} onValueChange={(on) => void saveFields({ markedFields: on ? "on" : "off" })} />
          </SettingsCard>
        </SettingsSection> : null}
        {!mobile ? phoneGuide : null}
        {!mobile ? <SettingsSection title={t("tryIt")}>
          <SettingsCard>
            <SettingsAction
              label={phase === "idle" ? t("speak") : phase === "listening" ? t("listen") : t("working")}
              actionLabel={phase === "idle" ? t("start") : t("stop")}
              disabled={phase === "loading" || phase === "finishing" || (phase === "idle" && !cached)}
              onPress={async () => {
                setPreviewError(null);
                if (phase !== "idle") return controller.stop();
                previewRef.current = "";
                setPreview("");
                try {
                  await controller.start(sink, owner);
                } catch (error) {
                  setPreviewError(error instanceof Error ? error.message : String(error));
                }
              }}
            />
            <SettingsRow label={t("result")} hint={preview || t("placeholder")} error={previewError ?? (phase === "idle" ? live.error : null) ?? undefined} />
            {phase !== "idle" && controller.isOwner(owner) ? <LivePanel state={live} theme={theme} /> : null}
          </SettingsCard>
        </SettingsSection> : null}
      </>
    );
  };
}
