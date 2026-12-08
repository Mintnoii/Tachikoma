# Proposal: Capture 默认原样剪藏、识图仅当场分析且绝不写回 `_raw` (`capture-raw-immutable-no-enrich`)

## 素材源流
- **架构拍板**：主人 2026-12-08 架构拍板（喵喵🐱 handoff `msg_971e256a755d`，嘟嘟🤖 item 61）
- **关联规约**：`Tachikoma/AGENTS.md`（输出契约：底座文件 100% 只读不可变，严禁在摄入阶段做 LLM 增强或覆写）

## 1. 核心矛盾与背景
此前 `tachikoma capture`（`apps/cli/src/cli.ts`）默认开启 `--enrich-images`，并在 `apps/web-clipper/src/pipeline.ts` 中于落盘前调用 `enrichMarkdownImages` 将视觉模型转写结果原位替换进正文，导致：
1. 破坏 `Ghost/_raw` 100% 只读不可变底座与 SHA256 溯源契约；
2. 将「理解/炼化」动作错放在采集侧；
3. 对最终不进入炼化的素材白烧视觉模型调用成本。

## 2. 目标 (Goals)
1. **默认原样剪藏**：`tachikoma capture` 与 `clipUrl` 默认不调用 `enrichMarkdownImages`，仅将原样正文与原始图片链接落盘至 `_raw`。
2. **显式识图开关**：仅当主人明确要求「用识图模式分析文章内容」（CLI 显式传入 `--enrich-images` 或调用方显式传入 `enrichImages: true`）时才触发识图。
3. **识图结果绝不写回 `_raw`**：即使显式开启识图模式，落盘至 `_raw` 的仍为未加工原始素材；识图结果仅通过返回值 / 标准输出用于当场分析，并在 `tachikoma enrich` 中增加 `_raw` 只读写回守卫。
4. **保留核心导出兼容**：`packages/core/src/multimodal/transcriber.ts` 的 `ARCHITECTURE_TRANSCRIBE_PROMPT` 与 `enrichMarkdownImages` 保持原签名与导出不变，供 Ghost 工作流通过 JIT 指针直连复用。

## 3. 非目标 (Non-goals)
- 不修改 Ghost 仓库代码与炼化工作流；
- 不删除或修改 `packages/core/src/multimodal/transcriber.ts` 的导出签名；
- 不移除 `tachikoma enrich` 子命令的既有非 `_raw` 路径能力。
