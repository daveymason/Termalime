import clsx from "clsx";
import ReactMarkdown from "react-markdown";
import {
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Eraser,
  Loader2,
  Play,
  RefreshCcw,
  SendHorizonal,
  ShieldAlert,
  Square,
  TerminalSquare,
  Trash2,
  UserRound,
  WifiOff,
  X,
} from "lucide-react";
import { FormEvent, KeyboardEvent, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { PERSONA_DESCRIPTIONS, useSettings } from "../state/settings";
import ModelSelectorModal from "./ModelSelectorModal";

type ChatRole = "user" | "assistant";

const MAX_CHAT_MESSAGES = 200;
const STREAM_FLUSH_MS = 50;

export type TelemetryData = {
  tokPerSec?: number;
  evalCount?: number;
  evalDurationMs?: number;
  ttftMs?: number;
  totalDurationMs?: number;
};

export type ToolExecution = {
  id: string;
  serverName: string;
  toolName: string;
  durationMs?: number;
  status: "running" | "success" | "error";
  details?: string;
};

type McpToolConfirmPayload = {
  request_id: string;
  server_name: string;
  tool_name: string;
  command: string;
  risk_score: number;
  risk_reasons: string[];
};

type ChatMessage = {
  id: string;
  role: ChatRole;
  content: string;
  pending?: boolean;
  model?: string;
  timestamp: number;
  telemetry?: TelemetryData;
  toolCalls?: ToolExecution[];
};

type OllamaToolCall = {
  function: {
    name: string;
    arguments: Record<string, unknown> | string | unknown;
  };
};

type OllamaChunkPayload = {
  content?: string;
  done: boolean;
  error?: string;
  eval_count?: number;
  eval_duration?: number;
  prompt_eval_count?: number;
  prompt_eval_duration?: number;
  total_duration?: number;
  tool_calls?: OllamaToolCall[];
};

type TerminalContextPayload = {
  session_id: string;
  last_lines: string;
};

const createId = () => crypto.randomUUID?.() ?? Math.random().toString(36).slice(2);
const formatTimestamp = (value: number) =>
  new Intl.DateTimeFormat(undefined, {
    hour: "2-digit",
    minute: "2-digit",
  }).format(value);

function isConnectionFailure(errMsg: string): boolean {
  const lower = errMsg.toLowerCase();
  if (lower.startsWith("ollama responded with")) {
    return false;
  }
  return (
    lower.includes("error sending request") ||
    lower.includes("connection refused") ||
    lower.includes("timed out") ||
    lower.includes("dns error") ||
    lower.includes("tcp connect") ||
    lower.includes("unable to reach ollama")
  );
}

interface ChatbotProps {
  sessionId?: string | null;
  queuedPrompt?: { prompt: string; autoSend?: boolean } | null;
  onQueuedPromptConsumed?: () => void;
}

type MessageItemProps = {
  message: ChatMessage;
  preflightEnabled: boolean;
  onCopy: (message: ChatMessage) => void;
  onDelete: (messageId: string) => void;
};

type CodeBlockProps = React.HTMLAttributes<HTMLElement> & {
  className?: string;
  children?: React.ReactNode;
  preflightEnabled?: boolean;
  isBlock?: boolean;
  node?: unknown;
};

const CodeBlock = ({ className, children, preflightEnabled, isBlock, node: _node, ...props }: CodeBlockProps) => {
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const match = /language-(\w+)/.exec(className || "");
  const rawText = String(children ?? "").replace(/\n$/, "");
  const isInline = !isBlock && !match && !rawText.includes("\n");

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  if (isInline) {
    return (
      <code className="chat-inline-code" {...props}>
        {children}
      </code>
    );
  }

  const lang = match ? match[1] : "sh";

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(rawText);
      setCopied(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopied(false);
        copyTimerRef.current = null;
      }, 2000);
    } catch (err) {
      console.error("Failed to copy code snippet", err);
    }
  };

  const handleRun = () => {
    window.dispatchEvent(
      new CustomEvent("termalime:run-command", { detail: rawText.trim() }),
    );
  };

  const handleInsert = () => {
    window.dispatchEvent(
      new CustomEvent("termalime:insert-command", { detail: rawText.trim() }),
    );
  };

  return (
    <div className="chat-code-block">
      <div className="chat-code-block__header">
        <span className="chat-code-block__lang">{lang}</span>
        <div className="chat-code-block__actions">
          <button
            type="button"
            className="chat-code-btn"
            onClick={() => void handleCopy()}
            title="Copy command snippet"
          >
            {copied ? <Check size={12} style={{ color: "var(--ui-accent)" }} /> : <Copy size={12} />}
            <span>{copied ? "Copied" : "Copy"}</span>
          </button>
          <button
            type="button"
            className="chat-code-btn"
            onClick={handleInsert}
            title="Insert into active terminal at prompt"
          >
            <TerminalSquare size={12} />
            <span>Insert</span>
          </button>
          <button
            type="button"
            className="chat-code-btn chat-code-btn--run"
            onClick={handleRun}
            title={
              preflightEnabled
                ? "Run command in terminal (guarded by Preflight)"
                : "Run command in active terminal"
            }
          >
            <Play size={12} />
            <span>Run</span>
          </button>
        </div>
      </div>
      <pre className="chat-code-block__pre">
        <code className={className} {...props}>
          {children}
        </code>
      </pre>
    </div>
  );
};

