# choco-pi

Runs choco-pi coding sessions in Pi Roam. The plugin is optional and in development: it is not part of the choco-pi
profile, and nothing installs it for you. This version only checks that Pi Roam is a supported version.

## Install

Start your Pi, then run one of these:

```sh
choco-pi self roam install
pi-roam plugin install <checkout>/packages/choco-pi-roam
```

`choco-pi self roam status` says whether the plugin is installed, and `choco-pi self roam remove` removes it.

## Versions

Pi and Pi Roam share one version, and minor releases can break plugins. The plugin supports the same range as
choco-pi's Pi and refuses to load on any other Pi Roam; the reason is in Pi Roam's server log (`pi-roam paths` names it).

## Development

The package has no runtime dependencies: Pi Roam refuses imports of workspace packages, which live outside
`node_modules`. `@earendil-works/pi-roam` is a development dependency for its types and tests, and an optional peer.
Both are needed: with the optional peer alone, pnpm installs Pi Roam for every user.
