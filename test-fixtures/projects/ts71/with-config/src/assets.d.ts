declare module "*.css" with { type: "css" } {
  const sheet: CSSStyleSheet;
  export default sheet;
}

declare module "*.txt" with {
  type: "text"
} {
  const text: string;
  export default text;
}
