# The two static sites this repo builds. They differ only in the workspace npm
# builds and what the CMS integration targets, so they share one derivation.
{ npmWorkspace }:
{ workspace }:
npmWorkspace {
  pname = "astronaut-cms-${workspace}";

  npmBuildFlags = [
    "--workspace"
    workspace
  ];

  installPhase = ''
    runHook preInstall

    mkdir -p "$out"
    cp -r "${workspace}/dist/." "$out"

    runHook postInstall
  '';
}
