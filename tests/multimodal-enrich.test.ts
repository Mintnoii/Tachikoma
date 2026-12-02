import test from "node:test";
import assert from "node:assert/strict";
import {
  transcribeArchitectureImageWithLLM,
  enrichMarkdownImages,
  ARCHITECTURE_TRANSCRIBE_PROMPT,
} from "@tachikoma/core";

test("Tachikoma Multimodal Vision Transcription & Enrichment Tests", async (suite) => {
  await suite.test("transcribeArchitectureImageWithLLM returns empty for empty input", async () => {
    const result = await transcribeArchitectureImageWithLLM("");
    assert.equal(result, "");
  });

  await suite.test("transcribeArchitectureImageWithLLM calls customFetcher with expected payload", async () => {
    let capturedBody: any = null;
    const mockFetcher: typeof fetch = async (url, init) => {
      capturedBody = JSON.parse(init?.body as string);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [
            {
              message: {
                content: "```mermaid\nflowchart TD\nA --> B\n```",
              },
            },
          ],
        }),
      } as Response;
    };

    const dummyBase64 = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const result = await transcribeArchitectureImageWithLLM(dummyBase64, {
      baseUrl: "http://mock-gw:3425/v1",
      apiKey: "test-key",
      model: "test-vision-model",
      customFetcher: mockFetcher,
    });

    assert.ok(result.includes("flowchart TD"));
    assert.equal(capturedBody.model, "test-vision-model");
    assert.equal(capturedBody.messages[0].content[0].text, ARCHITECTURE_TRANSCRIBE_PROMPT);
    assert.equal(capturedBody.messages[0].content[1].image_url.url, dummyBase64);
  });

  await suite.test("enrichMarkdownImages returns untouched markdown if no images exist", async () => {
    const md = "# 标题\n\n纯文本内容，无图片。";
    const result = await enrichMarkdownImages(md);
    assert.equal(result.enrichedMarkdown, md);
    assert.equal(result.transcribedCount, 0);
    assert.equal(result.skippedCount, 0);
  });

  await suite.test("enrichMarkdownImages skips small images below minImageSizeBytes", async () => {
    const md = "# 文档\n\n![小图标](https://example.com/icon.png)";
    const mockDownloader = async (_url: string) => ({
      buffer: Buffer.alloc(100), // 100 bytes < 1024 bytes default
      mimeType: "image/png",
    });

    const result = await enrichMarkdownImages(md, {
      customImageDownloader: mockDownloader,
    });

    assert.equal(result.transcribedCount, 0);
    assert.equal(result.skippedCount, 1);
    assert.ok(result.details[0].reason?.includes("体积过小"));
    assert.equal(result.enrichedMarkdown, md); // 未被修改
  });

  await suite.test("enrichMarkdownImages successfully transcribes and replaces images in-place", async () => {
    const md = `## 架构剖析\n\n以下是系统交互架构：\n\n![系统拓扑图](https://example.com/arch.png)\n\n后续分析内容。`;

    const mockDownloader = async (_url: string) => ({
      buffer: Buffer.alloc(4096, 1),
      mimeType: "image/png",
    });

    const mockFetcher: typeof fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        choices: [
          {
            message: {
              content: "```mermaid\ngraph LR\nClient --> Gateway\n```",
            },
          },
        ],
      }),
    } as Response);

    const progressLogs: string[] = [];
    const result = await enrichMarkdownImages(md, {
      customImageDownloader: mockDownloader,
      customFetcher: mockFetcher,
      onProgress: (idx, total, url, status) => {
        progressLogs.push(`${idx}/${total}: ${status}`);
      },
    });

    assert.equal(result.transcribedCount, 1);
    assert.equal(result.skippedCount, 0);
    assert.equal(result.failedCount, 0);
    assert.ok(result.enrichedMarkdown.includes("```mermaid\ngraph LR\nClient --> Gateway\n```"));
    assert.ok(result.enrichedMarkdown.includes("*(图解视觉转写: 系统拓扑图)*"));
    assert.ok(!result.enrichedMarkdown.includes("![系统拓扑图](https://example.com/arch.png)"));
    assert.equal(progressLogs.length, 1);
    assert.equal(progressLogs[0], "1/1: transcribed");
  });

  await suite.test("enrichMarkdownImages respects maxImages threshold", async () => {
    const md = `
![图1](https://example.com/1.png)
![图2](https://example.com/2.png)
![图3](https://example.com/3.png)
`;
    let processed = 0;
    const mockDownloader = async () => {
      processed++;
      return { buffer: Buffer.alloc(2048), mimeType: "image/png" };
    };
    const mockFetcher: typeof fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ message: { content: "```typescript\nconst a = 1;\n```" } }],
      }),
    } as Response);

    const result = await enrichMarkdownImages(md, {
      maxImages: 2,
      customImageDownloader: mockDownloader,
      customFetcher: mockFetcher,
    });

    assert.equal(processed, 2);
    assert.equal(result.transcribedCount, 2);
    // 图3没有被处理，保留原样
    assert.ok(result.enrichedMarkdown.includes("![图3](https://example.com/3.png)"));
  });
});
