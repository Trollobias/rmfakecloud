import React, { createContext, useCallback, useContext, useEffect, useState } from "react";

const THEME_STORAGE_KEY = "rm-theme";
const PALETTE_STORAGE_KEY = "rm-palette";

export const PALETTES = [
  { id: "terracotta", label: "Terracotta", lightSwatch: "#b84b0b", darkSwatch: "#f08a43" },
  { id: "cobalt", label: "Cobalt", lightSwatch: "#1d4ed8", darkSwatch: "#60a5fa" },
  { id: "forest", label: "Forest", lightSwatch: "#15803d", darkSwatch: "#4ade80" },
  { id: "plum", label: "Plum", lightSwatch: "#7e22ce", darkSwatch: "#c084fc" },
];

const PALETTE_IDS = new Set(PALETTES.map((p) => p.id));
const ThemeContext = createContext(null);

function getSavedTheme() {
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === "light" || saved === "dark") return saved;
  } catch {
    // ignore storage errors
  }
  return null;
}

function getSavedPalette() {
  try {
    const saved = localStorage.getItem(PALETTE_STORAGE_KEY);
    if (saved && PALETTE_IDS.has(saved)) return saved;
  } catch {
    // ignore storage errors
  }
  return "terracotta";
}

function getSystemTheme() {
  if (
    typeof window !== "undefined" &&
    window.matchMedia &&
    window.matchMedia("(prefers-color-scheme: dark)").matches
  ) {
    return "dark";
  }
  return "light";
}

function getInitialTheme() {
  return getSavedTheme() || getSystemTheme();
}

function applyAppearance(theme, palette) {
  const root = document.documentElement;
  root.setAttribute("data-theme", theme);
  root.setAttribute("data-bs-theme", theme);
  root.setAttribute("data-palette", palette);
  root.style.colorScheme = theme;
}

export function ThemeProvider({ children }) {
  const [theme, setThemeState] = useState(getInitialTheme);
  const [palette, setPaletteState] = useState(getSavedPalette);

  useEffect(() => {
    applyAppearance(theme, palette);
  }, [theme, palette]);

  useEffect(() => {
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    if (!mq) return;
    const onChange = (e) => {
      if (!getSavedTheme()) {
        setThemeState(e.matches ? "dark" : "light");
      }
    };
    mq.addEventListener?.("change", onChange);
    return () => mq.removeEventListener?.("change", onChange);
  }, []);

  const setTheme = useCallback((nextOrUpdater) => {
    setThemeState((prev) => {
      const next = typeof nextOrUpdater === "function" ? nextOrUpdater(prev) : nextOrUpdater;
      if (next !== "light" && next !== "dark") return prev;
      try {
        localStorage.setItem(THEME_STORAGE_KEY, next);
      } catch {
        // ignore storage errors
      }
      return next;
    });
  }, []);

  const toggleTheme = useCallback(() => {
    setTheme((prev) => (prev === "dark" ? "light" : "dark"));
  }, [setTheme]);

  const setPalette = useCallback((nextPalette) => {
    if (!PALETTE_IDS.has(nextPalette)) return;
    setPaletteState(nextPalette);
    try {
      localStorage.setItem(PALETTE_STORAGE_KEY, nextPalette);
    } catch {
      // ignore storage errors
    }
  }, []);

  return (
    <ThemeContext.Provider value={{ theme, setTheme, toggleTheme, palette, setPalette }}>
      {children}
    </ThemeContext.Provider>
  );
}

export function useTheme() {
  const ctx = useContext(ThemeContext);
  if (!ctx) {
    throw new Error("useTheme must be used within ThemeProvider");
  }
  return ctx;
}
