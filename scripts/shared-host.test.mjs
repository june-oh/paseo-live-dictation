// node --test scripts/shared-host.test.mjs (no model, microphone or installed bridge needed)
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const fixture = `
import { createInterface } from "node:readline";
const emit = e => console.log(JSON.stringify(e));
let loaded = [];
createInterface({ input:process.stdin }).on("line", line => {
  const { cmd,id,model,path,models } = JSON.parse(line);
  if (cmd === "warm") loaded = models;
  if (cmd === "status") emit({type:"status",loaded,pid:process.pid,device:process.env.LIVE_DICTATION_DEVICE,
    bridge:import.meta.url.endsWith("bridge.mjs"),worker:process.env.LIVE_DICTATION_WORKER});
  if (cmd === "start") {
    if (path === "crash") process.exit(43);
    emit({type:"started",id,model});
    emit({type:"text",id:"unrelated",text:"wrong"});
    emit({type:"preview",id,text:"미리보기"});
  }
  if (cmd === "stop" || cmd === "cancel") {
    if (cmd === "stop") emit({type:"text",id,text:"완료"});
    emit({type:"stopped",id});
  }
  if (cmd === "transcribe") {
    if (path === "crash") process.exit(44);
    setTimeout(() => emit({type:"transcript",id,text:path}),150);
  }
});
`;

test(
  "WorkerHost leases, event isolation, shutdown, crash recovery and standalone fallback",
  { timeout: 20000, skip: process.platform !== "win32" },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), "paseo host "));
    const dir = join(root, "paseo-live-dictation");
    mkdirSync(dir);
    const worker = join(root, "worker.mjs");
    const bridge = join(root, "bridge.mjs");
    for (const path of [worker, bridge]) writeFileSync(path, fixture);
    writeFileSync(join(dir, "bridge.path"), bridge);
    const env = { ...process.env, LIVE_DICTATION_HOME: root, LIVE_DICTATION_WORKER: worker };
    delete env.LIVE_DICTATION_BRIDGE;
    const child = spawn(process.execPath, [fileURLToPath(new URL("./shared-host.mjs", import.meta.url))], {
      env,
      windowsHide: true,
      stdio: ["pipe", "pipe", "inherit"],
    });
    const closed = once(child, "close");
    t.after(async () => {
      child.stdin.end();
      await Promise.race([closed, delay(1000, undefined, { ref: false })]);
      if (child.exitCode === null) child.kill();
      rmSync(root, { recursive: true, force: true });
    });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const send = (cmd, args = {}) => child.stdin.write(JSON.stringify({ cmd, ...args }) + "\n");
    async function next(type) {
      const e = JSON.parse((await lines.next()).value);
      assert.equal(e.type, type, JSON.stringify(e));
      return e;
    }
    async function call(cmd, args = {}) {
      send(cmd, args);
      return next(cmd);
    }
    const first = await call("status");
    assert.ok(first.bridge);
    assert.equal(first.worker, worker);
    await call("warm", { models: ["nano", "2b"] });
    assert.deepEqual((await call("status")).loaded, ["nano", "2b"]);
    const stream = { id: "s", model: "2b", source: "file", path: "sample" };
    send("start", stream);
    assert.equal((await next("started")).model, "2b");
    assert.equal((await next("preview")).text, "미리보기");
    await call("unload", { ms: 60 });
    await delay(120);
    assert.equal((await call("status")).pid, first.pid);
    await call("stop", { id: "s" });
    assert.equal((await next("text")).text, "완료");
    await next("stopped");
    await delay(150);
    assert.equal((await call("running")).running, false);
    await call("unload", { ms: null });
    assert.notEqual((await call("status")).pid, first.pid);
    send("start", { ...stream, model: "nano" });
    assert.equal((await next("started")).model, "nano");
    await next("preview");
    await call("cancel", { id: "s" });
    await next("stopped");
    send("start", { ...stream, path: "crash" });
    await next("error");
    await next("stopped");
    assert.equal((await call("running")).running, false);
    send("transcribe", { ...stream, path: "crash" });
    assert.match((await next("transcript")).error, /exited/);
    send("transcribe", { ...stream, path: "첫번째" });
    await delay(40);
    await call("device", { device: "cpu" });
    assert.equal((await next("transcript")).text, "첫번째");
    assert.equal((await call("status")).device, "cpu");
    await call("dispose");
    rmSync(bridge);
    assert.equal((await call("status")).bridge, false);
    await call("dispose");
    // A relay can inherit the bridge's stderr and outlive the Paseo client.
    writeFileSync(bridge, `
      import { spawn } from "node:child_process";
      spawn(process.execPath, ["-e", "setTimeout(()=>{},4500)"], {
        windowsHide:true, stdio:["ignore","ignore","inherit"]
      }).unref();
    ` + fixture);
    assert.equal((await call("status")).bridge, true);
    child.stdin.end();
    assert.deepEqual(await Promise.race([closed, delay(2000, "late", {ref:false})]), [0,null]);
  },
);

