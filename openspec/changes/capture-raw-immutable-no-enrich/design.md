# Design: `capture-raw-immutable-no-enrich`

## 1. `apps/web-clipper/src/types.ts` 与 `pipeline.ts`
- `WebClipperOptions` 保留 `enrichImages?: boolean`（默认 `false`），新增可选 `enrichOptions?: EnrichImagesOptions` 以便调用方或测试注入多模态参数。
- `clipUrl(url, options)` 链路：
  1. `persistIngestionResult(result, options.outputDir, "articles")` 始终写入未加工的 `purified.content`（含原始图片链接）。
  2. 仅当 `options.enrichImages === true` 时，调用 `enrichMarkdownImages(purified.content, options.enrichOptions)`，并将结果以 `enrichResult` 字段挂在返回值 `{ result, filePath, sha256, enrichResult }` 上，**绝不写回磁盘 `_raw` 文件**。

## 2. `apps/cli/src/cli.ts`
- **`capture` 命令**：
  - `--enrich-images` 移除默认 `true`，改为默认关闭（`Boolean(options.enrichImages)` 为 `false`）；保留 `--no-enrich-images` 兼容旧脚本。
  - 当用户显式传入 `--enrich-images` 时，将 `res.enrichResult.enrichedMarkdown` 输出到 stdout 供当场分析，明确提示未写回 `_raw`。
- **`enrich` 命令**：
  - 在写回前校验 `/(^|\/)_raw(\/|$)/i.test(normalize(filePath))`：若目标文件位于 `_raw` 目录内，禁止 `writeFileSync` 覆写原文件，改为仅当场输出到 stdout。

## 3. 核心多模态导出不变性
- `packages/core/src/multimodal/transcriber.ts` 中的 `ARCHITECTURE_TRANSCRIBE_PROMPT` 与 `enrichMarkdownImages` 不做任何签名或行为修改，确保下游 Ghost 工作流直接复用无破坏。
