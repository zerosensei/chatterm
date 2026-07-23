import { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { invoke } from "@tauri-apps/api/core";
import { listen, UnlistenFn } from "@tauri-apps/api/event";
import "@xterm/xterm/css/xterm.css";
import { PtyOutput, isMenuMod, notifiedIdle, IS_MAC } from "./types";
import { getCurrentTheme, toXtermTheme, subscribeTheme } from "./themes";

// xterm paints its own selection overlay rather than a real DOM selection, so
// the webview's native Cmd+C and right-click "Copy" read an empty
// window.getSelection(). We copy term.getSelection() to the clipboard ourselves.
async function copyToClipboard(text: string) {
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // Fallback for webviews that block the async clipboard API.
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand("copy"); } catch { /* nothing we can do */ }
    document.body.removeChild(ta);
  }
}

async function pasteFromClipboard(term: Terminal, sessionId: string) {
  try {
    const text = await navigator.clipboard.readText();
    if (!text) return;
    // Write directly to the PTY in chunks, awaiting each invoke. Going
    // through term.paste → onData → invoke drops characters on large
    // pastes because onData's invoke is fire-and-forget — chunks queue
    // up in the webview and the shell can't drain them in order, so
    // different chars vanish each time. Direct awaited writes serialize
    // the chunks.
    //
    // Caveat: this bypasses xterm's bracketed-paste wrapping. PowerShell
    // doesn't enable bracketed paste by default so this is fine; bash with
    // bracketed paste enabled will execute multi-line pastes immediately.
    term;
    // 512-byte chunks with 30ms gaps — smaller than before because large
    // pastes (>5KB) still dropped characters with 2KB chunks: PowerShell's
    // PSReadLine couldn't drain its end of the ConPTY input pipe fast
    // enough by the third chunk.
    const CHUNK = 512;
    for (let i = 0; i < text.length; i += CHUNK) {
      await invoke("write_session", { id: sessionId, data: text.slice(i, i + CHUNK) });
      if (i + CHUNK < text.length) {
        await new Promise(r => setTimeout(r, 30));
      }
    }
    void term;
  } catch { /* clipboard read blocked or empty */ }
}

// Global cache: one Terminal instance per session, survives re-renders
const termCache = new Map<string, { term: Terminal; fit: FitAddon; search: SearchAddon; unlisten: UnlistenFn | null; unsubTheme: () => void }>();

