import { Command } from "commander";
import { resolve, join, normalize } from "pathe";
import { existsSync, statSync, readFileSync, writeFileSync, readdirSync } from "node:fs";
import { pathToFileURL } from "node:url";
import pc from "picocolors";
import { clipUrl } from "@tachikoma/web-clipper";
import {
  syncCollections,
  syncAuthors,
  syncMixes,
  syncDouyinAll,
  fetchAwemeDetailWithTranscript,
  createAudioTranscriber,
  DouyinAwemeItem,
  DouyinExtractionError,
  resolveDouyinProfileDir,
  hasDouyinSession,
  loginInteractively,
} from "@tachikoma/douyin-sync";
import {
  getTachikomaWorkspacePaths,
  openSparksDb,
  closeSparksDb,
  createSpark,
  extractDouyinUrlOrId,
  SparkRecord,
  enrichMarkdownImages,
} from "@tachikoma/core";
import { tryit, sift, unique } from "radash";
import { registerSparkCommands } from "./sparks-cli.js";
import { registerBrowserCommands } from "./browser-cli.js";

function reportCliError(msg: string): void {
  console.error(pc.red(`[Tachikoma] ${msg}`));
  process.exitCode = 1;
}

function handleDouyinError(err: unknown, showLoginHint = false): void {
  if (
    err instanceof DouyinExtractionError ||
    (err && (err as any).name === "DouyinExtractionError")
  ) {
    const extractionErr = err as DouyinExtractionError;
    console.error(pc.red(`[Tachikoma] 抖音摄入失败: ${extractionErr.message}`));
    console.error(pc.yellow(`  失败原因 (reason):   ${extractionErr.reason}`));
    if (extractionErr.attempts && extractionErr.attempts.length > 0) {
      console.error(pc.yellow(`  已尝试路径 (attempts):`));
      extractionErr.attempts.forEach((att) =>
        console.error(pc.yellow(`    • ${att}`))
      );
    }
  } else {
    console.error(
      pc.red(`[Tachikoma] 抖音摄入失败: ${(err as any)?.message ?? "未知错误"}`)
    );
  }
  if (showLoginHint) {
    console.error(
      pc.yellow(`  未检测到登录态，可执行 "tachikoma douyin login" 建立登录态`)
    );
  }
  process.exitCode = 1;
}

export interface IngestDouyinOptions {
  sparksDbPath?: string;
  customTransport?: (path: string, params?: Record<string, unknown>) => Promise<any>;
  customTranscribe?: (source: string) => Promise<string | undefined>;
  customOcr?: (images: string[]) => Promise<string>;
  customExtractor?: (urlOrId: string) => Promise<DouyinAwemeItem>;
  customSummarizer?: (text: string) => Promise<{ summary?: string; keyPoints?: string[] }>;
  profileDir?: string;
  magpieBaseUrl?: string;
  magpieApiKey?: string;
  magpieModel?: string;
  customFetcher?: (url: string, init?: RequestInit) => Promise<Response>;
}

export interface IngestDouyinResult {
  record: SparkRecord;
  aweme: DouyinAwemeItem;
  transcript?: string;
  ocrContent?: string;
  summary?: string;
  keyPoints?: string[];
}

/**
 * 纯函数：从正文、语音转录或图集 OCR 中提取高密度内容摘要与核心要点
 */
