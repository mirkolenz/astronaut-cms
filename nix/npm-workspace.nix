# What every derivation of this repo's npm workspace shares: the pinned Node.js,
# the dependencies of the lockfile and the whole source tree.
{
  buildNpmPackage,
  importNpmLock,
  nodejs,
}:
args:
buildNpmPackage (
  finalAttrs:
  {
    inherit (finalAttrs.npmDeps) version;
    inherit nodejs;
    inherit (importNpmLock) npmConfigHook;
    npmDeps = importNpmLock { npmRoot = finalAttrs.src; };

    src = ../.;
  }
  // args
)
