;(function () {
  var themeId = "oc-2"
  var scheme = "system"
  var css = ""
  try {
    themeId = localStorage.getItem("opencode-theme-id") || themeId
    scheme = localStorage.getItem("opencode-color-scheme") || scheme
  } catch {
    // Sandboxed opaque-origin embedding intentionally has no persistent localStorage.
  }

  try {
    // The embedder's own theme arrives as a query parameter — the only channel that reaches a
    // cross-origin isolated frame — and wins over the stored scheme just like at runtime boot.
    var bootScheme = new URLSearchParams(window.location.search).get("color-scheme")
    if (bootScheme === "dark" || bootScheme === "light") scheme = bootScheme
  } catch {}

  var isDark = scheme === "dark" || (scheme === "system" && matchMedia("(prefers-color-scheme: dark)").matches)
  var mode = isDark ? "dark" : "light"

  if (!css && themeId !== "oc-2") {
    try {
      css = localStorage.getItem("opencode-theme-css-" + mode) || ""
    } catch {}
  }

  document.documentElement.dataset.theme = themeId
  document.documentElement.dataset.colorScheme = mode
  document.documentElement.style.backgroundColor = isDark ? "#080808" : "#fafafa"

  var metas = document.querySelectorAll("meta[name='theme-color']")
  if (metas.length > 0) metas[0].setAttribute("content", isDark ? "#080808" : "#fafafa")

  if (!css) return

  var style = document.createElement("style")
  style.id = "oc-theme-preload"
  style.textContent =
    ":root{color-scheme:" +
    mode +
    ";--text-mix-blend-mode:" +
    (isDark ? "plus-lighter" : "multiply") +
    ";" +
    css +
    "}"
  document.head.appendChild(style)
})()
