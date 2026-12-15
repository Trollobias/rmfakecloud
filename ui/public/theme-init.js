(function () {
  try {
    var savedTheme = localStorage.getItem("rm-theme");
    var prefersDark =
      window.matchMedia &&
      window.matchMedia("(prefers-color-scheme: dark)").matches;
    var theme =
      savedTheme === "light" || savedTheme === "dark"
        ? savedTheme
        : prefersDark
          ? "dark"
          : "light";
    var savedPalette = localStorage.getItem("rm-palette");
    var allowed = { terracotta: 1, cobalt: 1, forest: 1, plum: 1 };
    var palette = savedPalette && allowed[savedPalette] ? savedPalette : "terracotta";
    document.documentElement.setAttribute("data-theme", theme);
    document.documentElement.setAttribute("data-bs-theme", theme);
    document.documentElement.setAttribute("data-palette", palette);
    document.documentElement.style.colorScheme = theme;
  } catch (e) {}
})();
