# Installed-runtime tests

`nix build` runs the existing source checks and then `installed.mjs` against the
installed package, after development dependencies have been pruned. It starts the
wrapped executable outside the checkout, with an isolated home and no inherited
build tools or provider credentials. It checks HTTP assets, the built-in modules,
owner activation, toggling a built-in module, and persistence of enabled choices
and a database session across restarts. No model calls are needed.

The build sandbox sets `HOME` to the build directory, and the tests' temporary
folders are made inside it. A test that reads a path back from the app compares
the shortening the app shows (`shortPath`, `~/…`), not the absolute path it
passed in. `installed.mjs` compares whole `ExtensionInfo` records, so a member
added to them belongs there too.
