import source wasmModule from "./math.wasm";

export async function instantiateMath() {
  const instance = await WebAssembly.instantiate(wasmModule);
  return instance.exports;
}
