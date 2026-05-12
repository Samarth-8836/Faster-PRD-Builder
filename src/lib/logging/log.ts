/**
 * M14.10 — structured logger for tracing the full request lifecycle.
 *
 * Goal: every significant decision (state transition, LLM call, SSE
 * event, storage write, runner pause/resume, cascade dispatch) emits
 * one short, grep-able line so a developer can read the dev server
 * output top-to-bottom and reconstruct exactly what the system did.
 *
 * Conventions:
 *   - One tag per subsystem (`session:approve`, `engine:runStep`,
 *     `runner:fanout:item`, `sse:emit`, `storage:slot`, `llm:call`).
 *     Tags use `:` to denote scope and are case-stable.
 *   - sessionId is included on every line, truncated to its first 8
 *     chars so lines stay readable. Pass `null` for cross-session
 *     events.
 *   - `action` is verb-driven, short, fact-stating (no "trying to",
 *     "attempting"). Example: `"paused at item 2/5 (manage-a-task)"`.
 *   - `data` is a flat object with primitive values, JSON-stringified.
 *     Don't pass huge payloads — extract a few load-bearing fields.
 *
 * Output format:
 *   [hh:mm:ss.SSS] [level] [tag] [sess:xxxxxxxx] action — {data}
 *
 * Verbosity:
 *   `process.env.LOG_LEVEL` controls the minimum level (default:
 *   "info" in dev, "warn" in production). `"trace"` enables `log.trace`
 *   (most verbose; usually disabled).
 */

type LogLevel = "trace" | "info" | "warn" | "error";

const LEVEL_ORDER: Record<LogLevel, number> = {
  trace: 0,
  info: 1,
  warn: 2,
  error: 3,
};

const COLORS: Partial<Record<LogLevel, string>> = {
  trace: "\x1b[90m", // grey
  info: "\x1b[36m", // cyan
  warn: "\x1b[33m", // yellow
  error: "\x1b[31m", // red
};
const RESET = "\x1b[0m";

function envLogLevel(): LogLevel {
  const raw =
    (typeof process !== "undefined" && process.env?.LOG_LEVEL) ||
    (typeof process !== "undefined" && process.env?.NODE_ENV === "production"
      ? "warn"
      : "info");
  const lower = String(raw).toLowerCase() as LogLevel;
  if (lower in LEVEL_ORDER) return lower;
  return "info";
}

let activeLevel: LogLevel = envLogLevel();

/** Update verbosity at runtime — useful in tests or via debug hooks. */
export function setLogLevel(level: LogLevel): void {
  activeLevel = level;
}

function shouldLog(level: LogLevel): boolean {
  return LEVEL_ORDER[level] >= LEVEL_ORDER[activeLevel];
}

function fmtTime(): string {
  const d = new Date();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  const ms = String(d.getMilliseconds()).padStart(3, "0");
  return `${hh}:${mm}:${ss}.${ms}`;
}

function fmtSession(sessionId: string | null | undefined): string {
  if (!sessionId) return "sess:--------";
  return `sess:${sessionId.slice(0, 8)}`;
}

function fmtData(data: Record<string, unknown> | undefined): string {
  if (!data) return "";
  const entries: string[] = [];
  for (const [k, v] of Object.entries(data)) {
    if (v === undefined) continue;
    let s: string;
    if (v === null) s = "null";
    else if (typeof v === "string") s = quoteIfNeeded(v);
    else if (typeof v === "number" || typeof v === "boolean") s = String(v);
    else {
      try {
        s = JSON.stringify(v);
      } catch {
        s = "[unserializable]";
      }
    }
    // Cap individual field length to keep log lines readable.
    if (s.length > 200) s = s.slice(0, 197) + "...";
    entries.push(`${k}=${s}`);
  }
  return entries.length > 0 ? ` ${entries.join(" ")}` : "";
}

