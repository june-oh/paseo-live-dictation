import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { require } from "./test-loader.mjs";
const { SpeechServer } = require("../server/endpoint.ts");
const { messages } = require("../client/i18n.ts");
const { PluginTranslationRuntime } = await import("../node_modules/@getpaseo/plugin/dist/client/translations.js");

test("Paseo locale changes and English fallback", () => {
  const { en, ko } = messages.resources;
  assert.deepEqual(Object.keys(en).sort(), Object.keys(ko).sort());
  for (const [locale, catalog] of Object.entries(messages.resources)) {
    assert.deepEqual(Object.keys(catalog).sort(), Object.keys(en).sort(), locale);
    for (const key of Object.keys(en)) {
      assert.ok(catalog[key].trim());
      assert.deepEqual(catalog[key].match(/{{\w+}}/g), en[key].match(/{{\w+}}/g), key);
    }
  }
  let language = "ko-KR";
  const runtime = new PluginTranslationRuntime({ getLocale: () => language, subscribe: () => () => {} });
  assert.equal(runtime.t(messages, "language"), "받아쓰기 언어");
  assert.match(runtime.t(messages, "guide"), /기본 마이크/);
  assert.match(runtime.t(messages, "onnxHelp", {size:"4.5"}), /4\.5GB/);
  language = "ja-JP";
  assert.equal(runtime.t(messages, "language"), "音声入力の言語");
  language = "zh-CN";
  assert.equal(runtime.t(messages, "language"), "听写语言");
  language = "en-US";
  assert.equal(runtime.t(messages, "language"), "Language");
  language = "fr";
  assert.equal(runtime.t(messages, "language"), "Language");
  runtime.dispose();
});

test("loopback OpenAI mobile audio formats, errors and cleanup", async () => {
  const dir = mkdtempSync(join(tmpdir(), "live-audio-"));
  const previous = process.env.LIVE_DICTATION_HOME;
  process.env.LIVE_DICTATION_HOME = dir;
  let calls = 0;
  const server = new SpeechServer(async ({ path, model, language }) => {
    const bytes = readFileSync(path);
    assert.equal(bytes.toString("ascii", 0, 4), "RIFF");
    assert.equal(bytes.readUInt16LE(22), 1);
    assert.equal(bytes.readUInt32LE(24), 16000);
    assert.equal(model, "2b");
    assert.equal(language, "ko");
    calls++;
    return { text: "테스트" };
  }, async () => true);
  try {
    await server.set(0);
    const addr = server.server.address();
    assert.equal(addr.address, "127.0.0.1");
    const url = "http://127.0.0.1:" + addr.port + "/v1/audio/transcriptions";
    const post = (bytes, headers = {Authorization:"Bearer local"}) => {
      const form = new FormData();
      form.set("file", new Blob([bytes]), "recording.bin");
      form.set("model","2b");
      form.set("language","ko-KR");
      return fetch(url,{method:"POST",headers,body:form});
    };
    const cases = [
      ["wav", "-ar", "16000"], ["wav", "-c:a", "pcm_s24le", "-ac", "2"],
      ["wav", "-c:a", "pcm_mulaw", "-ar", "8000"], ["m4a"], ["mp4", "-c:a", "aac"],
      ["3gp", "-c:a", "aac"], ["aac"], ["mp3"], ["ogg", "-c:a", "libvorbis"],
      ["opus", "-c:a", "libopus"], ["webm", "-c:a", "libopus"], ["flac"],
      ["amr", "-ar", "8000", "-c:a", "libopencore_amrnb"], ["caf"], ["aiff"], ["wma"],
    ];
    for (const [ext, ...flags] of cases) {
      const path = join(dir,"sample."+ext);
      execFileSync("ffmpeg", ["-y","-loglevel","error","-f","lavfi","-i","sine=duration=0.6",...flags,path]);
      const response = await post(readFileSync(path));
      assert.equal(response.status,200, ext + (response.ok ? "" : await response.text()));
      assert.equal((await response.json()).text,"테스트");
    }
    assert.equal((await post("bad",{})).status,401);
    assert.equal((await post("bad",{Origin:"https://example.com"})).status,403);
    assert.equal((await post("bad")).status,400);
    assert.equal((await post("0000ftypbroken")).status,400);
    assert.deepEqual(readdirSync(join(dir,"paseo-live-dictation")),[]);
    assert.equal(calls,cases.length);
  } finally {
    await server.close();
    if (previous === undefined) delete process.env.LIVE_DICTATION_HOME;
    else process.env.LIVE_DICTATION_HOME = previous;
    rmSync(dir,{recursive:true,force:true});
  }
});

test("settings render the host URL and privacy notice on iOS and Android without the computer mic test", () => {
  const ts = require("typescript");
  const src = readFileSync(new URL("../client/settings-screen.tsx",import.meta.url),"utf8");
  const {outputText} = ts.transpileModule(src,{compilerOptions:{
    jsx:ts.JsxEmit.ReactJSX, module:ts.ModuleKind.CommonJS, target:ts.ScriptTarget.ES2022,
  }});
  const runtime = new PluginTranslationRuntime({getLocale:()=>"ko-KR",subscribe:()=>()=>{}});
  const t = (key,opts)=>runtime.t(messages,key,opts);
  const values={model:"2b",python:"python",speechServer:"on",speechServerLog:"on",speechServerPort:9888};
  const mocks = {
    react:{useRef:current=>({current}),useState:value=>[value,()=>{}],useSyncExternalStore:()=>({phase:"idle"})},
    "react-native":{Text:"Text"},
    "@getpaseo/plugin/client":{useSettings:()=>({status:"ready",values}),useRpc:()=>()=>{}},
    "@getpaseo/plugin/client/ui":new Proxy({},{get:(_,k)=>k}),
    "@tanstack/react-query":{useQuery:()=>({data:{ok:true,models:{"2b":true}}})},
    "./live-panel":{}, "./fields":{}, "../shared/plugins":require("../shared/plugins.ts"),
    "./i18n":{...require("../client/i18n.ts"),useMessages:()=>({t})},
  };
  const exports={};
  new Function("require","exports",outputText)(name=>mocks[name]??require(name),exports);
  const render = exports.createSettingsScreen({});
  for(const platform of ["ios","android","web"]) {
    const tree=render({theme:{colors:{}},layout:{platform}});
    const content=JSON.stringify(tree);
    assert.ok(content.includes("http://127.0.0.1:9888/v1"));
    assert.ok(content.includes(t("recordingNotice")));
    assert.equal(content.includes(t("tryIt")),platform==="web");
    assert.equal(content.split(t("endpoint")).length,2);
    if(platform!=="web")assert.equal(tree.props.children[0].props.title,t("phone"));
  }
  runtime.dispose();
});