const MessageItem = memo(({ message, preflightEnabled, onCopy, onDelete }: MessageItemProps) => {
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});

  const toggleTool = (id: string) => {
    setExpandedTools((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const markdownComponents = useMemo(
    () => ({
      pre: ({ children }: { children?: React.ReactNode }) => {
        if (children && typeof children === "object" && "props" in children) {
          const child = children as React.ReactElement<CodeBlockProps>;
          return <CodeBlock {...child.props} isBlock preflightEnabled={preflightEnabled} />;
        }
        return <pre className="chat-code-block__pre">{children}</pre>;
      },
      code: (props: CodeBlockProps) => (
        <CodeBlock {...props} preflightEnabled={preflightEnabled} />
      ),
    }),
    [preflightEnabled],
  );

  return (
    <article className={clsx("chat-message", `chat-message--${message.role}`)}>
      <div className="chat-message__actions" aria-label="Message actions">
        <button
          type="button"
          aria-label="Copy message"
          title="Copy message"
          onClick={() => onCopy(message)}
          disabled={!message.content}
        >
          <Copy size={14} />
        </button>
        <button
          type="button"
          aria-label="Delete message"
          title="Delete message"
          onClick={() => onDelete(message.id)}
        >
          <Trash2 size={14} />
        </button>
      </div>
      <header className="chat-message__meta">
        {message.role === "assistant" ? <Bot size={14} /> : <UserRound size={14} />}
        <span>
          {message.role === "assistant" ? message.model ?? "Ollama" : "You"}
        </span>
        {message.pending && <span className="typing-dot">●</span>}
      </header>

      {/* MCP Tool Call Accordions */}
      {message.toolCalls && message.toolCalls.length > 0 && (
        <div className="tool-call-list">
          {message.toolCalls.map((tool) => {
            const expanded = Boolean(expandedTools[tool.id]);
            return (
              <div key={tool.id} className="tool-call-card">
                <button
                  type="button"
                  className="tool-call-header"
                  aria-expanded={expanded}
                  onClick={() => toggleTool(tool.id)}
                >
                  <span className="tool-call-title">
                    {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                    <code>{tool.serverName}:{tool.toolName}</code>
                  </span>
                  <span className={clsx("tool-call-duration", tool.status === "error" && "tool-call-duration--error")}>
                    {tool.status === "running"
                      ? "running…"
                      : tool.durationMs != null
                        ? `${tool.status === "error" ? "error · " : ""}${tool.durationMs}ms`
                        : tool.status}
                  </span>
                </button>
                {expanded && tool.details && (
                  <pre className="tool-call-details">{tool.details}</pre>
                )}
              </div>
            );
          })}
        </div>
      )}

      <div className="chat-message__content">
        {message.role === "assistant" ? (
          <div className="chat-markdown">
            <ReactMarkdown components={markdownComponents}>
              {message.content || (message.pending ? "…" : "")}
            </ReactMarkdown>
          </div>
        ) : (
          <p>{message.content}</p>
        )}
      </div>
      <footer className="chat-message__meta-line">
        <span>{formatTimestamp(message.timestamp)}</span>
        {message.telemetry && (
          <span className="chat-telemetry">
            {message.telemetry.tokPerSec != null && message.telemetry.tokPerSec > 0 && (
              <span className="telemetry-badge telemetry-badge--toks" title="Generation speed">
                ⚡ {message.telemetry.tokPerSec.toFixed(1)} tok/s
              </span>
            )}
            {message.telemetry.ttftMs != null && message.telemetry.ttftMs > 0 && (
              <span className="telemetry-badge" title="Time to first token">
                {parseFloat((message.telemetry.ttftMs / 1000).toFixed(2))}s TTFT
              </span>
            )}
          </span>
        )}
      </footer>
    </article>
  );
});

MessageItem.displayName = "MessageItem";

const Chatbot = ({ sessionId, queuedPrompt, onQueuedPromptConsumed }: ChatbotProps) => {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [isStreaming, setIsStreaming] = useState(false);
  const [chatError, setChatError] = useState<string | null>(null);
  const [model, setModel] = useState("");
  const [modelOptions, setModelOptions] = useState<string[]>([]);
  const [loadingModels, setLoadingModels] = useState(false);
  const [ollamaOnline, setOllamaOnline] = useState<boolean | null>(null);
  const [checkingOllama, setCheckingOllama] = useState(false);
  const [modelModalOpen, setModelModalOpen] = useState(false);
  const [modelModalNotice, setModelModalNotice] = useState<string | null>(null);
  const [confirmClearChat, setConfirmClearChat] = useState(false);
  const [pendingConfirm, setPendingConfirm] = useState<McpToolConfirmPayload | null>(null);

  const pendingPromptRef = useRef<string | null>(null);
  const responseIdRef = useRef<string | null>(null);
  const responseBufferRef = useRef<string>("");
  const streamFlushTimerRef = useRef<number | null>(null);
  const settleTimerRef = useRef<number | null>(null);
  const promptStartTimeRef = useRef<number>(0);
  const firstTokenReceivedRef = useRef<boolean>(false);
  const ttftMsRef = useRef<number | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const chatScrollRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const modelRef = useRef(model);
  const messagesRef = useRef<ChatMessage[]>(messages);
  const isStreamingRef = useRef(isStreaming);
  const { settings } = useSettings();

  useEffect(() => {
    modelRef.current = model;
  }, [model]);

  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  useEffect(() => {
    isStreamingRef.current = isStreaming;
  }, [isStreaming]);

  const flushStreamBuffer = useCallback(() => {
    if (streamFlushTimerRef.current !== null) {
      window.clearTimeout(streamFlushTimerRef.current);
      streamFlushTimerRef.current = null;
    }
    const activeId = responseIdRef.current;
    if (!activeId) return;
    const buffered = responseBufferRef.current;
    setMessages((prev) =>
      prev.map((message) =>
        message.id === activeId ? { ...message, content: buffered } : message,
      ),
    );
  }, []);

  useEffect(() => {
    return () => {
      if (streamFlushTimerRef.current !== null) {
        window.clearTimeout(streamFlushTimerRef.current);
      }
      if (settleTimerRef.current !== null) {
        window.clearTimeout(settleTimerRef.current);
      }
      if (isStreamingRef.current || responseIdRef.current) {
        invoke("abort_chat").catch(() => {});
      }
    };
  }, []);

  const handleCopyMessage = useCallback(async (message: ChatMessage) => {
    const text = message.content?.trim();
    if (!text) {
      return;
    }

    const fallbackCopy = () => {
      if (typeof document === "undefined") {
        return;
      }
      const textarea = document.createElement("textarea");
      textarea.value = text;
      textarea.setAttribute("readonly", "readonly");
      textarea.style.position = "fixed";
      textarea.style.left = "-9999px";
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand("copy");
      document.body.removeChild(textarea);
    };

    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        fallbackCopy();
      }
    } catch (error) {
      console.error("Unable to copy message", error);
      fallbackCopy();
    }
  }, []);

  const handleDeleteMessage = useCallback(
    (messageId: string) => {
      setMessages((prev) => prev.filter((message) => message.id !== messageId));

      if (responseIdRef.current === messageId) {
        if (streamFlushTimerRef.current !== null) {
          window.clearTimeout(streamFlushTimerRef.current);
          streamFlushTimerRef.current = null;
        }
        if (settleTimerRef.current !== null) {
          window.clearTimeout(settleTimerRef.current);
          settleTimerRef.current = null;
        }
        responseIdRef.current = null;
        responseBufferRef.current = "";
        setPendingConfirm(null);
        setIsStreaming(false);
        invoke("abort_chat").catch(() => {});
      }
    },
    [],
  );

  const handleClearChat = useCallback(() => {
    if (!confirmClearChat) {
      setConfirmClearChat(true);
      return;
    }
    setConfirmClearChat(false);
    setMessages([]);
    setChatError(null);
  }, [confirmClearChat]);

  const handleToolConfirmation = useCallback(async (approved: boolean) => {
    const current = pendingConfirm;
    if (!current) return;
    setPendingConfirm(null);
    try {
      await invoke("respond_mcp_tool_confirmation", {
        request_id: current.request_id,
        approved,
      });
    } catch (err) {
      console.error("Failed to send MCP tool confirmation", err);
    }
  }, [pendingConfirm]);

  const refreshModels = useCallback(async () => {
    setLoadingModels(true);
    try {
      const models = await invoke<string[]>("list_ollama_models", { host: settings.ollamaHost });
      setOllamaOnline(true);
      setModelOptions(models);
      if (models.length === 0) {
        setModel("");
        setChatError((prev) =>
          prev && !prev.includes("No local Ollama")
            ? prev
            : "No local Ollama models found. Run `ollama pull <model>` and retry.",
        );
      } else {
        setChatError((prev) => (prev?.includes("No local Ollama") || prev?.includes("Ollama isn't responding") ? null : prev));
        if (!models.includes(modelRef.current)) {
          setModel(models[0]);
        }
      }
    } catch (error) {
      console.error(error);
      const errMsg =
        typeof error === "string"
          ? error
          : "Couldn't load the list of local Ollama models.";
      if (isConnectionFailure(errMsg)) {
        setOllamaOnline(false);
      }
      setChatError(errMsg);
    } finally {
      setLoadingModels(false);
    }
  }, [settings.ollamaHost]);

  const refreshHealth = useCallback(async (): Promise<boolean> => {
    setCheckingOllama(true);
    try {
      const healthy = await invoke<boolean>("check_ollama", { host: settings.ollamaHost });
      setOllamaOnline(healthy);
      if (!healthy) {
        setChatError(`Ollama isn't responding on ${settings.ollamaHost || "http://127.0.0.1:11434"}.`);
        return false;
      } else {
        setChatError((prev) => (prev?.includes("Ollama") ? null : prev));
        await refreshModels();
        return true;
      }
    } catch (error) {
      setOllamaOnline(false);
      setChatError(
        typeof error === "string"
          ? error
          : `Couldn't reach Ollama on ${settings.ollamaHost || "http://127.0.0.1:11434"}.`,
      );
      return false;
    } finally {
      setCheckingOllama(false);
    }
  }, [settings.ollamaHost, refreshModels]);

  const handleAssistantChunk = useCallback(
    (payload: OllamaChunkPayload) => {
      const activeResponseId = responseIdRef.current;

      if (payload.error) {
        if (streamFlushTimerRef.current !== null) {
          window.clearTimeout(streamFlushTimerRef.current);
          streamFlushTimerRef.current = null;
        }
        if (settleTimerRef.current !== null) {
          window.clearTimeout(settleTimerRef.current);
          settleTimerRef.current = null;
        }
        const buffered = responseBufferRef.current;
        responseBufferRef.current = "";
        setChatError(payload.error);
        setIsStreaming(false);
        setPendingConfirm(null);
        if (isConnectionFailure(payload.error)) {
          setOllamaOnline(false);
        }
        if (activeResponseId) {
          setMessages((prev) =>
            prev.map((message) =>
              message.id === activeResponseId
                ? {
                    ...message,
                    pending: false,
                    content: buffered || message.content || payload.error || "Ollama error",
                    toolCalls: message.toolCalls?.map((t) =>
                      t.status === "running"
                        ? { ...t, status: "error", details: payload.error || "Aborted" }
                        : t,
                    ),
                  }
                : message,
            ),
          );
        }
        responseIdRef.current = null;
        return;
      }

      if (payload.content && activeResponseId) {
        setChatError(null);
        setOllamaOnline(true);
        if (!firstTokenReceivedRef.current && promptStartTimeRef.current > 0) {
          firstTokenReceivedRef.current = true;
          ttftMsRef.current = Date.now() - promptStartTimeRef.current;
        }

        responseBufferRef.current += payload.content;
        if (streamFlushTimerRef.current === null) {
          streamFlushTimerRef.current = window.setTimeout(flushStreamBuffer, STREAM_FLUSH_MS);
        }
      }

      // Handle tool calls returned by model
      if (payload.tool_calls && payload.tool_calls.length > 0 && activeResponseId) {
        if (!firstTokenReceivedRef.current && promptStartTimeRef.current > 0) {
          firstTokenReceivedRef.current = true;
          ttftMsRef.current = Date.now() - promptStartTimeRef.current;
        }
        if (responseBufferRef.current.length > 0 && !responseBufferRef.current.endsWith("\n\n")) {
          responseBufferRef.current += "\n\n";
        }
        flushStreamBuffer();
        const newCalls: ToolExecution[] = payload.tool_calls.map((tc) => {
          const rawName = tc.function.name;
          const parts = rawName.split("__");
          const serverName = parts[0] || "mcp";
          const toolName = parts.slice(1).join("__") || rawName;
          return {
            id: createId(),
            serverName,
            toolName,
            status: "running",
          };
        });

        setMessages((prev) =>
          prev.map((msg) => {
            if (msg.id !== activeResponseId) return msg;
            return {
              ...msg,
              toolCalls: [...(msg.toolCalls || []), ...newCalls],
            };
          }),
        );
      }

      if (payload.done) {
        if (streamFlushTimerRef.current !== null) {
          window.clearTimeout(streamFlushTimerRef.current);
          streamFlushTimerRef.current = null;
        }
        if (settleTimerRef.current !== null) {
          window.clearTimeout(settleTimerRef.current);
          settleTimerRef.current = null;
        }

        let tokPerSec: number | undefined;
        let evalDurationMs: number | undefined;
        if (payload.eval_duration && payload.eval_count) {
          const durationSec = payload.eval_duration / 1e9;
          if (durationSec > 0) {
            tokPerSec = payload.eval_count / durationSec;
          }
          evalDurationMs = Math.round(payload.eval_duration / 1e6);
        }
        const ttftMs =
          ttftMsRef.current ??
          (payload.prompt_eval_duration ? Math.round(payload.prompt_eval_duration / 1e6) : undefined);
        const totalDurationMs = payload.total_duration
          ? Math.round(payload.total_duration / 1e6)
          : undefined;

        const telemetry: TelemetryData = {
          tokPerSec,
          evalCount: payload.eval_count,
          evalDurationMs,
          ttftMs,
          totalDurationMs,
        };

        const finalContent = responseBufferRef.current;
        if (activeResponseId) {
          setMessages((prev) =>
            prev.map((msg) =>
              msg.id === activeResponseId
                ? {
                    ...msg,
                    content: finalContent || msg.content,
                    pending: false,
                    telemetry,
                    toolCalls: msg.toolCalls?.map((t) =>
                      t.status === "running"
                        ? { ...t, status: "error", details: "Interrupted before completion" }
                        : t,
                    ),
                  }
                : msg,
            ),
          );
        }

        responseIdRef.current = null;
        responseBufferRef.current = "";
        setPendingConfirm(null);
        setIsStreaming(false);
      }
    },
    [flushStreamBuffer],
  );

  // Auto-retry connection on startup with exponential backoff
  useEffect(() => {
    let cancelled = false;
    let retryCount = 0;
    let retryTimer: number | null = null;
    const maxRetries = 5;
    const baseDelay = 1000;

    const attemptConnection = async () => {
      if (cancelled) return;

      const success = await refreshHealth();

      if (!success && !cancelled && retryCount < maxRetries) {
        retryCount++;
        const delay = baseDelay * Math.pow(1.5, retryCount - 1);
        retryTimer = window.setTimeout(() => {
          attemptConnection().catch((error) => console.error(error));
        }, delay);
      }
    };

    attemptConnection().catch((error) => console.error(error));

    return () => {
      cancelled = true;
      if (retryTimer !== null) {
        window.clearTimeout(retryTimer);
      }
    };
  }, [refreshHealth]);

  useEffect(() => {
    let active = true;
    let unlisten: UnlistenFn | undefined;
    let unlistenTool: UnlistenFn | undefined;
    let unlistenConfirm: UnlistenFn | undefined;

    const attach = async () => {
      const unsub = await listen<OllamaChunkPayload>("ollama-chunk", (event) => {
        if (!active) return;
        handleAssistantChunk(event.payload);
      });

      const unsubTool = await listen<{
        raw_name: string;
        server_name: string;
        tool_name: string;
        duration_ms: number;
        is_error: boolean;
        content: string;
      }>("mcp-tool-result", (event) => {
        if (!active) return;
        const data = event.payload;
        // Clear any pending confirmation banner for this tool (e.g., if backend 120s timeout expired)
        setPendingConfirm((curr) =>
          curr && curr.server_name === data.server_name && curr.tool_name === data.tool_name
            ? null
            : curr,
        );
        const activeId = responseIdRef.current;
        if (!activeId) return;

        setMessages((prev) =>
          prev.map((msg) => {
            if (msg.id !== activeId || !msg.toolCalls) return msg;
            let matched = false;
            const nextTools = msg.toolCalls.map((t) => {
              if (
                !matched &&
                t.status === "running" &&
                t.serverName === data.server_name &&
                t.toolName === data.tool_name
              ) {
                matched = true;
                return {
                  ...t,
                  durationMs: data.duration_ms,
                  status: data.is_error ? ("error" as const) : ("success" as const),
                  details: data.content,
                };
              }
              return t;
            });
            return matched ? { ...msg, toolCalls: nextTools } : msg;
          }),
        );
      });

      const unsubConfirm = await listen<McpToolConfirmPayload>("mcp-tool-confirm", (event) => {
        if (!active) return;
        setPendingConfirm(event.payload);
      });

      if (!active) {
        unsub();
        unsubTool();
        unsubConfirm();
      } else {
        unlisten = unsub;
        unlistenTool = unsubTool;
        unlistenConfirm = unsubConfirm;
      }
    };

    attach().catch((error) => console.error(error));

    return () => {
      active = false;
      unlisten?.();
      unlistenTool?.();
      unlistenConfirm?.();
    };
  }, [handleAssistantChunk]);

  useEffect(() => {
    const el = chatScrollRef.current;
    // Only auto-scroll during streaming if the user is already near the bottom
    if (isStreaming && el) {
      const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
      if (distanceFromBottom > 120) {
        return;
      }
    }
    bottomRef.current?.scrollIntoView({ behavior: isStreaming ? "auto" : "smooth" });
  }, [messages, isStreaming, pendingConfirm]);

  const sendPrompt = useCallback(
    async (customPrompt?: string, modelOverride?: string) => {
      const rawPrompt = typeof customPrompt === "string" ? customPrompt : input;
      const trimmed = rawPrompt.trim();
      if (!trimmed || isStreaming) {
        return;
      }

      if (ollamaOnline === false) {
        setChatError("Ollama is offline. Start it and retry.");
        if (!checkingOllama) {
          refreshHealth().catch((error) => console.error(error));
        }
        return;
      }

      const activeModel = modelOverride || modelRef.current;

      if (!activeModel) {
        setChatError("No local Ollama models are available yet.");
        if (!checkingOllama) {
          refreshModels().catch((error) => console.error(error));
        }
        return;
      }

      const timestamp = Date.now();
      promptStartTimeRef.current = timestamp;
      firstTokenReceivedRef.current = false;
      ttftMsRef.current = null;

      const userMessage: ChatMessage = {
        id: createId(),
        role: "user",
        content: trimmed,
        timestamp,
      };
      const assistantMessage: ChatMessage = {
        id: createId(),
        role: "assistant",
        content: "",
        pending: true,
        model: activeModel,
        timestamp,
      };

      const previousHistory = messagesRef.current
        .filter(
          (m) =>
            !m.pending &&
            m.content.trim().length > 0 &&
            (m.role === "user" || m.role === "assistant"),
        )
        .slice(-16)
        .map((m) => ({
          role: m.role,
          content: m.content.trim(),
        }));

      responseIdRef.current = assistantMessage.id;
      responseBufferRef.current = "";
      setMessages((prev) => [...prev, userMessage, assistantMessage].slice(-MAX_CHAT_MESSAGES));
      setInput("");
      setIsStreaming(true);
      setChatError(null);
      setConfirmClearChat(false);

      let terminalContext: string | null = null;
      if (settings.includeTerminalContext && sessionId) {
        try {
          const context = await invoke<TerminalContextPayload>("get_terminal_context", {
            session_id: sessionId,
            max_lines: 250,
          });
          const trimmedContext = context.last_lines?.trim();
          if (trimmedContext) {
            terminalContext = trimmedContext;
          }
        } catch (error) {
          console.warn("Unable to fetch terminal context", error);
        }
      }

      // User may have clicked Stop while terminal context was being fetched
      if (responseIdRef.current !== assistantMessage.id) {
        return;
      }

      const personaDescription = PERSONA_DESCRIPTIONS[settings.persona];
      const personaPrompt = `Persona directive: Adopt the ${settings.persona} persona – ${personaDescription}`;
      const systemPrompt = settings.systemPrompt?.trim();

      const requestPayload: Record<string, unknown> = {
        prompt: trimmed,
        model: activeModel,
        host: settings.ollamaHost,
        history: previousHistory,
      };

      if (systemPrompt) {
        requestPayload.system_prompt = systemPrompt;
      }

      if (personaPrompt) {
        requestPayload.persona_prompt = personaPrompt;
      }

      if (terminalContext) {
        requestPayload.terminal_context = terminalContext;
      }

      try {
        await invoke("ask_ollama", {
          request: requestPayload,
        });
        setOllamaOnline(true);
        // Give any queued `ollama-chunk { done: true }` telemetry event a brief window
        // to arrive before running a fallback finalizer so we don't drop telemetry.
        if (responseIdRef.current === assistantMessage.id) {
          if (settleTimerRef.current !== null) {
            window.clearTimeout(settleTimerRef.current);
          }
          settleTimerRef.current = window.setTimeout(() => {
            settleTimerRef.current = null;
            if (responseIdRef.current === assistantMessage.id) {
              flushStreamBuffer();
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === assistantMessage.id
                    ? {
                        ...m,
                        pending: false,
                        toolCalls: m.toolCalls?.map((t) =>
                          t.status === "running"
                            ? { ...t, status: "error", details: "Completed without result" }
                            : t,
                        ),
                      }
                    : m,
                ),
              );
              responseIdRef.current = null;
              responseBufferRef.current = "";
              setPendingConfirm(null);
              setIsStreaming(false);
            }
          }, 120);
        }
      } catch (error) {
        console.error(error);
        if (streamFlushTimerRef.current !== null) {
          window.clearTimeout(streamFlushTimerRef.current);
          streamFlushTimerRef.current = null;
        }
        if (settleTimerRef.current !== null) {
          window.clearTimeout(settleTimerRef.current);
          settleTimerRef.current = null;
        }
        const buffered = responseBufferRef.current;
        const errMsg =
          typeof error === "string"
            ? error
            : (error as { message?: string }).message ?? "Unable to reach Ollama";
        setIsStreaming(false);
        setPendingConfirm(null);
        if (isConnectionFailure(errMsg)) {
          setOllamaOnline(false);
        }
        responseIdRef.current = null;
        responseBufferRef.current = "";
        setChatError(errMsg);
        setMessages((prev) =>
          prev.map((message) =>
            message.id === assistantMessage.id
              ? {
                  ...message,
                  content: buffered || message.content || errMsg,
                  pending: false,
                  toolCalls: message.toolCalls?.map((t) =>
                    t.status === "running"
                      ? { ...t, status: "error", details: errMsg }
                      : t,
                  ),
                }
              : message,
          ),
        );
      }
    },
    [
      checkingOllama,
      flushStreamBuffer,
      input,
      isStreaming,
      ollamaOnline,
      refreshHealth,
      refreshModels,
      sessionId,
      settings,
    ],
  );

  const handleStop = useCallback(async () => {
    if (streamFlushTimerRef.current !== null) {
      window.clearTimeout(streamFlushTimerRef.current);
      streamFlushTimerRef.current = null;
    }
    if (settleTimerRef.current !== null) {
      window.clearTimeout(settleTimerRef.current);
      settleTimerRef.current = null;
    }
    // Capture and clear active refs BEFORE awaiting abort_chat so any in-flight
    // backend chunks cannot race with our local cancellation cleanup.
    const activeId = responseIdRef.current;
    const buffered = responseBufferRef.current;
    responseIdRef.current = null;
    responseBufferRef.current = "";
    setPendingConfirm(null);
    setIsStreaming(false);

    if (activeId) {
      setMessages((prev) =>
        prev.map((msg) =>
          msg.id === activeId
            ? {
                ...msg,
                pending: false,
                content: buffered || msg.content || "Generation stopped.",
                toolCalls: msg.toolCalls?.map((t) =>
                  t.status === "running"
                    ? { ...t, status: "error", details: "Cancelled by user" }
                    : t,
                ),
              }
            : msg,
        ),
      );
    }

    try {
      await invoke("abort_chat");
    } catch (err) {
      console.warn("Failed to abort chat:", err);
    }
  }, []);

  const dispatchAssistantRequest = useCallback(
    (promptText: string, autoSend = true) => {
      setInput(promptText);

      const currentModel = modelRef.current;
      if (autoSend && (!currentModel || ollamaOnline === false)) {
        pendingPromptRef.current = promptText;
        setModelModalNotice(
          ollamaOnline === false
            ? "Start Ollama and click Refresh, then choose a model to analyze your terminal output."
            : "Select a local model to analyze your terminal output. Your request will be sent as soon as you pick one.",
        );
        setModelModalOpen(true);
        if (!checkingOllama) {
          refreshHealth().catch((error) => console.error(error));
        }
        return;
      }

      window.setTimeout(() => {
        textareaRef.current?.focus();
      }, 50);

      if (autoSend) {
        void sendPrompt(promptText, currentModel);
      }
    },
    [checkingOllama, ollamaOnline, refreshHealth, sendPrompt],
  );

  useEffect(() => {
    const handleAskAssistant = (event: Event) => {
      const custom = event as CustomEvent<{ prompt: string; autoSend?: boolean }>;
      const promptText = custom.detail?.prompt?.trim();
      if (!promptText) return;
      dispatchAssistantRequest(promptText, custom.detail?.autoSend !== false);
    };
    window.addEventListener("termalime:ask-assistant", handleAskAssistant);
    return () => {
      window.removeEventListener("termalime:ask-assistant", handleAskAssistant);
    };
  }, [dispatchAssistantRequest]);

  // Drain any Explain prompt that arrived while the chat panel was hidden,
  // waiting until initial Ollama health/model discovery settles so we don't flash
  // a spurious "No AI model selected" modal during cold mount.
  useEffect(() => {
    if (!queuedPrompt?.prompt?.trim()) return;
    if (ollamaOnline === null || loadingModels || checkingOllama) return;
    const { prompt, autoSend } = queuedPrompt;
    onQueuedPromptConsumed?.();
    dispatchAssistantRequest(prompt.trim(), autoSend !== false);
  }, [queuedPrompt, ollamaOnline, loadingModels, checkingOllama, onQueuedPromptConsumed, dispatchAssistantRequest]);

  const handleSelectModel = useCallback(
    (selected: string) => {
      setModel(selected);
      setModelModalNotice(null);
      if (ollamaOnline === false) {
        // Keep pendingPromptRef intact in the input box if Ollama is still offline.
        return;
      }
      const pending = pendingPromptRef.current;
      pendingPromptRef.current = null;
      if (pending) {
        void sendPrompt(pending, selected);
      }
    },
    [ollamaOnline, sendPrompt],
  );

  const handleCloseModelModal = useCallback(() => {
    setModelModalOpen(false);
    pendingPromptRef.current = null;
    setModelModalNotice(null);
  }, []);

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    void sendPrompt();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void sendPrompt();
    }
  };

  const statusTone =
    ollamaOnline === false
      ? "status-dot--error"
      : ollamaOnline === null || isStreaming
        ? "status-dot--warning"
        : "status-dot--ready";

  const statusText =
    ollamaOnline === false
      ? "Offline"
      : isStreaming
        ? "Thinking"
        : ollamaOnline === null
          ? "Checking"
          : "Ready";

  const sendDisabled =
    isStreaming ||
    input.trim().length === 0 ||
    ollamaOnline === false ||
    (!loadingModels && modelOptions.length === 0) ||
    !model;

  return (
    <section className="panel panel--chatbot">
      <div className="panel-content panel-content--chatbot">
        {ollamaOnline === false && (
          <div className="chat-alert">
            <WifiOff size={16} />
            <div>
              <p>Ollama is offline. Start the daemon and retry.</p>
              <button
                type="button"
                onClick={() => refreshHealth().catch((error) => console.error(error))}
                disabled={checkingOllama}
              >
                {checkingOllama ? (
                  <span className="chat-alert__action">
                    <Loader2 size={14} className="icon-spin" /> Checking…
                  </span>
                ) : (
                  <span className="chat-alert__action">
                    <RefreshCcw size={14} /> Retry
                  </span>
                )}
              </button>
            </div>
          </div>
        )}
        <div className="chat-scroll" ref={chatScrollRef}>
          {messages.length === 0 && (
            <div className="placeholder">
              <Bot size={28} className="placeholder__icon" />
              <p className="placeholder__title">Copilot</p>
              <p className="placeholder__desc">
                Send a prompt or ask for terminal assistance with your local model.
              </p>
            </div>
          )}
          {messages.map((message) => (
            <MessageItem
              key={message.id}
              message={message}
              preflightEnabled={settings.preflightCheck}
              onCopy={handleCopyMessage}
              onDelete={handleDeleteMessage}
            />
          ))}

          {pendingConfirm && (
            <div className="mcp-confirm-card" role="alertdialog" aria-labelledby="mcp-confirm-title">
              <div className="mcp-confirm-card__header">
                <ShieldAlert size={16} className={clsx(pendingConfirm.risk_score >= 10 && "mcp-confirm-card__icon--risk")} />
                <div>
                  <p id="mcp-confirm-title" className="mcp-confirm-card__title">
                    Approve shell command execution?
                  </p>
                  <span className="mcp-confirm-card__sub">
                    {pendingConfirm.server_name}:{pendingConfirm.tool_name}
                    {pendingConfirm.risk_score >= 10 ? " • Preflight flagged elevated risk" : ""}
                  </span>
                </div>
              </div>
              <pre className="mcp-confirm-card__cmd">{pendingConfirm.command}</pre>
              {pendingConfirm.risk_reasons.length > 0 && (
                <ul className="mcp-confirm-card__reasons">
                  {pendingConfirm.risk_reasons.map((reason, idx) => (
                    <li key={idx}>{reason}</li>
                  ))}
                </ul>
              )}
              <div className="mcp-confirm-card__actions">
                <button
                  type="button"
                  className="settings-btn settings-btn--ghost"
                  onClick={() => void handleToolConfirmation(false)}
                >
                  <X size={13} />
                  <span>Decline</span>
                </button>
                <button
                  type="button"
                  className={clsx(
                    "settings-btn",
                    pendingConfirm.risk_score >= 10 ? "settings-btn--danger" : "settings-btn--primary",
                  )}
                  onClick={() => void handleToolConfirmation(true)}
                >
                  <Play size={13} />
                  <span>Approve &amp; Run</span>
                </button>
              </div>
            </div>
          )}

          <div ref={bottomRef} />
        </div>

        <form className="chat-input" onSubmit={handleSubmit}>
          <textarea
            ref={textareaRef}
            aria-label="Prompt Copilot"
            value={input}
            onChange={(event) => setInput(event.currentTarget.value)}
            placeholder="Ask Copilot..."
            rows={3}
            onKeyDown={handleKeyDown}
            disabled={ollamaOnline === false}
          />
          <div className="chat-input__actions">
            <div className="chat-input__left-actions">
              <button
                type="button"
                className="chat-model-btn"
                onClick={() => setModelModalOpen(true)}
                title={`Active Model: ${model || "None"} (${statusText}). Click to select or refresh models.`}
                aria-label={`Select AI model (current: ${model || "None"})`}
              >
                <div className="chat-model-btn__icon-wrapper">
                  <Bot size={14} className="chat-model-btn__icon" />
                  <span className={`status-dot ${statusTone} chat-model-btn__status-dot`} />
                </div>
                <span className="chat-model-btn__name">{model || "Select Model"}</span>
                <ChevronDown size={12} className="chat-model-btn__chevron" />
              </button>
            </div>
            <div className="chat-input__right-actions">
              {messages.length > 0 && !isStreaming && (
                <button
                  type="button"
                  className="chat-icon-action"
                  onClick={handleClearChat}
                  onBlur={() => setConfirmClearChat(false)}
                  title={confirmClearChat ? "Click again to clear conversation" : "Clear chat history"}
                  aria-label={confirmClearChat ? "Confirm clear chat history" : "Clear chat history"}
                >
                  {confirmClearChat ? <Check size={14} /> : <Eraser size={14} />}
                </button>
              )}
              {isStreaming && (
                <button
                  type="button"
                  className="chat-stop-button"
                  onClick={() => void handleStop()}
                  title="Stop generation"
                  aria-label="Stop generation"
                >
                  <Square size={12} fill="currentColor" />
                  <span>Stop</span>
                </button>
              )}
              <button
                type="submit"
                disabled={sendDisabled}
                title={isStreaming ? "Thinking..." : "Send prompt"}
                aria-label={isStreaming ? "Generating response" : "Send prompt"}
              >
                {isStreaming ? (
                  <span className="chat-button__content">
                    <Loader2 size={16} className="icon-spin" />
                  </span>
                ) : (
                  <span className="chat-button__content">
                    <SendHorizonal size={16} />
                  </span>
                )}
              </button>
            </div>
          </div>
        </form>
        {chatError && <p className="chat-error" role="alert">{chatError}</p>}
      </div>

      <ModelSelectorModal
        open={modelModalOpen}
        onClose={handleCloseModelModal}
        models={modelOptions}
        selectedModel={model}
        onSelectModel={handleSelectModel}
        onRefresh={refreshHealth}
        loading={loadingModels || checkingOllama}
        ollamaOnline={ollamaOnline}
        ollamaHost={settings.ollamaHost}
        notice={modelModalNotice}
      />
    </section>
  );
};

export default Chatbot;
