import { tryit } from "radash";
import { SparkLLMOptions } from "../sparks/types.js";

/**
 * 架构与代码图像多模态转写系统指令
 */
export const ARCHITECTURE_TRANSCRIBE_PROMPT = `你是资深系统架构师与代码工程师。分析输入的图片：
1. 如果是系统架构图、业务流程图、状态机、拓扑图，将其高保真精确转录为标准 Markdown Mermaid 代码块（flowchart TD 或 graph TD，节点文案与连线关系完整准确，只输出规范 mermaid 代码块，不要其他闲聊）；
2. 如果是时序图，使用 sequenceDiagram 规范转录；
3. 如果是代码截图或终端命令输出，转录为对应的语言代码块（如 \`\`\`typescript ... \`\`\` 或 \`\`\`bash ... \`\`\`）；
4. 如果是 JSON 或数据结构契约，转录为 \`\`\`json ... \`\`\`；
5. 如果是图表或重要表格，转录为 Markdown 表格；
6. 如果是普通纯文字，逐字提取正文；
7. 如果是纯装饰性插图、头像、水印、广告二维码或表情包，直接返回空字符串。`;

/**
 * 内部统一解析多模态 LLM 网关配置与 fetcher
 */
function resolveVisionConfig(options?: SparkLLMOptions) {
  const baseUrl = (
    options?.baseUrl ||
    process.env.MAGPIE_BASE_URL ||
    "http://127.0.0.1:3425/v1"
  ).replace(/\/+$/, "");

  const apiKey = options?.apiKey || process.env.MAGPIE_API_KEY || "magpie";
  const model =
    options?.model ||
    process.env.TACHIKOMA_VISION_MODEL ||
    process.env.TACHIKOMA_MODEL ||
    "agnes/agnes-2.5-flash";
  const timeoutMs =
    options?.timeoutMs ?? (Number(process.env.MAGPIE_TIMEOUT_MS) || 20000);
  const activeFetcher: typeof fetch =
    (options?.customFetcher as typeof fetch) ?? globalThis.fetch;

  return { baseUrl, apiKey, model, timeoutMs, activeFetcher };
}

/**
 * 单图多模态视觉转录：将架构图/时序图/代码截图转录为 Mermaid 或代码块
 */
export async function transcribeArchitectureImageWithLLM(
  imageDataUrl: string,
  options?: SparkLLMOptions
): Promise<string> {
  const trimmed = imageDataUrl.trim();
  if (!trimmed) {
    return "";
  }

  const { baseUrl, apiKey, model, timeoutMs, activeFetcher } =
    resolveVisionConfig(options);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const endpoint = `${baseUrl}/chat/completions`;
  const payload = {
    model,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: ARCHITECTURE_TRANSCRIBE_PROMPT },
          { type: "image_url", image_url: { url: trimmed } },
        ],
      },
    ],
    temperature: 0,
  };

  const [fetchErr, resp] = await tryit(activeFetcher)(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(payload),
    signal: controller.signal,
  });

  clearTimeout(timer);

  if (fetchErr) {
    throw new Error(`[Tachikoma Vision LLM] 请求网关失败: ${fetchErr.message}`);
  }

  if (!resp || !resp.ok) {
    const errorText = resp ? await resp.text() : "网络无响应";
    throw new Error(
      `[Tachikoma Vision LLM] 网关返回错误 (${resp?.status}): ${errorText}`
    );
  }

  const [jsonErr, data] = await tryit(async (r: Response) => (await r.json()) as any)(resp);
  if (jsonErr || !data) {
    throw new Error(
      `[Tachikoma Vision LLM] 解析网关 JSON 失败: ${jsonErr?.message}`
    );
  }

  const rawAssistantContent = data?.choices?.[0]?.message?.content || "";
  return rawAssistantContent.trim();
}

export interface EnrichImagesOptions extends SparkLLMOptions {
  maxImages?: number;
  minImageSizeBytes?: number;
  imageFetchTimeoutMs?: number;
  customImageDownloader?: (url: string) => Promise<{ buffer: Buffer; mimeType: string }>;
  onProgress?: (index: number, total: number, url: string, status: "transcribed" | "skipped" | "failed") => void;
}

