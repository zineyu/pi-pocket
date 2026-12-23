{
  lib,
  stdenv,
  nodejs_24,
  pnpm_10,
  fetchPnpmDeps,
  pnpmConfigHook,
  makeWrapper,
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
  pname = "pi-pocket-v2";
  inherit (package) version;
  inherit src;

  pnpmDeps = fetchPnpmDeps {
    inherit (finalAttrs) pname version src;
    pnpm = pnpm_10;
    fetcherVersion = 3;
    hash = "sha256-cQblot+iB+41xnl4ltzNtq8FB6pywQFixyr1u15L/mo=";
  };

  nativeBuildInputs = [
    nodejs_24
    pnpm_10
    pnpmConfigHook
    makeWrapper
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
    app="$out/share/pi-pocket-v2"
    mkdir -p "$app/packages/shared" "$app/apps/server" "$app/apps/web" "$out/bin"

    cp package.json pnpm-workspace.yaml "$app/"
    cp -r node_modules "$app/"
    cp -r packages/shared/package.json packages/shared/dist "$app/packages/shared/"
    cp -r apps/server/package.json apps/server/dist "$app/apps/server/"
    cp -r apps/web/dist "$app/apps/web/"

    cp -r packages/shared/node_modules "$app/packages/shared/" 2>/dev/null || true
    cp -r apps/server/node_modules "$app/apps/server/" 2>/dev/null || true

    makeWrapper ${lib.getExe nodejs_24} "$out/bin/pi-pocket-v2" \
      --add-flags "$app/apps/server/dist/index.js" \
      --suffix PATH : "${lib.makeBinPath runtimePackages}"
    runHook postInstall
  '';

  meta = {
    description = "Pi Pocket v2";
    license = lib.licenses.mit;
    mainProgram = "pi-pocket-v2";
    platforms = lib.platforms.linux ++ lib.platforms.darwin;
  };
})
