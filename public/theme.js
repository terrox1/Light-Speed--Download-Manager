// public/theme.js — runs before first paint so saved theme never flashes.
(function () {
  var THEMES = [
    { id: "neon", name: "Neon Abyss", color: "#22e8ff" },
    { id: "midnight", name: "Midnight Indigo", color: "#6d7cff" },
    { id: "emerald", name: "Emerald Terminal", color: "#35f2a1" },
    { id: "sunset", name: "Sunset Drive", color: "#ff9d5c" },
    { id: "cyberpunk", name: "Cyberpunk 2077", color: "#ff2bd6" },
    { id: "daylight", name: "Daylight Paper", color: "#0b74d1" },
  ];
  var saved = "neon";
  try {
    var raw = localStorage.getItem("lsdm.theme");
    if (raw && THEMES.some(function (t) { return t.id === raw; })) saved = raw;
  } catch (_) {}
  document.documentElement.dataset.theme = saved;
  document.documentElement.style.colorScheme =
    saved === "daylight" ? "light" : "dark";
  window.LSDM_THEMES = THEMES;
})();
