// The name of the npm package that carries parsa for a platform. It lives apart from native.mjs and
// imports nothing, because parsa/scripts/npm-packages.mjs uses it in the release job, which publishes
// the platform packages without installing this package's dependencies.

/** The npm package that carries parsa for a Node platform and architecture (optional dependencies
 * of this package; parsa/scripts/npm-packages.mjs builds and publishes them). */
export const nativePackageName = (
  platform = process.platform,
  arch = process.arch,
) => `@appthreat/parsa-${platform}-${arch}`;
