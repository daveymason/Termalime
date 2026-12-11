import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { invoke } from "@tauri-apps/api/core";

export type Persona = "helpful" | "concise" | "neutral" | "playful";
export type CursorStyle = "block" | "bar" | "underline";

const VALID_PERSONAS: readonly Persona[] = ["helpful", "concise", "neutral", "playful"];
const VALID_CURSORS: readonly CursorStyle[] = ["block", "bar", "underline"];

export interface Settings {
  terminalFontSize: number;
  terminalFontFamily: string;
  terminalLineHeight: number;
  cursorStyle: CursorStyle;
  cursorBlink: boolean;
  copyOnSelect: boolean;
  scrollback: number;
  showChat: boolean;
  includeTerminalContext: boolean;
  systemPrompt: string;
  persona: Persona;
  preflightCheck: boolean;
  preflightModel: string;
  ollamaHost: string;
}

export const PERSONA_DESCRIPTIONS: Record<Persona, string> = {
  helpful: "Warm mentor – precise, thorough, and encouraging.",
  concise: "Succinct analyst – minimal words, prioritizes commands.",
  neutral: "Balanced operator – neutral tone and factual guidance.",
  playful: "Playful pair – imaginative, witty but still accurate.",
};

export const DEFAULT_SETTINGS: Settings = {
  terminalFontSize: 14,
  terminalFontFamily: '"JetBrains Mono", "Fira Code", monospace',
  terminalLineHeight: 1.2,
  cursorStyle: "block",
  cursorBlink: true,
  copyOnSelect: false,
  scrollback: 5000,
  showChat: true,
  includeTerminalContext: true,
  systemPrompt:
    "You are Termalime, an AI pair-programmer focused on shell workflows. Provide safe, actionable guidance and explain risky commands before running them.",
  persona: "helpful",
  preflightCheck: false,
  preflightModel: "gemma3:270m",
  ollamaHost: "http://127.0.0.1:11434",
};

interface SettingsContextValue {
  settings: Settings;
  updateSettings: (patch: Partial<Settings>) => void;
  resetSettings: () => void;
}

const STORAGE_KEY = "termalime:settings";

const SettingsContext = createContext<SettingsContextValue | null>(null);

function sanitizeSettings(raw: unknown): Settings {
  if (!raw || typeof raw !== "object") {
    return DEFAULT_SETTINGS;
  }
  const obj = raw as Record<string, unknown>;
  const fontSize =
    typeof obj.terminalFontSize === "number" && Number.isFinite(obj.terminalFontSize)
      ? Math.min(22, Math.max(10, Math.round(obj.terminalFontSize)))
      : DEFAULT_SETTINGS.terminalFontSize;
  const lineHeight =
    typeof obj.terminalLineHeight === "number" && Number.isFinite(obj.terminalLineHeight)
      ? Math.min(2.0, Math.max(0.8, obj.terminalLineHeight))
      : DEFAULT_SETTINGS.terminalLineHeight;
  const scrollback =
    typeof obj.scrollback === "number" && Number.isFinite(obj.scrollback)
      ? Math.min(100000, Math.max(500, Math.round(obj.scrollback)))
      : DEFAULT_SETTINGS.scrollback;

  return {
    terminalFontSize: fontSize,
    terminalFontFamily:
      typeof obj.terminalFontFamily === "string" && obj.terminalFontFamily.trim()
        ? obj.terminalFontFamily
        : DEFAULT_SETTINGS.terminalFontFamily,
    terminalLineHeight: lineHeight,
    cursorStyle:
      typeof obj.cursorStyle === "string" && VALID_CURSORS.includes(obj.cursorStyle as CursorStyle)
        ? (obj.cursorStyle as CursorStyle)
        : DEFAULT_SETTINGS.cursorStyle,
    cursorBlink:
      typeof obj.cursorBlink === "boolean" ? obj.cursorBlink : DEFAULT_SETTINGS.cursorBlink,
    copyOnSelect:
      typeof obj.copyOnSelect === "boolean" ? obj.copyOnSelect : DEFAULT_SETTINGS.copyOnSelect,
    scrollback,
    showChat: typeof obj.showChat === "boolean" ? obj.showChat : DEFAULT_SETTINGS.showChat,
    includeTerminalContext:
      typeof obj.includeTerminalContext === "boolean"
        ? obj.includeTerminalContext
        : DEFAULT_SETTINGS.includeTerminalContext,
    systemPrompt:
      typeof obj.systemPrompt === "string" ? obj.systemPrompt : DEFAULT_SETTINGS.systemPrompt,
    persona:
      typeof obj.persona === "string" && VALID_PERSONAS.includes(obj.persona as Persona)
        ? (obj.persona as Persona)
        : DEFAULT_SETTINGS.persona,
    preflightCheck:
      typeof obj.preflightCheck === "boolean"
        ? obj.preflightCheck
        : DEFAULT_SETTINGS.preflightCheck,
    preflightModel:
      typeof obj.preflightModel === "string"
        ? obj.preflightModel
        : DEFAULT_SETTINGS.preflightModel,
    ollamaHost:
      typeof obj.ollamaHost === "string" && obj.ollamaHost.trim()
        ? obj.ollamaHost.trim()
        : DEFAULT_SETTINGS.ollamaHost,
  };
}

function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return DEFAULT_SETTINGS;
    }
    return sanitizeSettings(JSON.parse(raw));
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export const SettingsProvider = ({ children }: { children: ReactNode }) => {
  const [settings, setSettings] = useState<Settings>(() => loadSettings());
  const latestSettingsRef = useRef(settings);

  useEffect(() => {
    latestSettingsRef.current = settings;
  }, [settings]);

  useEffect(() => {
    // Sync configured host with Tauri backend
    if (settings.ollamaHost) {
      invoke("set_ollama_host", { host: settings.ollamaHost }).catch((err) =>
        console.warn("Failed to sync ollama host with backend", err),
      );
    }
  }, [settings.ollamaHost]);

  useEffect(() => {
    // Debounced so typing in the system-prompt textarea doesn't hit
    // localStorage on every keystroke.
    const persist = () => {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(latestSettingsRef.current));
      } catch (error) {
        console.warn("Failed to persist settings", error);
      }
    };
    const timeout = window.setTimeout(persist, 300);
    window.addEventListener("beforeunload", persist);
    return () => {
      window.clearTimeout(timeout);
      window.removeEventListener("beforeunload", persist);
    };
  }, [settings]);

  const updateSettings = useCallback((patch: Partial<Settings>) => {
    setSettings((prev) => ({ ...prev, ...patch }));
  }, []);

  const resetSettings = useCallback(() => {
    setSettings(DEFAULT_SETTINGS);
  }, []);

  const value = useMemo<SettingsContextValue>(
    () => ({ settings, updateSettings, resetSettings }),
    [settings, updateSettings, resetSettings],
  );

  return <SettingsContext.Provider value={value}>{children}</SettingsContext.Provider>;
};

export const useSettings = (): SettingsContextValue => {
  const ctx = useContext(SettingsContext);
  if (!ctx) {
    throw new Error("useSettings must be used within a SettingsProvider");
  }
  return ctx;
};
