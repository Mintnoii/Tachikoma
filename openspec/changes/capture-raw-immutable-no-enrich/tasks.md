# Tasks: `capture-raw-immutable-no-enrich`

- [x] 1. 在 `apps/web-clipper/src/types.ts` 为 `WebClipperOptions` 增加可选 `enrichOptions?: EnrichImagesOptions`。
- [x] 2. 收口 `apps/web-clipper/src/pipeline.ts` 中 `clipUrl`：默认只做原样剪藏落盘，仅在 `options.enrichImages === true` 时执行 `enrichMarkdownImages` 并通过返回值 `enrichResult` 透出，绝不写回 `_raw`。
- [x] 3. 收口 `apps/cli/src/cli.ts`：`capture` 命令 `--enrich-images` 默认关闭，显式开启时仅当场输出识图结果；`enrich` 命令对 `_raw` 路径增加只读守卫，禁止原位写回。
- [x] 4. 保持 `packages/core/src/multimodal/transcriber.ts` 的 `ARCHITECTURE_TRANSCRIBE_PROMPT` 与 `enrichMarkdownImages` 签名与导出不变。
- [x] 5. 在 `tests/web-clipper.test.ts` 与 `tests/cli.test.ts` 补充单测并实跑验证，同时运行 `pnpm typecheck` 与 `pnpm build`。
