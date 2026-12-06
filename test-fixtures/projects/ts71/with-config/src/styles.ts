import sheet from "./app.css" with { type: "css" };
import notes from "./notes.txt" with { type: "text" };

document.adoptedStyleSheets = [sheet];
export const ruleCount = sheet.cssRules.length;
export const noteLength = notes.length;
