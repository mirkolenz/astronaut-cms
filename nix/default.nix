{ inputs, ... }:
{
  imports = [
    inputs.treefmt-nix.flakeModule
  ];
  systems = [
    "aarch64-darwin"
    "aarch64-linux"
    "x86_64-linux"
  ];

  perSystem =
    {
      pkgs,
      config,
      ...
    }:
    let
      nodejs = pkgs.nodejs_26;
      npmWorkspace = pkgs.callPackage ./npm-workspace.nix { inherit nodejs; };
      site = pkgs.callPackage ./site.nix { inherit npmWorkspace; };
    in
    {
      packages = {
        docs = site { workspace = "docs"; };
        demo = site { workspace = "demo"; };
        release-env = nodejs;
      };
      checks = {
        inherit (config.packages) docs demo;
      }
      // pkgs.callPackages ./ci.nix { inherit npmWorkspace; };
      devShells.default = pkgs.callPackage ./shell.nix {
        inherit nodejs;
        treefmt = config.treefmt.build.wrapper;
      };
      treefmt = {
        projectRootFile = "flake.nix";
        settings.global.excludes = [ "CHANGELOG.md" ];
        programs = {
          nixfmt.enable = true;
          oxfmt.enable = true;
        };
      };
    };
}
