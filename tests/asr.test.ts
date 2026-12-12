import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { writeFileSync, unlinkSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "pathe";
import { createAudioTranscriber } from "@tachikoma/douyin-sync";

describe("Tachikoma ASR Client Tests", () => {
  it("gracefully falls back to undefined when ASR server is unreachable", async () => {
    const testFile = resolve("./tests/sandbox/mock-unreachable-audio.mp4");
    mkdirSync(dirname(testFile), { recursive: true });
    try {
      writeFileSync(testFile, "mock audio binary content");
      const transcriber = createAudioTranscriber({
        baseUrl: "http://127.0.0.1:59999/v1", // 不存在的本地端口
        timeoutMs: 500,
        wakeTimeoutMs: 200,
        wakePollIntervalMs: 50,
        customTranscoder: async (buffer: Buffer) => buffer,
      });

      const result = await transcriber(testFile);
      assert.strictEqual(result, undefined, "unreachable server should return undefined without throwing");

      const emptyResult = await transcriber("");
      assert.strictEqual(emptyResult, undefined, "empty source should return undefined");
    } finally {
      try {
        unlinkSync(testFile);
      } catch {
        // ignore
      }
    }
  });

  it("successfully posts audio to OpenAI Audio API compliant server and returns transcript", async () => {
    // 建立一个 Mock HTTP Server 响应标准的 OpenAI Audio API
    let receivedAuth = "";
    let receivedMethod = "";
    let receivedUrl = "";

    const server = createServer(async (req, res) => {
      receivedAuth = req.headers.authorization ?? "";
      receivedMethod = req.method ?? "";
      receivedUrl = req.url ?? "";

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ text: "这是 Mock ASR 转录得到的中文视频文稿内容。" }));
    });

    await new Promise<void>((resolvePromise) => {
      server.listen(0, "127.0.0.1", () => resolvePromise());
    });

    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const testFile = resolve("./tests/sandbox/mock-audio.mp4");
    mkdirSync(dirname(testFile), { recursive: true });

    try {
      writeFileSync(testFile, "mock audio binary content");

      const transcriber = createAudioTranscriber({
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: "test-token-key",
        customTranscoder: async (buffer: Buffer) => buffer,
      });

      const transcript = await transcriber(testFile);

      assert.strictEqual(transcript, "这是 Mock ASR 转录得到的中文视频文稿内容。");
      assert.strictEqual(receivedMethod, "POST");
      assert.strictEqual(receivedUrl, "/v1/audio/transcriptions");
      assert.strictEqual(receivedAuth, "Bearer test-token-key");
    } finally {
      server.close();
      try {
        unlinkSync(testFile);
      } catch {
        // ignore
      }
    }
  });

  it("polls local ASR /health until ready before sending transcription request", async () => {
    const testFile = resolve("./tests/sandbox/mock-wake-ready-audio.mp4");
    mkdirSync(dirname(testFile), { recursive: true });
    writeFileSync(testFile, "mock audio binary content");

    let healthProbes = 0;
    let transcribeCalls = 0;
    const callOrder: string[] = [];

    try {
      const transcriber = createAudioTranscriber({
        baseUrl: "http://127.0.0.1:18080/v1",
        wakeTimeoutMs: 2000,
        wakePollIntervalMs: 20,
        customTranscoder: async (buffer: Buffer) => buffer,
        customFetcher: async (url) => {
          const target = url.toString();
          if (target === "http://127.0.0.1:18080/health") {
            healthProbes += 1;
            callOrder.push(`health#${healthProbes}`);
            if (healthProbes === 1) {
              throw new Error("fetch failed");
            }
            if (healthProbes === 2) {
              return new Response("loading model", { status: 503 });
            }
            return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
          }
          if (target === "http://127.0.0.1:18080/v1/audio/transcriptions") {
            transcribeCalls += 1;
            callOrder.push(`transcribe#${transcribeCalls}`);
            return new Response(JSON.stringify({ text: "唤醒探活就绪后转录成功" }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }
          throw new Error(`Unexpected URL: ${target}`);
        },
      });

      const result = await transcriber(testFile);
      assert.strictEqual(result, "唤醒探活就绪后转录成功");
      assert.strictEqual(healthProbes, 3);
      assert.strictEqual(transcribeCalls, 1);
      assert.deepStrictEqual(callOrder, ["health#1", "health#2", "health#3", "transcribe#1"]);
    } finally {
      try {
        unlinkSync(testFile);
      } catch {
        // ignore
      }
    }
  });

  it("degrades smoothly and logs wake timeout when local ASR /health never becomes ready", async () => {
    const testFile = resolve("./tests/sandbox/mock-wake-timeout-audio.mp4");
    mkdirSync(dirname(testFile), { recursive: true });
    writeFileSync(testFile, "mock audio binary content");

    let healthProbes = 0;
    let transcribeCalls = 0;
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map((item) => String(item)).join(" "));
    };

    try {
      const transcriber = createAudioTranscriber({
        baseUrl: "http://127.0.0.1:18081/v1",
        wakeTimeoutMs: 120,
        wakePollIntervalMs: 25,
        customTranscoder: async (buffer: Buffer) => buffer,
        customFetcher: async (url) => {
          const target = url.toString();
          if (target === "http://127.0.0.1:18081/health") {
            healthProbes += 1;
            throw new Error("fetch failed");
          }
          transcribeCalls += 1;
          return new Response(JSON.stringify({ text: "should not reach" }), { status: 200 });
        },
      });

      const result = await transcriber(testFile);
      assert.strictEqual(result, undefined);
      assert.ok(healthProbes >= 2, `expected multiple /health probes, got ${healthProbes}`);
      assert.strictEqual(transcribeCalls, 0, "should not send transcription request after wake timeout");
      assert.ok(
        warnings.some((msg) => msg.includes("唤醒超时")),
        `expected wake timeout warning log, got: ${JSON.stringify(warnings)}`
      );
    } finally {
      console.warn = originalWarn;
      try {
        unlinkSync(testFile);
      } catch {
        // ignore
      }
    }
  });

  it("skips /health probe for remote OpenAI-compatible endpoints", async () => {
    const testFile = resolve("./tests/sandbox/mock-remote-audio.mp4");
    mkdirSync(dirname(testFile), { recursive: true });
    writeFileSync(testFile, "mock audio binary content");

    const requestedUrls: string[] = [];

    try {
      const transcriber = createAudioTranscriber({
        baseUrl: "https://api.example.com/v1",
        apiKey: "remote-key",
        customTranscoder: async (buffer: Buffer) => buffer,
        customFetcher: async (url) => {
          const target = url.toString();
          requestedUrls.push(target);
          return new Response(JSON.stringify({ text: "远端端点直连成功" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        },
      });

      const result = await transcriber(testFile);
      assert.strictEqual(result, "远端端点直连成功");
      assert.deepStrictEqual(requestedUrls, ["https://api.example.com/v1/audio/transcriptions"]);
    } finally {
      try {
        unlinkSync(testFile);
      } catch {
        // ignore
      }
    }
  });
});

