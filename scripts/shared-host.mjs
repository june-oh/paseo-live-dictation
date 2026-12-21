// Local integration harness for the real WorkerHost, using the plugin's TypeScript dependency.
// Send JSON lines on stdin. Model loading requires an explicit warm/start/transcribe command.
import { createInterface } from "node:readline";
import { require } from "./test-loader.mjs";
const onnx = require("../server/onnx.ts");
if (process.env.LIVE_DICTATION_WORKER) onnx.onnxWorkerPath = () => process.env.LIVE_DICTATION_WORKER;
const { WorkerHost } = require("../server/worker-host.ts");
const host = new WorkerHost();
const engine = { kind: "builtin" };
const emit = (event) => console.log(JSON.stringify(event));
async function handle(line) {
  let id;
  try {
    const { cmd, ...args } = JSON.parse(line);
    id = args.id;
    switch (cmd) {
      case "status":
        return emit(await host.status(engine));
      case "warm":
        host.warm(engine, args.models);
        break;
      case "unload":
        host.unloadAfter(args.ms);
        break;
      case "device":
        host.setDevice(args.device);
        break;
      case "start":
        if (args.source !== "file" || !args.path) throw Error("Test files only");
        return host.listen(engine, args, (e) => emit({ id, ...e }));
      case "stop":
      case "cancel":
        return emit({ type: cmd, id, accepted: host.stop(id, cmd === "cancel") });
      case "transcribe":
        try {
          return emit({ type: "transcript", id, ...(await host.transcribe(engine, args, args.timeoutMs)) });
        } catch (err) {
          return emit({ type: "transcript", id, error: String(err) });
        }
      case "dispose":
        host.dispose();
        break;
      case "running":
        break;
      default:
        throw Error("Unknown test command");
    }
    emit({ type: cmd, running: host.running });
  } catch (err) {
    emit({ type: "error", id, message: String(err) });
  }
}
createInterface({ input: process.stdin })
  .on("line", handle)
  .on("close", () => host.dispose());
