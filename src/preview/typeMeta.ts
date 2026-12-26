// Label, icon and colour per artifact type, shared by the stack view and the
// search dropdown.
import type { Theme } from "../lib/themeStore";

const TYPE_META: Record<string, { label: string; icon: string; dark: string; light: string }> = {
  markdown: { label: "Markdown", icon: "uil:file-alt", dark: "#64b5f6", light: "#1565c0" },
  chart: { label: "Chart", icon: "uil:chart", dark: "#9575cd", light: "#5e35b1" },
  mermaid: { label: "Diagram", icon: "uil:sitemap", dark: "#4db6ac", light: "#00796b" },
  ui: { label: "UI", icon: "uil:apps", dark: "#81c784", light: "#2e7d32" },
  scene: { label: "Scene", icon: "uil:cube", dark: "#4fc3f7", light: "#0277bd" },
  asset: { label: "Asset", icon: "uil:box", dark: "#a1887f", light: "#6d4c41" },
  image: { label: "Image", icon: "uil:image", dark: "#ffb74d", light: "#ef6c00" },
  video: { label: "Video", icon: "uil:video", dark: "#f06292", light: "#c2185b" },
  audio: { label: "Audio", icon: "uil:music", dark: "#66bb6a", light: "#2e7d32" },
};

export function typeMeta(type: string, theme: Theme) {
  const m = TYPE_META[type] ?? { label: type, icon: "uil:file", dark: "#9e9e9e", light: "#757575" };
  return { label: m.label, icon: m.icon, color: theme === "light" ? m.light : m.dark };
}