export function extractContentSummary(
  text: string,
  options?: { maxPoints?: number }
): { summary: string; keyPoints: string[] } {
  const cleaned = text
    .replace(/^###\s+第\s*\d+\s*张\s*\/[^\n]*/gm, "")
    .replace(/【无文字】/g, "")
    .replace(/>\s*⚠️\s*OCR[^\n]*/g, "")
    .replace(/🎙️\s*音频转录:/g, "")
    .replace(/🖼️\s*OCR转录:/g, "")
    .replace(/^[#>*-\s]+/gm, "")
    .trim();

  const rawLines = cleaned
    .split(/\r?\n+/)
    .map((line) => line.trim())
    .filter((line) => {
      if (!line) return false;
      if (line.length < 2) return false;
      if (/^#[\p{L}\p{N}_-]+$/u.test(line)) return false;
      return true;
    });

  const candidatePoints = rawLines.flatMap((line) => {
    if (line.length <= 80 && line.length >= 4) {
      return [line];
    }
    const sentences = line
      .split(/(?<=[。！？；!?;\n])\s*/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 4);
    return sentences.length > 0 ? sentences : [line.slice(0, 80)];
  });

  const uniquePoints = unique(candidatePoints);
  const maxPoints = options?.maxPoints ?? 5;
  const keyPoints = uniquePoints.slice(0, maxPoints);

  const summary = (() => {
    if (keyPoints.length > 0) {
      const raw = keyPoints.slice(0, 2).join("；");
      return raw.length > 100 ? `${raw.slice(0, 97)}...` : raw;
    }
    return cleaned.length > 0 ? cleaned.slice(0, 80) : "";
  })();

  return { summary, keyPoints };
}

/**
 * 单条抖音链接内部消化纯函数：转为 Sparks 灵感录入 SQLite（不污染 Ghost 收藏夹）
 */
export async function ingestDouyinToSparks(
  url: string,
  options?: IngestDouyinOptions
): Promise<IngestDouyinResult> {
  const audioTranscriber = options?.customTranscribe ?? createAudioTranscriber();
  const data = await fetchAwemeDetailWithTranscript(url, {
    customTransport: options?.customTransport,
    customTranscribe: audioTranscriber,
    customOcr: options?.customOcr,
    customExtractor: options?.customExtractor,
    profileDir: options?.profileDir,
    magpieBaseUrl: options?.magpieBaseUrl,
    magpieApiKey: options?.magpieApiKey,
    magpieModel: options?.magpieModel,
    customFetcher: options?.customFetcher,
  });

  const { aweme, transcript, ocrContent } = data;
  const title = (aweme.desc || `抖音作品_${aweme.id}`)
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);

  const contentParts = sift([
    aweme.desc?.trim(),
    transcript ? `🎙️ 音频转录:\n${transcript}` : undefined,
    ocrContent ? `🖼️ OCR转录:\n${ocrContent}` : undefined,
  ]);
  const content = contentParts.length > 0 ? contentParts.join("\n\n") : title;

  const extracted = options?.customSummarizer
    ? await options.customSummarizer(content)
    : extractContentSummary(content);
  const summary = extracted.summary;
  const keyPoints = extracted.keyPoints;

  const authorTag = aweme.author.nickname
    ? `#${aweme.author.nickname.replace(/[\s#,，]/g, "")}`
    : undefined;
  const mediaTag = aweme.mediaType === "gallery" ? "#图集" : "#短视频";
  const tags = unique(sift(["#抖音", mediaTag, authorTag]));

  const paths = getTachikomaWorkspacePaths();
  const dbPath = options?.sparksDbPath ?? paths.sparksDbPath;
  const db = openSparksDb(dbPath);

  try {
    const record = createSpark(db, {
      type: "fleeting",
      title,
      content,
      sourceUrl: aweme.shareUrl,
      tags,
      status: "seed",
    });
    return { record, aweme, transcript, ocrContent, summary, keyPoints };
  } finally {
    closeSparksDb(db);
  }
}

export const program = new Command();

program
  .name("tachikoma")
  .description("Tachikoma 统一多模态情报摄入引擎")
  .version("0.1.0");

// 注册 Sparks 灵感子命令体系
registerSparkCommands(program);

program
  .command("capture")
  .alias("cap")
  .alias("ingest") // 保持向后兼容，但推荐 capture
  .description("捕获单个网页、微信文章、X(Twitter)推文或单条抖音视频")
  .argument("<url>", "目标资源 URL")
  .option("-o, --output <dir>", "输出存储目录", "Ghost/_raw")
  .option("--sparks-db <path>", "指定灵感数据库路径")
  .option("--enrich-images", "显式开启图片多模态识图分析，仅当场输出，绝不写回 _raw（默认关闭）")
  .option("--no-enrich-images", "跳过图片多模态视觉转录（默认已关闭）")
  .action(async (url: string, options: { output?: string; sparksDb?: string; enrichImages?: boolean }) => {
    const paths = getTachikomaWorkspacePaths();
    const outputDir =
      options.output && options.output !== "Ghost/_raw"
        ? resolve(paths.rootDir, options.output)
        : paths.ghostRawDir;

    const extractedDouyin = extractDouyinUrlOrId(url);
    const isDouyin = Boolean(
      (extractedDouyin.url && /(douyin\.com|iesdouyin\.com)/i.test(extractedDouyin.url)) ||
      (extractedDouyin.awemeId && /^\d{15,22}$/.test(url.trim()))
    );

    if (isDouyin) {
      console.log(pc.cyan(`[Tachikoma] 检测到单条抖音链接，转入 Sparks 灵感流: ${url}`));
      const sparksDbPath = options.sparksDb
        ? resolve(paths.rootDir, options.sparksDb)
        : paths.sparksDbPath;

      // 提取链路由库统一负责「有登录态走登录态、无则匿名」。
      // 这里只传 profileDir，不再自己重复一遍匿名/登录态编排。
      const profileDir = resolveDouyinProfileDir();
      const [err, res] = await tryit(ingestDouyinToSparks)(url, {
        sparksDbPath,
        profileDir,
      });

      const finalRes = await (async () => {
        if (!err && res) {
          return res;
        }
        handleDouyinError(err, false);
        return null;
      })();

      if (!finalRes) {
        return;
      }

      const { record, aweme, summary, keyPoints } = finalRes;
      console.log(pc.green(`⚡ [Tachikoma] 单条抖音灵感已收录 (未污染 Ghost 收藏夹)`));
      console.log(`  ID:     ${record.id}`);
      console.log(`  标题:   ${record.title}`);
      console.log(`  作者:   ${aweme.author.nickname}`);
      console.log(`  媒介:   ${aweme.mediaType === "gallery" ? "图集" : "视频"}`);
      console.log(`  标签:   ${record.tags.join(" ")}`);
      if (aweme.source) {
        console.log(`  来源:   ${aweme.source}`);
      }
      if (
        aweme.confidence === "authed-session" ||
        aweme.source === "authed-session"
      ) {
        console.log(pc.cyan(`  数据来源: 数据来自登录态会话`));
      } else if (aweme.confidence === "dom-fallback") {
        console.log(
          pc.yellow(
            `  ⚠️  注意:   提取结果来自 DOM 兜底，正文可能不完整，建议后续 spark distill 补齐`
          )
        );
      }
      if (summary) {
        console.log(`  摘要:   ${summary}`);
      }
      if (keyPoints && keyPoints.length > 0) {
        console.log(
          `  核心要点:\n${keyPoints.map((point) => `    • ${point}`).join("\n")}`
        );
      }
      console.log(
        pc.dim(
          `  提示:   未来可通过 "tachikoma spark promote ${record.id}" 自主升格至 Ghost 知识库`
        )
      );
    } else {
      const enrichImages = Boolean(options.enrichImages);
      console.log(pc.cyan(`[Tachikoma] 开始捕获: ${url} -> ${outputDir}`));
      const [err, res] = await tryit(clipUrl)(url, {
        outputDir,
        enrichImages,
      });

      if (err) {
        return reportCliError(`网页捕获失败: ${err.message}`);
      }
      console.log(pc.green(`[Tachikoma] 捕获成功: ${res?.filePath} (SHA256: ${res?.sha256?.slice(0, 8)})`));
      if (enrichImages && res?.enrichResult) {
        console.log(
          pc.cyan(
            `\n[Tachikoma Vision] 当场识图分析完成 (转写: ${res.enrichResult.transcribedCount}, 跳过: ${res.enrichResult.skippedCount}, 失败: ${res.enrichResult.failedCount})，仅用于当场分析，未写回 _raw：\n`
          )
        );
        console.log(res.enrichResult.enrichedMarkdown);
      }
    }
  });

program
  .command("enrich")
  .description("对已抓取的 Markdown 文章中的架构图、时序图与代码进行多模态自动转写")
  .argument("<targetPath>", "目标 Markdown 文件路径或包含文章的目录")
  .option("-m, --model <name>", "多模态视觉模型名称")
  .option("--max-images <number>", "每篇文章最大转写图片数", (val) => parseInt(val, 10), 20)
  .action(async (targetPath: string, options: { model?: string; maxImages?: number }) => {
    const resolvedTarget = resolve(process.cwd(), targetPath);

    if (!existsSync(resolvedTarget)) {
      return reportCliError(`目标路径不存在: ${resolvedTarget}`);
    }

    const stat = statSync(resolvedTarget);
    const filesToProcess: string[] = [];

    if (stat.isDirectory()) {
      const entries = readdirSync(resolvedTarget);
      for (const entry of entries) {
        if (entry.endsWith(".md") && !entry.startsWith(".")) {
          filesToProcess.push(join(resolvedTarget, entry));
        }
      }
    } else if (resolvedTarget.endsWith(".md")) {
      filesToProcess.push(resolvedTarget);
    } else {
      return reportCliError(`指定文件必须为 Markdown (.md): ${resolvedTarget}`);
    }

    if (filesToProcess.length === 0) {
      console.log(pc.yellow(`[Tachikoma Enrich] 目标目录下未找到任何 Markdown 文章: ${resolvedTarget}`));
      return;
    }

    console.log(pc.cyan(`[Tachikoma Enrich] 开始批量多模态图解转写: 共 ${filesToProcess.length} 篇文档`));
    let totalTranscribed = 0;
    let totalSkipped = 0;

    for (const filePath of filesToProcess) {
      const rawContent = readFileSync(filePath, "utf-8");
      console.log(pc.dim(`  正在处理: ${filePath}`));

      const [err, enrichResult] = await tryit(enrichMarkdownImages)(rawContent, {
        model: options.model,
        maxImages: options.maxImages,
        onProgress: (idx, total, url, status) => {
          const icon = status === "transcribed" ? "✅" : status === "skipped" ? "⏭️" : "❌";
          console.log(pc.dim(`    [${idx}/${total}] ${icon} ${status}: ${url.slice(0, 60)}...`));
        },
      });

      if (err || !enrichResult) {
        console.error(pc.red(`    ❌ 转写处理异常: ${err?.message}`));
        continue;
      }

      if (enrichResult.transcribedCount > 0) {
        const isImmutableRaw = /(^|\/)_raw(\/|$)/i.test(normalize(filePath));
        if (isImmutableRaw) {
          console.log(
            pc.yellow(
              `    🛡️ _raw 底座只读不可变，已转写 ${enrichResult.transcribedCount} 张架构图/代码，仅当场输出，绝不写回原文件：\n`
            )
          );
          console.log(enrichResult.enrichedMarkdown);
        } else {
          writeFileSync(filePath, enrichResult.enrichedMarkdown, "utf-8");
          console.log(
            pc.green(`    ✨ 成功转写 ${enrichResult.transcribedCount} 张架构图/代码，已原位保存！`)
          );
        }
      } else {
        console.log(pc.dim(`    无新增架构图需要转写 (跳过: ${enrichResult.skippedCount})`));
      }

      totalTranscribed += enrichResult.transcribedCount;
      totalSkipped += enrichResult.skippedCount;
    }

    console.log(
      pc.green(`\n🎉 [Tachikoma Enrich] 多模态图解转写全部完成！共转写 ${totalTranscribed} 张，跳过 ${totalSkipped} 张。`)
    );
  });

// 抖音登录态通道子命令体系
const douyinCmd = program
  .command("douyin")
  .description("抖音登录态会话与同步工具");

douyinCmd
  .command("status")
  .description("查询抖音持久化会话登录态 (authed / anonymous)")
  .action(async () => {
    const profileDir = resolveDouyinProfileDir();
    const status = await hasDouyinSession(profileDir);
    console.log(status);
  });

douyinCmd
  .command("login")
  .description("交互式登录抖音并建立持久化会话")
  .action(async () => {
    const profileDir = resolveDouyinProfileDir();
    console.log(pc.cyan(`[Tachikoma] 启动抖音交互式登录窗口...`));
    console.log(`  Profile 路径: ${profileDir}`);
    const [err, status] = await tryit(loginInteractively)(profileDir);
    if (err || status !== "authed") {
      return reportCliError(`登录失败或已超时: ${err?.message ?? status}`);
    }
    console.log(pc.green(`[Tachikoma] 登录成功: ${status}`));
    console.log(`  Profile 路径: ${profileDir}`);
  });

program
  .command("sync")
  .description("增量轮询抖音收藏夹、创作者主页与合集专栏并自动对账转录")
  .option("-o, --output <dir>", "输出存储目录", "Ghost/_raw")
  .option("-c, --collect-id <id>", "指定单个收藏夹 ID 同步")
  .option("-a, --author <sec_uid>", "指定单个作者主页 sec_uid 同步")
  .option("-m, --mix <mix_id>", "指定单个合集专栏 mix_id 同步")
  .option("-k, --keywords <keywords...>", "收藏夹名称包含关键字过滤 (空格隔开，如 -k 存档 面试)")
  .option("-f, --folders <folders...>", "收藏夹精确名称过滤 (空格隔开，如 -f AI存档 心理学存档)")
  .option("-b, --batch-size <number>", "单批次处理作品数配额 (batch quota，0 = 不限制)", (val) => parseInt(val, 10))
  .option("--rules-config <path>", "指定规则配置文件路径 (默认 apps/douyin-sync/config/sync_rules.yaml)")
  .option("--force-all", "强制执行全量同步，豁免计划时刻门控 (author_times / mix_times)")
  .action(async (options: {
    output?: string;
    collectId?: string;
    author?: string;
    mix?: string;
    keywords?: string[];
    folders?: string[];
    batchSize?: number;
    rulesConfig?: string;
    forceAll?: boolean;
  }) => {
    const profileDir = resolveDouyinProfileDir();
    const sessionStatus = await hasDouyinSession(profileDir);
    if (sessionStatus !== "authed") {
      return reportCliError(
        '未检测到有效抖音登录态，请先执行 "tachikoma douyin login" 建立登录态'
      );
    }

    const paths = getTachikomaWorkspacePaths();
    const outputDir =
      options.output && options.output !== "Ghost/_raw"
        ? resolve(paths.rootDir, options.output)
        : paths.ghostRawDir;

    const hasSpecificTarget = Boolean(
      options.collectId || options.author || options.mix
    );
    const targetDesc = options.author
      ? `作者主页 (${options.author})`
      : options.mix
      ? `合集专栏 (${options.mix})`
      : options.collectId
      ? `收藏夹 (${options.collectId})`
      : `（收藏夹 / 作者 / 合集）`;

    console.log(pc.cyan(`[Tachikoma] 开始增量同步抖音${targetDesc} -> ${outputDir}`));

    const audioTranscriber = createAudioTranscriber();
    const filterRules =
      options.keywords || options.folders
        ? {
            collections: options.folders,
            nameKeywords: options.keywords,
          }
        : undefined;

    const [err, res] = await tryit(syncDouyinAll)(
      {
        outputDir,
        sqlitePath: resolve(outputDir, ".cache/sync.db"),
        collectId: options.collectId,
        authorSecUid: options.author,
        mixId: options.mix,
        batchSize: options.batchSize,
        filterRules,
        rulesConfigPath: options.rulesConfig,
        customTranscribe: audioTranscriber,
        profileDir,
        forceAll: options.forceAll,
      },
      {
        collectId: options.collectId,
        authorSecUid: options.author,
        mixId: options.mix,
        forceAll: options.forceAll,
      }
    );
    if (err) {
      return reportCliError(`同步失败: ${err.message}`);
    }

    if (hasSpecificTarget) {
      console.log(
        pc.green(
          `[Tachikoma] 同步完成，本次新增摄入: ${res?.total ?? 0} 件作品。`
        )
      );
    } else {
      console.log(
        pc.green(
          `[Tachikoma] 同步完成，本次新增摄入: ${res?.total ?? 0} 件作品 (收藏夹: ${res?.collections.length ?? 0}, 作者: ${res?.authors.length ?? 0}, 合集: ${res?.mixes.length ?? 0})。`
        )
      );
    }
  });

// 注册通用浏览器子命令族
registerBrowserCommands(program);

// 直接执行入口：仅在作为 CLI 进程启动时解析参数
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await program.parseAsync(process.argv);
}
