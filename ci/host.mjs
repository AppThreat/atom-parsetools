// The host a build runs on, which is also the platform it builds for.

import process from "node:process";

/** Whether this is a Linux with musl, such as Alpine, instead of glibc. */
export function isMusl() {
  return (
    process.platform === "linux" &&
    !process.report.getReport().header.glibcVersionRuntime
  );
}

/** The name of the host in the file names of a release, such as linux-amd64-musl. */
export function hostPlatform() {
  const os = process.platform === "win32" ? "windows" : process.platform;
  const arch = process.arch === "x64" ? "amd64" : process.arch;
  return `${os}-${arch}${isMusl() ? "-musl" : ""}`;
}
