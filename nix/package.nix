{
  lib,
  stdenv,
  nodejs_24,
  pnpm_10,
  fetchPnpmDeps,
  pnpmConfigHook,
  makeWrapper,
  gitMinimal,
}:
let
  package = lib.importJSON ../package.json;
  runtimePackages = [ nodejs_24 ];
  src = lib.fileset.toSource {
    root = ../.;
    fileset = lib.fileset.unions [
      ../packages
      ../apps
      ../package.json
      ../pnpm-workspace.yaml
      ../pnpm-lock.yaml
      ../tsconfig.base.json
      ../eslint.config.js
      ../vitest.config.ts
      ../.prettierrc.json
      ../.prettierignore
      ../README.md
      ../AGENTS.md
    ];
  };
in
stdenv.mkDerivation (finalAttrs: {
  pname = "pi-pocket";
  inherit (package) version;
  inherit src;

  pnpmDeps = fetchPnpmDeps {
    inherit (finalAttrs) pname version src;
    pnpm = pnpm_10;
    fetcherVersion = 3;
    hash = "sha256-ViK9zVm/IZanX3HtLY8YLRruVqzA/PqTZGmzdf+3AYg=";
  };

  nativeBuildInputs = [
    nodejs_24
    pnpm_10
    pnpmConfigHook
    makeWrapper
    gitMinimal
  ];

  strictDeps = true;
  dontStrip = true;

  buildPhase = ''
    runHook preBuild
    pnpm build
    runHook postBuild
  '';

  __darwinAllowLocalNetworking = true;
  doCheck = true;
  checkPhase = ''
    runHook preCheck
    pnpm check
    pnpm lint
    pnpm test
    runHook postCheck
  '';

  installPhase = ''
    runHook preInstall
    app="$out/share/pi-pocket"
    mkdir -p "$app/packages/shared" "$app/apps/server" "$app/apps/web" "$out/bin"

    cp package.json pnpm-workspace.yaml "$app/"
    cp -r node_modules "$app/"
    cp -r packages/shared/package.json packages/shared/dist "$app/packages/shared/"
    cp -r apps/server/package.json apps/server/dist "$app/apps/server/"
    cp -r apps/web/dist "$app/apps/web/"

    cp -r packages/shared/node_modules "$app/packages/shared/" 2>/dev/null || true
    cp -r apps/server/node_modules "$app/apps/server/" 2>/dev/null || true

    makeWrapper ${lib.getExe nodejs_24} "$out/bin/pi-pocket" \
      --add-flags "$app/apps/server/dist/cli.js" \
      --suffix PATH : "${lib.makeBinPath runtimePackages}"
    runHook postInstall
  '';

  meta = {
    description = "Pi Pocket";
    license = lib.licenses.mit;
    mainProgram = "pi-pocket";
    platforms = lib.platforms.linux ++ lib.platforms.darwin;
  };
})