test(
  "Paseo RPCs deliver only this composer's events and preserve final text",
  { timeout: 15000, skip: process.platform !== "win32" },
  async (t) => {
    const { require } = await import("./test-loader.mjs");
    const root = mkdtempSync(join(tmpdir(), "paseo rpc "));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const bridge = join(root, "bridge.mjs");
    writeFileSync(bridge, fixture.replace('type:"status",', 'type:"status",package:true,'));
    const previous = { ...process.env };
    process.env.LIVE_DICTATION_BRIDGE = bridge;
    process.env.LIVE_DICTATION_HOME = root;
    t.after(() => {
      for (const k of ["LIVE_DICTATION_HOME", "LIVE_DICTATION_BRIDGE"]) {
        if (previous[k] === undefined) delete process.env[k];
        else process.env[k] = previous[k];
      }
    });
    const onnx = require("../server/onnx.ts");
    t.mock.method(onnx, "onnxRuntimeReady", () => true);
    t.mock.method(onnx, "onnxModelReady", () => true);
    // Guard against opening a real microphone even if bridge resolution regresses.
    t.mock.method(onnx, "onnxWorkerPath", () => join(root, "not-a-real-worker.mjs"));
    const api = require("../shared/dictation.ts");
    const contribute = require("../index.server.ts").default;
    const values = api.dictationSettings.schema.parse({ model: "2b", language: "ko" });
    const handlers = new Map();
    const dispose = contribute({
      registerSettings: () => ({ read: async () => ({ status: "ready", values }), subscribe: () => () => {} }),
      handle: (rpc, cb) => handlers.set(rpc, cb),
    });
    try {
      await handlers.get(api.warmRpc)();
      assert.deepEqual((await handlers.get(api.statusRpc)()).loaded, ["nano", "2b"]);
      for (const model of ["2b", "nano"]) {
        values.model = model;
        const events = [];
        const id = "composer-" + model;
        await handlers.get(api.listenSubscription)(
          { id },
          {
            signal: new AbortController().signal,
            push: async (event) => {
              events.push(api.listenSubscription.event.parse(event));
              if (event.type === "preview") assert.equal(handlers.get(api.stopRpc)({ id }).ok, true);
            },
          },
        );
        assert.deepEqual(events, [
          { type: "started", model },
          { type: "preview", text: "미리보기" },
          { type: "text", text: "완료" },
        ]);
      }
    } finally {
      dispose();
    }
  },
);

// Opt in with LIVE_DICTATION_BRIDGE. The unique worker and model paths isolate this
// broker from production. Only the fixture can receive these synthetic commands.
test(
  "Native broker: same id, busy reply, disconnect, idle exit and reconnect",
  { timeout: 30000, skip: process.platform !== "win32" || !process.env.LIVE_DICTATION_BRIDGE },
  async (t) => {
    const { require } = await import("./test-loader.mjs");
    const root = mkdtempSync(join(tmpdir(), "paseo broker "));
    const saved = process.env.LIVE_DICTATION_HOME;
    process.env.LIVE_DICTATION_HOME = root;
    const worker = join(root, "test-worker.mjs");
    writeFileSync(worker, fixture);
    t.mock.method(require("../server/onnx.ts"), "onnxWorkerPath", () => worker);
    const { WorkerHost } = require("../server/worker-host.ts");
    const a = new WorkerHost(),
      b = new WorkerHost();
    t.signal.addEventListener(
      "abort",
      () => {
        a.dispose();
        b.dispose();
      },
      { once: true },
    );
    const engine = { kind: "builtin" };
    const stream = { id: "same", model: "2b", language: "ko", source: "file", path: "sample" };
    try {
      const [left, right] = await Promise.all([a.status(engine), b.status(engine)]);
      assert.ok(left.workerPid, JSON.stringify(left));
      assert.equal(left.workerPid, right.workerPid);
      assert.equal(left.brokerPid, right.brokerPid);
      t.diagnostic("Both clients connected to one worker");
      a.warm(engine, ["2b"]);
      assert.deepEqual((await a.status(engine)).loaded, ["2b"]);
      assert.deepEqual((await b.status(engine)).loaded, ["2b"]);
      const first = [],
        second = [];
      let finish;
      const stopped = new Promise((resolve) => {
        finish = resolve;
      });
      await new Promise((resolve) =>
        a.listen(engine, stream, (e) => {
          first.push(e.type);
          if (e.type === "preview") resolve();
          if (e.type === "stopped") finish();
        }),
      );
      await new Promise((resolve) =>
        b.listen(engine, stream, (e) => {
          second.push(e.type);
          if (e.type === "stopped") resolve();
        }),
      );
      assert.deepEqual(second, ["error", "stopped"]);
      assert.equal(b.stop(stream.id, true), false);
      await assert.rejects(b.transcribe(engine, stream));
      a.stop(stream.id);
      await stopped;
      assert.deepEqual(first, ["started", "preview", "text", "stopped"]);
      a.dispose();
      await delay(3500);
      assert.equal((await b.status(engine)).workerPid, left.workerPid);
      assert.equal((await b.transcribe(engine, stream)).text, "sample");
      await assert.rejects(b.transcribe(engine, { ...stream, path: "crash" }));
      const after = await b.status(engine);
      assert.ok(after.workerPid, JSON.stringify(after));
      assert.notEqual(after.workerPid, left.workerPid);
      b.unloadAfter(80);
      await delay(4000);
      assert.equal(b.running, false);
      assert.throws(() => process.kill(after.workerPid, 0), { code: "ESRCH" });
      const next = await a.status(engine);
      assert.ok(next.workerPid);
      assert.notEqual(next.workerPid, after.workerPid);
    } finally {
      a.dispose();
      b.dispose();
      if (saved === undefined) delete process.env.LIVE_DICTATION_HOME;
      else process.env.LIVE_DICTATION_HOME = saved;
      await delay(3500);
      rmSync(root, { recursive: true, force: true });
    }
  },
);
