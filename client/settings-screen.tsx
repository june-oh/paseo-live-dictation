import { useRpc, useSettings, useSubscription, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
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
import type { DictationController } from "./controller";
import { LivePanel } from "./live-panel";

const MODEL_OPTIONS = MODELS.map((value) => ({ value, label: `${MODEL_LABELS[value].label}: ${MODEL_LABELS[value].description}` }));

const ENGINE_OPTIONS = [
  { value: "builtin", label: "Built-in: ONNX Runtime inside Paseo, no Python needed" },
  { value: "python", label: "Python: PyTorch, for CUDA GPUs and your own environment" },
];

/** Download size in GB for a model on this engine and device. */
function downloadSize(engine: Engine, model: "nano" | "2b", gpu: boolean): string {
  if (engine === "python") return model === "nano" ? "0.9" : "4.3";
  if (model === "2b") return "4.5";
  return gpu ? "1.0" : "2.1";
}
const LATENCY_OPTIONS = [
  { value: "low", label: "Low: words appear sooner" },
  { value: "balanced", label: "Balanced" },
  { value: "accurate", label: "Accurate: waits longer, fewer errors" },
];

const DEVICE_OPTIONS = [
  { value: "auto", label: "Auto: the GPU when there is one" },
  { value: "cpu", label: "CPU: for Macs and small GPUs. Words come a phrase at a time, about 1.5 s later" },
];

const SPEECH_SERVER_OPTIONS = [
  { value: "off", label: "Off" },
  { value: "on", label: "On: listen on 127.0.0.1" },
];

const LOG_OPTIONS = [
  { value: "off", label: "Off" },
  { value: "on", label: "On: keep the text in a local file" },
];

const UNLOAD_OPTIONS = [
  { value: "10", label: "After 10 minutes unused" },
  { value: "20", label: "After 20 minutes unused" },
  { value: "60", label: "After 1 hour unused" },
  { value: "never", label: "Never: keep it loaded until Paseo closes" },
];

function gb(bytes: number | null | undefined): string | null {
  return typeof bytes === "number" ? `${(bytes / 1e9).toFixed(1)} GB` : null;
}

function memoryText(s: { device?: string | null; loaded?: string[]; gpuBytes?: number | null; ramBytes?: number | null }): string {
  const loaded = (s.loaded ?? []).map((m) => MODEL_LABELS[m as keyof typeof MODEL_LABELS]?.short ?? m);
  if (loaded.length === 0) return "No model in memory. The next press loads one.";
  const parts = [gb(s.gpuBytes) && `${gb(s.gpuBytes)} GPU memory`, gb(s.ramBytes) && `${gb(s.ramBytes)} RAM`].filter(Boolean);
  const where = s.device === "cpu" ? " on the CPU" : "";
  return `${loaded.join(" and ")} loaded${where}${parts.length ? `, using ${parts.join(" and ")}` : ""}.`;
}

function Download({ model, onDone }: { model: "nano" | "2b"; onDone: (error: string | null) => void }) {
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
  return <SettingsRow label="Download" hint={message ?? "Downloading from Hugging Face…"} />;
}

function Setup({ engine, force, onDone }: { engine: Engine; force?: boolean; onDone: (result: { ok: boolean; python?: string; message: string }) => void }) {
  const [line, setLine] = useState("Starting…");
  const state = useSubscription(setupSubscription, { force }, (event) => {
    if (event.type === "log") setLine(event.line);
    else if (event.type === "done") onDone({ ok: true, python: event.python, message: engine === "python" ? "Python is set up." : "The built-in engine is set up." });
    else onDone({ ok: false, message: event.message });
  });
  // The connection dropped before an answer: say so instead of staying on the last log line.
  const failed = state.status === "error" ? state.error.message : null;
  useEffect(() => {
    if (failed) onDone({ ok: false, message: `Setup stopped: ${failed}` });
  }, [failed]);
  return <SettingsRow label={engine === "python" ? "Setting up Python" : "Setting up the built-in engine"} hint={line} />;
}

export function createSettingsScreen(controller: DictationController) {
  return function SettingsScreen({ theme }: PluginSurfaceProps) {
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
      return <Text style={{ color: theme.colors.foreground }}>{settings.status === "loading" ? "Loading…" : "error" in settings ? settings.error : ""}</Text>;
    }
    const values = settings.values;
    const save = (patch: Partial<typeof values>) => settings.save({ ...values, ...patch }, settings.revision);
    const s = status.data;
    const cached = s?.models?.[values.model] === true;
    const engine = resolveEngine(values);
    const gpu = values.device !== "cpu" && (s?.cuda ?? true);
    const size = downloadSize(engine, values.model, gpu);
    const noBuiltin2b = engine === "builtin" && values.model === "2b" && s !== undefined && s.cuda === false;
    // The built-in engine installs on the first download, so the user only presses one button.
    const needsEngine = engine === "builtin" && s?.engineReady === false;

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
        <SettingsSection title="Speech model">
          <SettingsCard>
            <SettingsSelect label="Model" value={values.model} options={MODEL_OPTIONS} onValueChange={(model) => void save({ model: model as "nano" | "2b" })} />
            <SettingsSelect label="Language" value={values.language} options={LANGUAGES.map((l) => ({ ...l }))} onValueChange={(language) => void save({ language })} />
            <SettingsSelect label="Latency" value={values.latency} options={LATENCY_OPTIONS} onValueChange={(latency) => void save({ latency: latency as typeof values.latency })} />
            <SettingsSelect
              label="Run on"
              hint="Accuracy is the same on the CPU. Use Nano there: 2B falls behind while you speak."
              value={values.device}
              options={DEVICE_OPTIONS}
              onValueChange={(device) => void save({ device: device as typeof values.device }).then(() => status.refetch())}
            />
            <SettingsSelect
              label="Free memory"
              hint="Unloads the model when you have not dictated for this long. The next press loads it again, which takes a few seconds."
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
                label={cached ? "Model files are on this computer" : noBuiltin2b ? "2B needs a GPU with the built-in engine" : "Model files are not downloaded"}
                hint={
                  cached
                    ? undefined
                    : downloadError
                      ? `The download failed: ${downloadError} Press Download to try again; files already checked are kept.`
                    : needsEngine
                      ? (setupMessage ?? `Downloads ONNX Runtime from npm (about 115 MB, then trimmed to this computer's files) and the ONNX model files from Hugging Face (${size} GB) into the plugin's cache folder. Every file is pinned and checked. Nothing downloads until you press this.`)
                      : noBuiltin2b
                      ? "On the CPU, choose Nano, or use the Python engine."
                      : engine === "python"
                        ? `Downloads the pinned model revision from Hugging Face (CohereLabs, Apache-2.0) into the Hugging Face cache, ${size} GB. Nothing downloads until you press this.`
                        : `Downloads ONNX files converted from Cohere Transcribe 2 (Apache-2.0) from one pinned Hugging Face revision, ${size} GB, and checks every file's SHA-256. Nothing downloads until you press this.`
                }
                actionLabel={cached ? "Downloaded" : needsEngine ? "Set up and download" : "Download"}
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

        <SettingsSection title="Engine">
          <SettingsCard>
            <SettingsSelect
              label="Engine"
              hint="Both give the same words. Built-in needs no Python and uses any GPU on Windows through DirectML. Python needs an NVIDIA GPU for speed."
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
                label={engine === "python" ? "Set up Python for me" : "Reinstall the built-in engine"}
                hint={
                  setupMessage ??
                  (engine === "python"
                    ? "Creates a Python environment in the plugin's cache folder and installs PyTorch, transcribe2-streaming and sounddevice. Uses uv, and downloads a pinned uv from GitHub if you do not have it. About 3 GB with an NVIDIA GPU. Nothing installs until you press this."
                    : "Downloads ONNX Runtime and a microphone library (pvrecorder) from npm again, into the plugin's cache folder. Each package is pinned and checked against its npm integrity hash, and no install scripts run.")
                }
                actionLabel={s?.ok ? "Reinstall" : "Set up"}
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
              label="Python executable"
              hint="Filled in by Set up. Or enter your own Python 3.11+ environment with transcribe2-streaming and sounddevice. See the README."
              initialValue={values.python}
              placeholder="python"
              onChangeText={() => undefined}
            />
            <SettingsAction
              label="Save and check"
              actionLabel="Check"
              onPress={async () => {
                const python = pythonInput.current?.getText().trim() || "python";
                if (python !== values.python) await save({ python });
                await status.refetch();
              }}
            />
              </>
            ) : null}
            <SettingsRow
              label="Status"
              hint={
                status.isFetching
                  ? "Checking…"
                  : !s
                    ? String(status.error ?? "")
                    : !s.ok
                      ? s.message
                      : `${engine === "python" ? `Python ${s.python}` : s.python}\n${s.cuda ? `GPU: ${s.gpu}` : engine === "python" ? "No CUDA GPU: use Nano" : "CPU: use Nano"}\nMicrophone: ${s.microphone ?? "none found"}\nIn memory: ${memoryText(s)}`
              }
              error={s && !s.ok ? "Not ready" : undefined}
            />
          </SettingsCard>
        </SettingsSection>

        <SettingsSection title="Speech server">
          <SettingsCard>
            <SettingsSelect
              label="OpenAI-compatible endpoint"
              hint={`Transcribes recordings sent to http://127.0.0.1:${values.speechServerPort}/v1/audio/transcriptions with the model and language above. Only this computer can reach it. To use it for Paseo's own dictation, including the phone app, set the dictation provider to OpenAI with this base URL: http://127.0.0.1:${values.speechServerPort}/v1. Any API key works. The model field can be nano or 2b.`}
              value={values.speechServer}
              options={SPEECH_SERVER_OPTIONS}
              onValueChange={(speechServer) => void save({ speechServer: speechServer as typeof values.speechServer }).then(() => status.refetch())}
            />
            <SettingsSelect
              label="Log transcripts"
              hint="Keeps the time, model, length and text of each request in speech-server.log, and the received audio (the newest 200) in speech-server-audio, both in the plugin's cache folder (~/.cache/paseo-live-dictation). Nothing leaves this computer. The daemon log gets only the length and timing."
              value={values.speechServerLog}
              options={LOG_OPTIONS}
              onValueChange={(speechServerLog) => void save({ speechServerLog: speechServerLog as typeof values.speechServerLog })}
            />
            <SettingsInput
              key={`port-${values.speechServerPort}`}
              ref={portInput as never}
              label="Port"
              hint={s?.speechServerError ? `Could not start: ${s.speechServerError}` : portError ?? "A number from 1024 to 65535."}
              error={s?.speechServerError ? "Not running" : portError ? "Invalid port" : undefined}
              initialValue={String(values.speechServerPort)}
              placeholder="8791"
              onChangeText={() => setPortError(null)}
            />
            <SettingsAction
              label="Save port"
              actionLabel="Save"
              onPress={async () => {
                const port = Number(portInput.current?.getText().trim());
                if (!Number.isInteger(port) || port < 1024 || port > 65535) return setPortError("Enter a whole number from 1024 to 65535.");
                if (port !== values.speechServerPort) await save({ speechServerPort: port });
                await status.refetch();
              }}
            />
          </SettingsCard>
        </SettingsSection>

        <SettingsSection title="Try it">
          <SettingsCard>
            <SettingsAction
              label={phase === "idle" ? "Speak into this computer's microphone" : phase === "listening" ? "Listening" : "Working…"}
              actionLabel={phase === "idle" ? "Start" : "Stop"}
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
            <SettingsRow label="Transcript" hint={preview || "Text appears here while you speak."} error={previewError ?? (phase === "idle" ? live.error : null) ?? undefined} />
            {phase !== "idle" && controller.isOwner(owner) ? <LivePanel state={live} theme={theme} /> : null}
          </SettingsCard>
        </SettingsSection>
      </>
    );
  };
}