function quoteIfNeeded(s: string): string {
  // Quote strings that contain whitespace or `=` so the k=v structure
  // is unambiguous when grepping.
  if (s.length === 0 || /[\s="]/.test(s)) return JSON.stringify(s);
  return s;
}

function emit(
  level: LogLevel,
  tag: string,
  sessionId: string | null | undefined,
  action: string,
  data?: Record<string, unknown>
): void {
  if (!shouldLog(level)) return;
  const color = COLORS[level] ?? "";
  const prefix = `[${fmtTime()}] [${level}] [${tag}] [${fmtSession(sessionId)}]`;
  const body = `${action}${fmtData(data)}`;
  const line = `${color}${prefix}${RESET} ${body}`;
  if (level === "error") {
    // eslint-disable-next-line no-console
    console.error(line);
  } else if (level === "warn") {
    // eslint-disable-next-line no-console
    console.warn(line);
  } else {
    // eslint-disable-next-line no-console
    console.log(line);
  }
}

export const log = {
  trace(
    tag: string,
    sessionId: string | null | undefined,
    action: string,
    data?: Record<string, unknown>
  ): void {
    emit("trace", tag, sessionId, action, data);
  },
  info(
    tag: string,
    sessionId: string | null | undefined,
    action: string,
    data?: Record<string, unknown>
  ): void {
    emit("info", tag, sessionId, action, data);
  },
  warn(
    tag: string,
    sessionId: string | null | undefined,
    action: string,
    data?: Record<string, unknown>
  ): void {
    emit("warn", tag, sessionId, action, data);
  },
  error(
    tag: string,
    sessionId: string | null | undefined,
    action: string,
    data?: Record<string, unknown>,
    err?: unknown
  ): void {
    const errData: Record<string, unknown> = data ? { ...data } : {};
    if (err instanceof Error) {
      errData.errName = err.name;
      errData.errMsg = err.message;
    } else if (err !== undefined) {
      errData.err = String(err);
    }
    emit("error", tag, sessionId, action, errData);
  },
  /** Wrap an async function with start/end logging and elapsed-ms. */
  async time<T>(
    tag: string,
    sessionId: string | null | undefined,
    action: string,
    fn: () => Promise<T>,
    extra?: Record<string, unknown>
  ): Promise<T> {
    const start = Date.now();
    emit("info", tag, sessionId, `${action}: start`, extra);
    try {
      const result = await fn();
      const elapsedMs = Date.now() - start;
      emit("info", tag, sessionId, `${action}: done`, { ...extra, elapsedMs });
      return result;
    } catch (err) {
      const elapsedMs = Date.now() - start;
      const errData: Record<string, unknown> = { ...extra, elapsedMs };
      if (err instanceof Error) {
        errData.errName = err.name;
        errData.errMsg = err.message;
      } else {
        errData.err = String(err);
      }
      emit("error", tag, sessionId, `${action}: failed`, errData);
      throw err;
    }
  },
};

/** Truncate a payload for safe logging (e.g., LLM responses, slot
 *  contents). Returns first N chars + "..." marker + length. */
export function summarizeText(s: unknown, max = 80): string {
  if (typeof s !== "string") return `[non-string:${typeof s}]`;
  if (s.length <= max) return s;
  return `${s.slice(0, max)}…(+${s.length - max})`;
}

/** Compact summary of a SlotPayload for logging — just the kind + the
 *  load-bearing size/keys. */
export function summarizeSlot(payload: unknown): string {
  if (!payload || typeof payload !== "object") return String(payload);
  const p = payload as { kind?: string };
  if (p.kind === "markdown") {
    const content = (payload as { content?: string }).content ?? "";
    return `markdown(${content.length}c)`;
  }
  if (p.kind === "fileset") {
    const files = (payload as { files?: Record<string, string> }).files ?? {};
    const keys = Object.keys(files);
    const totalBytes = keys.reduce((n, k) => n + (files[k]?.length ?? 0), 0);
    return `fileset(${keys.length}f, ${totalBytes}b)`;
  }
  if (p.kind === "json") {
    try {
      const dataKeys = Object.keys(
        (payload as { data?: Record<string, unknown> }).data ?? {}
      );
      return `json(${dataKeys.length}k:[${dataKeys.slice(0, 6).join(",")}${dataKeys.length > 6 ? "..." : ""}])`;
    } catch {
      return "json(?)";
    }
  }
  return p.kind ? `${p.kind}(?)` : "unknown";
}
