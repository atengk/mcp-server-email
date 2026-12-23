/**
 * 邮件正文提纯清洗、轻量 Markdown 转换与 UTF-8 安全字节截断
 *
 * @author Ateng
 * @since 2026-10-08
 */

/** 邮件提纯正文最大允许字节数 (30KB) */
export const MAX_EMAIL_BODY_BYTES = 30 * 1024;

/** 显式开启 includeRaw 时原始正文单字段最大允许字节数 (100KB) */
export const MAX_RAW_BODY_BYTES = 100 * 1024;

/** 超长正文安全截断提示声明 */
export const TRUNCATION_NOTICE = "\n\n[提示: 邮件正文已超过 30KB 安全阈值，已执行截断保护]";

/**
 * 还原常见命名与数字/十六进制 HTML 实体字符
 *
 * @param input 含 HTML 实体的字符串
 * @returns 解码后的字符串
 */
export function decodeHtmlEntities(input: string): string {
  if (!input) return "";

  return input
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&apos;|&#39;/gi, "'")
    .replace(/&mdash;/gi, "—")
    .replace(/&ndash;/gi, "–")
    .replace(/&hellip;/gi, "…")
    .replace(/&copy;/gi, "©")
    .replace(/&#x([0-9a-f]+);/gi, (match, hex: string) => {
      const code = parseInt(hex, 16);
      if (Number.isFinite(code) && code >= 0 && code <= 0x10ffff) {
        try {
          return String.fromCodePoint(code);
        } catch {
          return match;
        }
      }
      return match;
    })
    .replace(/&#(\d+);/g, (match, dec: string) => {
      const code = parseInt(dec, 10);
      if (Number.isFinite(code) && code >= 0 && code <= 0x10ffff) {
        try {
          return String.fromCodePoint(code);
        } catch {
          return match;
        }
      }
      return match;
    });
}

/**
 * 按最大 UTF-8 字节数安全截断文本，自动回退半截多字节字符避免产生乱码替代符 (\uFFFD)
 *
 * @param input 原始文本
 * @param maxBytes 最大允许字节数
 * @returns 截断结果与是否发生截断标记
 */
export function truncateUtf8Bytes(
  input: string,
  maxBytes: number
): { text: string; truncated: boolean } {
  const buffer = Buffer.from(input, "utf-8");
  if (buffer.byteLength <= maxBytes) {
    return { text: input, truncated: false };
  }

  let end = maxBytes;

  // 若切点落在多字节 UTF-8 续字节 (10xxxxxx) 上，先回退至该字符起始字节
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) {
    end--;
  }

  // 检查切点之前的最后一个起始字节是否被完整包含
  if (end > 0) {
    let leadIndex = end - 1;
    while (leadIndex > 0 && (buffer[leadIndex] & 0xc0) === 0x80) {
      leadIndex--;
    }
    const lead = buffer[leadIndex];
    let expectedLen = 1;
    if ((lead & 0x80) === 0) expectedLen = 1;
    else if ((lead & 0xe0) === 0xc0) expectedLen = 2;
    else if ((lead & 0xf0) === 0xe0) expectedLen = 3;
    else if ((lead & 0xf8) === 0xf0) expectedLen = 4;

    if (leadIndex + expectedLen > end) {
      end = leadIndex;
    }
  }

  return {
    text: buffer.subarray(0, end).toString("utf-8"),
    truncated: true,
  };
}

/**
 * 将 HTML 表格转换为结构清晰的管道分隔 Markdown 行
 *
 * @param html 含表格的 HTML 片段
 * @returns 表格替换后的 HTML 字符串
 */
function convertHtmlTables(html: string): string {
  return html.replace(/<table\b[^>]*>([\s\S]*?)<\/table>/gi, (_match, tableInner: string) => {
    const rows: string[] = [];
    const rowMatches = tableInner.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi);
    for (const rowMatch of rowMatches) {
      const cells: string[] = [];
      const cellMatches = rowMatch[1].matchAll(/<(td|th)\b[^>]*>([\s\S]*?)<\/\1>/gi);
      for (const cellMatch of cellMatches) {
        const cleanedCell = decodeHtmlEntities(
          cellMatch[2]
            .replace(/<br\b[^>]*\/?>/gi, " ")
            .replace(/<[^>]+>/g, " ")
            .replace(/\s+/g, " ")
            .trim()
        ).replace(/\|/g, "\\|");
        cells.push(cleanedCell);
      }
      if (cells.length > 0 && cells.some((c) => c.length > 0)) {
        rows.push(`| ${cells.join(" | ")} |`);
      }
    }
    if (rows.length === 0) {
      return "";
    }
    return `\n${rows.join("\n")}\n`;
  });
}

/**
 * 将 HTML 富文本清洗转换为结构清晰的轻量 Markdown 或纯文本
 *
 * @param html 原始 HTML 字符串
 * @returns 转换后的 Markdown/纯文本
 */
