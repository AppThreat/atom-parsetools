export async function loadTheme() {
  return import("./theme.css", { with: { type: "css" } });
}