export interface EnrichImagesResult {
  enrichedMarkdown: string;
  transcribedCount: number;
  skippedCount: number;
  failedCount: number;
  details: Array<{
    url: string;
    alt: string;
    transcription?: string;
    status: "transcribed" | "skipped" | "failed";
    reason?: string;
  }>;
}

/**
 * 默认图片下载器
 */
async function defaultDownloadImage(
  url: string,
  timeoutMs = 10000
): Promise<{ buffer: Buffer; mimeType: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const resp = await fetch(url, {
      signal: controller.signal,
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      },
    });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status} ${resp.statusText}`);
    }
    const contentType = resp.headers.get("content-type") || "image/png";
    const mimeType = contentType.split(";")[0].trim();
    const arrayBuffer = await resp.arrayBuffer();
    return {
      buffer: Buffer.from(arrayBuffer),
      mimeType,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 批量扫描 Markdown 中的图片并自动原位转写为 Mermaid/代码块/结构化文本
 */
export async function enrichMarkdownImages(
  markdown: string,
  options?: EnrichImagesOptions
): Promise<EnrichImagesResult> {
  const maxImages = options?.maxImages ?? 20;
  const minSize = options?.minImageSizeBytes ?? 1024; // 忽略 < 1KB 极小图标
  const downloader = options?.customImageDownloader ?? defaultDownloadImage;

  // 正则匹配 Markdown 图片语法: ![alt](url)
  const imageRegex = /!\[(.*?)\]\((https?:\/\/[^\s\)]+)\)/g;
  const matches: Array<{ fullMatch: string; alt: string; url: string; index: number }> = [];

  let match: RegExpExecArray | null;
  while ((match = imageRegex.exec(markdown)) !== null) {
    matches.push({
      fullMatch: match[0],
      alt: match[1],
      url: match[2],
      index: match.index,
    });
  }

  if (matches.length === 0) {
    return {
      enrichedMarkdown: markdown,
      transcribedCount: 0,
      skippedCount: 0,
      failedCount: 0,
      details: [],
    };
  }

  const selectedMatches = matches.slice(0, maxImages);
  let updatedMarkdown = markdown;
  let transcribedCount = 0;
  let skippedCount = 0;
  let failedCount = 0;
  const details: EnrichImagesResult["details"] = [];

  for (let i = 0; i < selectedMatches.length; i++) {
    const item = selectedMatches[i];
    const { fullMatch, alt, url } = item;

    try {
      const [downloadErr, imgData] = await tryit(downloader)(url);
      if (downloadErr || !imgData || imgData.buffer.length < minSize) {
        skippedCount++;
        details.push({
          url,
          alt,
          status: "skipped",
          reason: downloadErr ? downloadErr.message : `图片体积过小 (${imgData?.buffer?.length ?? 0}B < ${minSize}B)`,
        });
        options?.onProgress?.(i + 1, selectedMatches.length, url, "skipped");
        continue;
      }

      const base64 = imgData.buffer.toString("base64");
      const dataUrl = `data:${imgData.mimeType};base64,${base64}`;

      const [transcribeErr, transcription] = await tryit(
        transcribeArchitectureImageWithLLM
      )(dataUrl, options);

      if (transcribeErr || !transcription || !transcription.trim()) {
        skippedCount++;
        details.push({
          url,
          alt,
          status: "skipped",
          reason: transcribeErr ? transcribeErr.message : "画面无核心架构或代码信息 (装饰性插图)",
        });
        options?.onProgress?.(i + 1, selectedMatches.length, url, "skipped");
        continue;
      }

      const trimmed = transcription.trim();
      const caption = alt ? `*(图解视觉转写: ${alt})*` : `*(图解视觉转写)*`;
      const replacement = `\n${trimmed}\n${caption}\n`;

      // 原位安全替换
      updatedMarkdown = updatedMarkdown.replace(fullMatch, replacement);
      transcribedCount++;
      details.push({
        url,
        alt,
        transcription: trimmed,
        status: "transcribed",
      });
      options?.onProgress?.(i + 1, selectedMatches.length, url, "transcribed");
    } catch (err: any) {
      failedCount++;
      details.push({
        url,
        alt,
        status: "failed",
        reason: err?.message || String(err),
      });
      options?.onProgress?.(i + 1, selectedMatches.length, url, "failed");
    }
  }

  return {
    enrichedMarkdown: updatedMarkdown,
    transcribedCount,
    skippedCount,
    failedCount,
    details,
  };
}
