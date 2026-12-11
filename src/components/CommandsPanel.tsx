import { MouseEvent, useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion } from "framer-motion";
import { Download, Edit2, Play, Plus, Save, TerminalSquare, Trash2, X } from "lucide-react";
import clsx from "clsx";

interface SavedCommand {
  id: string;
  name: string;
  command: string;
  description?: string;
}

const STORAGE_KEY = "termalime-saved-commands";

const createId = () => crypto.randomUUID?.() ?? Math.random().toString(36).slice(2);

const loadCommands = (): SavedCommand[] => {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (!stored) return [];
    const parsed: unknown = JSON.parse(stored);
    return Array.isArray(parsed) ? (parsed as SavedCommand[]) : [];
  } catch {
    return [];
  }
};

const saveCommands = (commands: SavedCommand[]) => {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(commands));
  } catch (err) {
    console.warn("Failed to persist saved commands", err);
  }
};

interface CommandsPanelProps {
  open: boolean;
  onClose: () => void;
  onRunCommand?: (command: string) => void;
}

export function CommandsPanel({ open, onClose, onRunCommand }: CommandsPanelProps) {
  const [commands, setCommands] = useState<SavedCommand[]>([]);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editForm, setEditForm] = useState({ name: "", command: "", description: "" });
  const [showForm, setShowForm] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      const loaded = loadCommands();
      setCommands(loaded);
      setShowForm(loaded.length === 0);
      setConfirmDeleteId(null);
    }
  }, [open]);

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

  const handleSave = useCallback(() => {
    if (!editForm.name.trim() || !editForm.command.trim()) return;

    setCommands((prev) => {
      let updated: SavedCommand[];
      if (editingId) {
        updated = prev.map((cmd) =>
          cmd.id === editingId
            ? { ...cmd, name: editForm.name, command: editForm.command, description: editForm.description }
            : cmd
        );
      } else {
        updated = [
          ...prev,
          {
            id: createId(),
            name: editForm.name,
            command: editForm.command,
            description: editForm.description,
          },
        ];
      }
      saveCommands(updated);
      return updated;
    });

    setEditingId(null);
    setEditForm({ name: "", command: "", description: "" });
    setShowForm(false);
  }, [editForm, editingId, setShowForm]);

  const handleEdit = (cmd: SavedCommand) => {
    setEditingId(cmd.id);
    setEditForm({ name: cmd.name, command: cmd.command, description: cmd.description || "" });
    setShowForm(true);
  };

  const handleDelete = (id: string) => {
    if (confirmDeleteId !== id) {
      setConfirmDeleteId(id);
      return;
    }
    setConfirmDeleteId(null);
    const updated = commands.filter((cmd) => cmd.id !== id);
    saveCommands(updated);
    setCommands(updated);
    if (updated.length === 0) {
      setShowForm(true);
    }
    if (editingId === id) {
      setEditingId(null);
      setEditForm({ name: "", command: "", description: "" });
    }
  };

  const handleRun = (command: string) => {
    onRunCommand?.(command);
    onClose();
  };

  const handleAddNew = () => {
    setEditingId(null);
    setEditForm({ name: "", command: "", description: "" });
    setShowForm(true);
  };

  const handleCancel = () => {
    setEditingId(null);
    setEditForm({ name: "", command: "", description: "" });
    setShowForm(commands.length === 0);
  };

  const handleExport = () => {
    if (commands.length === 0) return;
    const content = commands
      .map((cmd) => {
        let str = `Name: ${cmd.name}\nCommand: ${cmd.command}`;
        if (cmd.description) {
          str += `\nDescription: ${cmd.description}`;
        }
        return str;
      })
      .join("\n\n---\n\n");

    const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "termalime-commands.txt";
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  const modal = (
    <AnimatePresence>
      {open && (
        <motion.div
          className="settings-overlay"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.2 }}
          onClick={onClose}
        >
          <motion.div
            className="settings-panel commands-panel"
            role="dialog"
            aria-modal="true"
            aria-labelledby="commands-panel-title"
            initial={{ y: 40, opacity: 0 }}
            animate={{ y: 0, opacity: 1 }}
            exit={{ y: 40, opacity: 0 }}
            transition={{ duration: 0.24, ease: "easeOut" }}
            onClick={(event: MouseEvent<HTMLDivElement>) => event.stopPropagation()}
          >
            <header className="settings-panel__header">
              <div>
                <p className="settings-panel__eyebrow">Quick access</p>
                <h2 id="commands-panel-title">Saved Commands</h2>
              </div>
              <button type="button" className="icon-btn" onClick={onClose} aria-label="Close commands">
                <X size={18} />
              </button>
            </header>

            <section className="commands-list">
              {commands.length === 0 && !showForm && (
                <p className="commands-empty">
                  No saved commands yet. Add your first command below!
                </p>
              )}

              {commands.map((cmd) => (
                <div
                  key={cmd.id}
                  className={clsx("command-card", editingId === cmd.id && "command-card--editing")}
                >
                  <div className="command-card__info">
                    <p className="command-card__name">{cmd.name}</p>
                    <code className="command-card__code">{cmd.command}</code>
                    {cmd.description && (
                      <p className="command-card__desc">{cmd.description}</p>
                    )}
                  </div>
                  <div className="command-card__actions">
                    <button
                      type="button"
                      className="command-action command-action--run"
                      onClick={() => handleRun(cmd.command)}
                      title="Run command"
                      aria-label={`Run ${cmd.name}`}
                    >
                      <Play size={14} />
                    </button>
                    <button
                      type="button"
                      className="command-action"
                      onClick={() => handleEdit(cmd)}
                      title="Edit command"
                      aria-label={`Edit ${cmd.name}`}
                    >
                      <Edit2 size={14} />
                    </button>
                    <button
                      type="button"
                      className={clsx(
                        "command-action command-action--danger",
                        confirmDeleteId === cmd.id && "command-action--confirm",
                      )}
                      onClick={() => handleDelete(cmd.id)}
                      onBlur={() => {
                        if (confirmDeleteId === cmd.id) setConfirmDeleteId(null);
                      }}
                      title={confirmDeleteId === cmd.id ? "Click again to confirm delete" : "Delete command"}
                      aria-label={confirmDeleteId === cmd.id ? `Confirm delete ${cmd.name}` : `Delete ${cmd.name}`}
                    >
                      {confirmDeleteId === cmd.id ? <span style={{ fontSize: "0.7rem", fontWeight: 600 }}>Confirm?</span> : <Trash2 size={14} />}
                    </button>
                  </div>
                </div>
              ))}
            </section>

            {showForm && (
              <section className="command-form">
                <div className="command-form__row">
                  <input
                    type="text"
                    aria-label="Command name"
                    placeholder="Command name"
                    value={editForm.name}
                    onChange={(e) => setEditForm((prev) => ({ ...prev, name: e.target.value }))}
                  />
                </div>
                <div className="command-form__row">
                  <input
                    type="text"
                    aria-label="Shell command"
                    placeholder="Command (e.g., git status)"
                    value={editForm.command}
                    onChange={(e) => setEditForm((prev) => ({ ...prev, command: e.target.value }))}
                  />
                </div>
                <div className="command-form__row">
                  <input
                    type="text"
                    aria-label="Command description"
                    placeholder="Description (optional)"
                    value={editForm.description}
                    onChange={(e) => setEditForm((prev) => ({ ...prev, description: e.target.value }))}
                  />
                </div>
                <div className="command-form__actions">
                  <button
                    type="button"
                    className="command-form__btn command-form__btn--save"
                    onClick={handleSave}
                    disabled={!editForm.name.trim() || !editForm.command.trim()}
                  >
                    <Save size={14} />
                    <span>{editingId ? "Update" : "Save"}</span>
                  </button>
                  {(editingId || editForm.name || editForm.command) && (
                    <button type="button" className="command-form__btn command-form__btn--cancel" onClick={handleCancel}>
                      Cancel
                    </button>
                  )}
                </div>
              </section>
            )}

            <footer className="settings-panel__footer">
              <div style={{ display: "flex", gap: "0.5rem", alignItems: "center" }}>
                <button type="button" className="commands-footer-btn" onClick={handleAddNew}>
                  <Plus size={14} />
                  <span>Add new command</span>
                </button>
                {commands.length > 0 && (
                  <button type="button" className="commands-footer-btn" onClick={handleExport} title="Export commands to .txt">
                    <Download size={14} />
                    <span>Export (.txt)</span>
                  </button>
                )}
              </div>
              <span className="settings-panel__hint">{commands.length} saved</span>
            </footer>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );

  return typeof document !== "undefined" ? createPortal(modal, document.body) : modal;
}

interface CommandsButtonProps {
  onRunCommand?: (command: string) => void;
}

export default function CommandsButton({ onRunCommand }: CommandsButtonProps) {
  const [open, setOpen] = useState(false);

  return (
    <>
      <button type="button" className="context-btn" onClick={() => setOpen(true)} title="Saved Commands" aria-label="Saved Commands">
        <TerminalSquare size={14} />
      </button>
      <CommandsPanel open={open} onClose={() => setOpen(false)} onRunCommand={onRunCommand} />
    </>
  );
}