function getOrCreate(sessionId: string): { term: Terminal; fit: FitAddon; search: SearchAddon } {
  let entry = termCache.get(sessionId);
  if (entry) return entry;

  // Scrollback is configurable via localStorage (chatterm-scrollback,
  // default 1000) — set at term creation; xterm doesn't support changing
  // it dynamically, so a change requires restarting the session.
  let scrollback = 10000;
  try {
    const v = Number(localStorage.getItem("chatterm-scrollback"));
    if (v > 0) scrollback = v;
  } catch {}
  const term = new Terminal({
    fontSize: 14,
    scrollback,
    // Nerd Font variants first so prompts with Powerline / devicon glyphs
    // render correctly when the user has a Nerd Font installed; plain mono
    // families after as fallback.
    fontFamily:
      "'JetBrainsMono Nerd Font Mono', 'JetBrainsMono Nerd Font'," +
      "'FiraCode Nerd Font Mono', 'Hack Nerd Font Mono'," +
      "Menlo, 'SF Mono', Monaco, 'JetBrains Mono', ui-monospace, monospace",
    fontWeight: "normal",
    fontWeightBold: "bold",
    theme: toXtermTheme(getCurrentTheme()),
    cursorBlink: true,
    macOptionIsMeta: true,
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  const search = new SearchAddon();
  term.loadAddon(search);

  // Let the app's menu shortcuts (Cmd+X on macOS, Ctrl+Shift+X on Linux) pass
  // through to the global keydown handler. Bare Ctrl on Linux stays in xterm so
  // bash readline and vim keep working; also block xterm input while overlays are open.
  term.attachCustomKeyEventHandler((e) => {
    if (isMenuMod(e)) {
      const k = e.key.toLowerCase();
      if (k === "k" || k === "n") return false;
      // Copy ourselves: xterm's selection is not a real DOM selection, so the
      // webview's native copy can't see it. Consume the copy gesture entirely
      // so a Cmd/Ctrl+Shift+C never leaks into the shell. Paste is left to
      // xterm's own textarea paste handler — intercepting it here would
      // double-paste, since returning false doesn't preventDefault.
      if (e.type === "keydown" && k === "c") {
        if (term.hasSelection()) copyToClipboard(term.getSelection());
        return false;
      }
    }
    // Ctrl+C / Ctrl+V (no Shift) on Windows/Linux. macOS keeps Cmd+C/V.
    // preventDefault is critical: Chromium's default Ctrl+C copies the
    // hidden textarea's (empty) selection — clobbering what we just wrote —
    // and the default Ctrl+V would fire xterm's paste handler on top of
    // our own, double-pasting. Returning false alone doesn't preventDefault
    // in xterm's attachCustomKeyEventHandler.
    if (!IS_MAC && e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey && e.type === "keydown") {
      const k = e.key.toLowerCase();
      if (k === "c" && term.hasSelection()) {
        copyToClipboard(term.getSelection());
        term.clearSelection();
        e.preventDefault();
        return false;
      }
      if (k === "v") {
        pasteFromClipboard(term, sessionId);
        e.preventDefault();
        return false;
      }
    }
    if (document.querySelector(".cmdk-backdrop")) return false;
    // Windows IME fix: when an IME composition is active, block modifier
    // keys so the browser's default IME handling commits text correctly.
    // Note: Ctrl keydown sets e.ctrlKey=true in Chromium, so it's already
    // excluded by the outer guard — no need to check keyCode 17 here.
    if (e.isComposing && !e.ctrlKey && !e.metaKey) {
      const k = e.keyCode;
      // 16=Shift, 18=Alt, 20=CapsLock
      if (k === 16 || k === 18 || k === 20) return false;
    }
    return true;
  });

  // Keyboard → PTY
  // Only clear notifiedIdle on Enter when the user actually typed real
  // command text since the last Enter. Arrow keys (\x1b[A etc.), Tab
  // auto-complete, and Ctrl+ combos all arrive via onData too, and counting
  // them as "input" caused spurious unread bumps when the user just hit
  // arrows + Enter to walk history and switched tabs.
  let sawInputSinceEnter = false;
  term.onData((data) => {
    if (data === "\r") {
      if (sawInputSinceEnter) notifiedIdle[sessionId] = false;
      sawInputSinceEnter = false;
    } else if (!data.startsWith("\x1b") && data !== "\x7f") {
      sawInputSinceEnter = true;
    }
    invoke("write_session", { id: sessionId, data });
  });

  // PTY → xterm (listen once, stays alive)
  // Coalesce writes per animation frame to avoid stutter in release builds
  // where the optimized PTY reader emits many small chunks.
  let unlisten: UnlistenFn | null = null;
  let pendingData = "";
  let rafId = 0;
  listen<PtyOutput>("pty-output", (event) => {
    if (event.payload.session_id === sessionId) {
      pendingData += event.payload.data;
      if (!rafId) {
        rafId = requestAnimationFrame(() => {
          term.write(pendingData);
          pendingData = "";
          rafId = 0;
        });
      }
    }
  }).then(fn => {
    unlisten = fn;
    const e = termCache.get(sessionId);
    if (e) e.unlisten = fn;
  });

  // Live theme switches: tied to the terminal's cache lifetime, not the
  // component mount. Otherwise the inactive session's term keeps its old
  // palette when the user toggles theme from a different tab.
  const unsubTheme = subscribeTheme((t) => {
    term.options.theme = toXtermTheme(t);
  });

  const newEntry = { term, fit, search, unlisten, unsubTheme };
  termCache.set(sessionId, newEntry);
  return newEntry;
}

interface Props {
  sessionId: string;
}

export default function XtermPane({ sessionId }: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [search, setSearch] = useState<{ visible: boolean; query: string }>({ visible: false, query: "" });

  // Ctrl+F toggles the search bar (capture phase so xterm's own keydown on
  // the textarea doesn't get there first and forward Ctrl+F to the shell).
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey && (e.key === "f" || e.key === "F")) {
        e.preventDefault();
        e.stopPropagation();
        setSearch(prev => ({ visible: true, query: prev.query }));
      }
    };
    container.addEventListener("keydown", onKey, true);
    return () => container.removeEventListener("keydown", onKey, true);
  }, []);

  // Refocus the terminal when the search bar closes.
  useEffect(() => {
    if (!search.visible) termCache.get(sessionId)?.term.focus();
  }, [search.visible, sessionId]);

  const doSearch = (dir: "next" | "prev") => {
    const entry = termCache.get(sessionId);
    if (!entry || !search.query) return;
    if (dir === "next") entry.search.findNext(search.query);
    else entry.search.findPrevious(search.query);
  };

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const { term, fit, search: _search } = getOrCreate(sessionId);

    // Mount: attach to DOM
    if (!term.element) {
      term.open(container);
      // Windows IME fix for Sogou and other third-party IMEs.
      //
      // Sogou has TWO different behaviors that both lose text:
      //
      // 1. Sogou Chinese mode → type English → Shift to commit:
      //    Sogou bypasses composition entirely. No compositionstart/end.
      //    It inserts text via a bare "input" event (inputType=insertText,
      //    isComposing=false). xterm.js may or may not handle this depending
      //    on internal state (_keyDownSeen). Sogou intercepts keydown events
      //    so xterm.js's _keyDownSeen is false → text lost.
      //
      // 2. Standard composition → compositionend with empty textarea:
      //    Some IMEs clear textarea.value before compositionend fires.
      //    xterm.js reads empty string via setTimeout(0) → text lost.
      //
      // Fix: listen for both patterns. Use defaultPrevented to detect if
      // xterm.js already handled the event (avoids double-send).
      const ta = term.textarea;
      if (ta && !(ta as any).__imePatched) {
        // Pattern 1: Sogou non-composition insertText
        ta.addEventListener("input", ((e: InputEvent) => {
          if (e.defaultPrevented) return;
          if (e.inputType !== "insertText" || e.isComposing || !e.data) return;
          // Sogou inserts multiple characters at once (e.g. "hello") via a
          // single input event. Normal keystrokes produce single-char input
          // events that xterm.js already handles via keydown. Only intercept
          // multi-char inserts to avoid double-sending normal typing.
          if (e.data.length <= 1) return;
          invoke("write_session", { id: sessionId, data: e.data });
          ta.value = "";
        }) as EventListener, true);

        // Pattern 2: compositionend with empty textarea
        ta.addEventListener("compositionend", (e: CompositionEvent) => {
          const text = e.data;
          if (!text) return;
          if (!ta.value || ta.value.trim() === "") {
            invoke("write_session", { id: sessionId, data: text });
          }
        }, true);

        (ta as any).__imePatched = true;
      }
    } else {
      // Re-attach existing element
      while (container.firstChild) container.removeChild(container.firstChild);
      container.appendChild(term.element);
    }

    requestAnimationFrame(() => {
      fit.fit();
      term.focus();
      invoke("resize_session", { id: sessionId, cols: term.cols, rows: term.rows });
    });

    // Debounce fit/resize. A single layout change (split toggle, orientation
    // flip, window resize) fires ResizeObserver many times in one frame —
    // running `fit.fit()` and an IPC roundtrip on every callback noticeably
    // stutters when two xterms are mounted. Coalesce to one trailing call.
    let resizeTimer: number | undefined;
    const ro = new ResizeObserver(() => {
      if (resizeTimer !== undefined) clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        fit.fit();
        invoke("resize_session", { id: sessionId, cols: term.cols, rows: term.rows });
      }, 60);
    });
    ro.observe(container);

    return () => {
      ro.disconnect();
      if (resizeTimer !== undefined) clearTimeout(resizeTimer);
      // Don't dispose — keep terminal alive for when user switches back
    };
  }, [sessionId]);

  const searchBtn: React.CSSProperties = {
    background: "transparent", border: "none", color: "var(--text)",
    cursor: "pointer", padding: "2px 6px", fontSize: 13, borderRadius: 3,
  };
  return (
    <div
      ref={containerRef}
      onContextMenu={(e) => {
        // Windows Terminal convention: right-click copies if there's a
        // selection (clearing it for feedback), pastes otherwise.
        e.preventDefault();
        const term = termCache.get(sessionId)?.term;
        if (!term) return;
        if (term.hasSelection()) {
          copyToClipboard(term.getSelection());
          term.clearSelection();
        } else {
          pasteFromClipboard(term, sessionId);
        }
      }}
      style={{ width: "100%", height: "100%", overflow: "hidden", position: "relative" }}
    >
      {search.visible && (
        <div style={{
          position: "absolute", top: 8, right: 8, zIndex: 100,
          display: "flex", gap: 4, alignItems: "center",
          background: "var(--panel-bg)", border: "1px solid var(--border-strong)",
          borderRadius: 6, padding: 4, boxShadow: "0 2px 8px rgba(0,0,0,0.25)",
        }}>
          <input
            value={search.query}
            onChange={e => setSearch({ visible: true, query: e.target.value })}
            onKeyDown={e => {
              if (e.key === "Enter") {
                e.preventDefault();
                doSearch(e.shiftKey ? "prev" : "next");
              }
              if (e.key === "Escape") setSearch(prev => ({ visible: false, query: prev.query }));
            }}
            placeholder="Search..."
            autoFocus
            style={{
              background: "transparent", border: "none", outline: "none",
              color: "var(--text)", fontSize: 13, width: 180,
            }}
          />
          <button onClick={() => doSearch("prev")} title="Previous (Shift+Enter)" style={searchBtn}>↑</button>
          <button onClick={() => doSearch("next")} title="Next (Enter)" style={searchBtn}>↓</button>
          <button onClick={() => setSearch(prev => ({ visible: false, query: prev.query }))} title="Close (Esc)" style={searchBtn}>×</button>
        </div>
      )}
    </div>
  );
}

// Cleanup when session is killed
export function destroyTerminal(sessionId: string) {
  const entry = termCache.get(sessionId);
  if (entry) {
    entry.unlisten?.();
    entry.unsubTheme();
    entry.term.dispose();
    termCache.delete(sessionId);
  }
}