export function htmlToMarkdown(html: string): string {
  if (!html) return "";

  let text = html;

  // 1. 去除 HTML 注释、头部结构、脚本、样式、无脚本兜底及内嵌矢量/框架噪声
  text = text.replace(/<!--[\s\S]*?-->/g, "");
  text = text.replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, "");
  text = text.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "");
  text = text.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "");
  text = text.replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, "");
  text = text.replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, "");
  text = text.replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe>/gi, "");

  // 2. 表格结构预处理
  text = convertHtmlTables(text);

  // 3. 转换常见排版与语义标签为 Markdown 格式
  text = text.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, "\n```\n$1\n```\n");
  text = text.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, "`$1`");
  text = text.replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_m, inner: string) => {
    const cleaned = inner.replace(/<br\b[^>]*\/?>/gi, "\n").replace(/<[^>]+>/g, "").trim();
    if (!cleaned) return "";
    return (
      "\n" +
      cleaned
        .split("\n")
        .map((line) => `> ${line.trim()}`)
        .join("\n") +
      "\n"
    );
  });

  text = text.replace(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi, "\n# $1\n");
  text = text.replace(/<h2\b[^>]*>([\s\S]*?)<\/h2>/gi, "\n## $1\n");
  text = text.replace(/<h3\b[^>]*>([\s\S]*?)<\/h3>/gi, "\n### $1\n");
  text = text.replace(/<h4\b[^>]*>([\s\S]*?)<\/h4>/gi, "\n#### $1\n");
  text = text.replace(/<h5\b[^>]*>([\s\S]*?)<\/h5>/gi, "\n##### $1\n");
  text = text.replace(/<h6\b[^>]*>([\s\S]*?)<\/h6>/gi, "\n###### $1\n");

  text = text.replace(/<(b|strong)\b[^>]*>([\s\S]*?)<\/\1>/gi, "**$2**");
  text = text.replace(/<(i|em)\b[^>]*>([\s\S]*?)<\/\1>/gi, "*$2*");
  text = text.replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, "[$2]($1)");

  text = text.replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, "\n- $1");
  text = text.replace(/<hr\b[^>]*\/?>/gi, "\n---\n");
  text = text.replace(/<br\b[^>]*\/?>/gi, "\n");
  text = text.replace(/<\/(p|div|tr|section|article|header|footer)>/gi, "\n");

  // 4. 剥离剩余所有 HTML 标签
  text = text.replace(/<[^>]+>/g, "");

  // 5. 还原命名与数字 HTML 实体
  text = decodeHtmlEntities(text);

  // 6. 规整空行与行首尾空白
  const lines = text.split("\n").map((line) => line.trim());
  const cleanLines: string[] = [];
  let prevEmpty = false;

  for (const line of lines) {
    if (line.length === 0) {
      if (!prevEmpty) {
        cleanLines.push("");
        prevEmpty = true;
      }
    } else {
      cleanLines.push(line);
      prevEmpty = false;
    }
  }

  return cleanLines.join("\n").trim();
}

/**
 * 提纯清洗邮件正文并执行安全字节截断（默认 30KB）
 *
 * @param text 邮件纯文本内容（如有）
 * @param html 邮件 HTML 内容（如有）
 * @param maxBytes 最大允许字节数，默认 MAX_EMAIL_BODY_BYTES (30KB)
 * @returns 提纯后的正文与是否发生截断标识
 */
export function purifyEmailBody(
  text?: string,
  html?: string,
  maxBytes = MAX_EMAIL_BODY_BYTES
): { content: string; truncated: boolean } {
  // 1. 优先使用转换后的 Markdown，HTML 为空时回退纯文本
  let rawContent = "";
  if (html && html.trim().length > 0) {
    rawContent = htmlToMarkdown(html);
  }
  if (!rawContent && text && text.trim().length > 0) {
    rawContent = text.trim();
  }

  // 2. 检验 UTF-8 字节大小并在字符安全边界处执行截断
  const { text: safeText, truncated } = truncateUtf8Bytes(rawContent, maxBytes);
  if (truncated) {
    return {
      content: safeText + TRUNCATION_NOTICE,
      truncated: true,
    };
  }

  return {
    content: safeText,
    truncated: false,
  };
}

/**
 * 将纯文本安全转义为适合嵌入邮件 HTML 的段落内容
 *
 * @param raw 原始纯文本
 * @returns 转义后的 HTML 字符串
 */
export function escapeHtmlText(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * 剥离 Markdown 常见排版符号（如 ###、**、*、[text](url)），输出干净自然的纯文本
 *
 * 供纯文本回复引用块与纯文本转发正文使用，避免在普通邮件客户端中裸露 Markdown 标记符。
 *
 * @param markdown 提纯后的 Markdown 字符串
 * @returns 干净的纯文本内容
 */
export function stripMarkdownSyntax(markdown: string): string {
  if (!markdown) return "";

  return markdown
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1 ($2)")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/\*([^*\n]+)\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^>\s?/gm, "")
    .trim();
}

/**
 * 从可能完整的 HTML 文档中安全抽取可嵌套的正文片段（剔除 doctype/head/script/iframe，保留主体样式与排版）
 *
 * @param html 原始邮件 HTML
 * @returns 可安全嵌入转发或引用容器的 HTML 片段
 */
export function extractEmbeddableHtmlFragment(html: string): string {
  if (!html) return "";

  let fragment = html
    .replace(/<!DOCTYPE[^>]*>/gi, "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe>/gi, "")
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, "");

  const bodyMatch = fragment.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
  if (bodyMatch) {
    fragment = bodyMatch[1];
  } else {
    fragment = fragment.replace(/<\/?html\b[^>]*>/gi, "").replace(/<\/?body\b[^>]*>/gi, "");
  }

  return fragment.trim();
}

/**
 * 对显式按需返回的原始正文 (includeRaw) 执行安全上限截断（默认 100KB）
 *
 * @param raw 原始文本或 HTML
 * @param maxBytes 最大允许字节数，默认 MAX_RAW_BODY_BYTES (100KB)
 * @returns 安全截断后的文本及是否截断标记
 */
export function truncateRawBody(
  raw?: string,
  maxBytes = MAX_RAW_BODY_BYTES
): { content?: string; truncated: boolean } {
  if (!raw) {
    return { content: undefined, truncated: false };
  }
  const { text, truncated } = truncateUtf8Bytes(raw, maxBytes);
  return { content: text, truncated };
}
