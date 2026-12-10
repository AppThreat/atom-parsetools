export async function loadQuery() {
  return import("./helper.js?raw");
}

export async function loadFragment() {
  return import("./helper.js#load");
}

export async function loadPlain() {
  return import("./helper.js");
}

export async function loadSubpath() {
  return import("#lib/db?raw");
}
