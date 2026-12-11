import { KeyboardEvent as ReactKeyboardEvent, MouseEvent, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion } from "framer-motion";
import {
  Bot,
  Check,
  Cpu,
  Loader2,
  RefreshCcw,
  Search,
  Sparkles,
  Terminal,
  X,
} from "lucide-react";
import clsx from "clsx";

interface ModelSelectorModalProps {
  open: boolean;
  onClose: () => void;
  models: string[];
  selectedModel: string;
  onSelectModel: (model: string) => void;
  onRefresh: () => Promise<unknown>;
  loading: boolean;
  ollamaOnline: boolean | null;
  ollamaHost?: string;
  /** Optional explanation shown above the list, e.g. why the picker was opened. */
  notice?: string | null;
}

export function ModelSelectorModal({
  open,
  onClose,
  models,
  selectedModel,
  onSelectModel,
  onRefresh,
  loading,
  ollamaOnline,
  ollamaHost = "http://127.0.0.1:11434",
  notice,
}: ModelSelectorModalProps) {
  const [search, setSearch] = useState("");
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const filteredModels = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return models;
    return models.filter((m) => m.toLowerCase().includes(q));
  }, [models, search]);

  useEffect(() => {
    if (!open) {
      setSearch("");
      setHighlightedIndex(0);
    }
  }, [open]);

  useEffect(() => {
    setHighlightedIndex(0);
  }, [search, filteredModels.length]);

  useEffect(() => {
    if (!open) return;
    optionRefs.current[highlightedIndex]?.scrollIntoView({ block: "nearest" });
  }, [open, highlightedIndex]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  const handleSearchKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (filteredModels.length === 0) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setHighlightedIndex((prev) => (prev + 1) % filteredModels.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setHighlightedIndex((prev) => (prev - 1 + filteredModels.length) % filteredModels.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const target = filteredModels[highlightedIndex];
      if (target) {
        onSelectModel(target);
        onClose();
      }
    }
  };

  const calloutTitle =
    ollamaOnline === false ? "Ollama is currently offline" : "No AI model selected";

  const modal = (
    <AnimatePresence>
      {open && (
        <motion.div
          className="settings-overlay"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.18 }}
          onClick={onClose}
        >
          <motion.div
            className="settings-panel model-modal-panel"
            role="dialog"
            aria-modal="true"
            aria-labelledby="model-modal-title"
            initial={{ y: 30, opacity: 0, scale: 0.98 }}
            animate={{ y: 0, opacity: 1, scale: 1 }}
            exit={{ y: 25, opacity: 0, scale: 0.98 }}
            transition={{ duration: 0.2, ease: "easeOut" }}
            onClick={(event: MouseEvent<HTMLDivElement>) => event.stopPropagation()}
          >
            <header className="settings-panel__header">
              <div>
                <p className="settings-panel__eyebrow">Local Ollama Runtime</p>
                <div style={{ display: "flex", alignItems: "center", gap: "0.55rem" }}>
                  <Bot size={18} style={{ color: "var(--ui-text-muted)" }} />
                  <h2 id="model-modal-title">Select Model</h2>
                </div>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}>
                <button
                  type="button"
                  className="icon-btn"
                  onClick={() => void onRefresh()}
                  disabled={loading}
                  title="Refresh installed models"
                  aria-label="Refresh models"
                >
                  <RefreshCcw size={15} className={clsx(loading && "icon-spin")} />
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  onClick={onClose}
                  aria-label="Close model selector"
                >
                  <X size={17} />
                </button>
              </div>
            </header>

            {notice && (
              <div className="model-modal__callout" role="status">
                <Sparkles size={15} className="model-modal__callout-icon" />
                <div>
                  <p>{calloutTitle}</p>
                  <span>{notice}</span>
                </div>
              </div>
            )}

            <div className="model-modal__search-wrap">
              <Search size={14} className="model-modal__search-icon" />
              <input
                type="text"
                className="model-modal__search-input"
                placeholder="Filter models by name... (↑/↓ to navigate, Enter to select)"
                aria-label="Filter models by name"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                onKeyDown={handleSearchKeyDown}
                autoFocus
              />
              {search && (
                <button
                  type="button"
                  className="model-modal__search-clear"
                  onClick={() => setSearch("")}
                  aria-label="Clear search"
                >
                  <X size={12} />
                </button>
              )}
            </div>

            {ollamaOnline === false && (
              <div className="model-modal__notice model-modal__notice--error">
                <p>Ollama is currently offline.</p>
                <span>Start the daemon via <code>ollama serve</code> to load your local models.</span>
              </div>
            )}

            {models.length === 0 && ollamaOnline !== false && !loading && (
              <div className="model-modal__notice">
                <Terminal size={22} style={{ color: "var(--ui-text-muted)", opacity: 0.7 }} />
                <p>No models detected in your Ollama library.</p>
                <span>Run <code>ollama pull &lt;model&gt;</code> in the terminal to download one.</span>
              </div>
            )}

            {loading && models.length === 0 && (
              <div className="model-modal__notice">
                <Loader2 size={20} className="icon-spin" style={{ color: "var(--ui-text-muted)" }} />
                <p>Querying local models...</p>
              </div>
            )}

            {filteredModels.length > 0 && (
              <section className="model-modal__list" role="listbox" aria-label="Installed Ollama models">
                {filteredModels.map((m, idx) => {
                  const isSelected = m === selectedModel;
                  const isHighlighted = idx === highlightedIndex;
                  return (
                    <button
                      ref={(el) => { optionRefs.current[idx] = el; }}
                      key={m}
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      className={clsx(
                        "model-card",
                        isSelected && "model-card--selected",
                        isHighlighted && "model-card--highlighted",
                      )}
                      onMouseEnter={() => setHighlightedIndex(idx)}
                      onClick={() => {
                        onSelectModel(m);
                        onClose();
                      }}
                    >
                      <div className="model-card__icon-badge">
                        <Cpu size={15} />
                      </div>
                      <div className="model-card__info">
                        <span className="model-card__name">{m}</span>
                        <span className="model-card__meta">
                          {isSelected ? "Active model" : "Click to activate"}
                        </span>
                      </div>
                      {isSelected && (
                        <div className="model-card__check" title="Currently selected">
                          <Check size={14} />
                          <span>Active</span>
                        </div>
                      )}
                    </button>
                  );
                })}
              </section>
            )}

            {models.length > 0 && filteredModels.length === 0 && (
              <p className="model-modal__empty">No models match &quot;{search}&quot;</p>
            )}

            <footer className="model-modal__footer">
              <span className="model-modal__host">
                Host: <code>{ollamaHost}</code>
              </span>
              <span className="model-modal__count">
                {models.length} model{models.length === 1 ? "" : "s"} installed
              </span>
            </footer>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );

  return typeof document !== "undefined" ? createPortal(modal, document.body) : modal;
}

export default ModelSelectorModal;
