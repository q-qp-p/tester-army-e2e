# @e2e-dev/dom

The [`e2e`](https://www.npmjs.com/package/e2e) browser engines use this
internal package to read pages, build the observation tree, and hold a page
still for a screenshot.

Do not depend on it. It has no documented API and no stability promise; any
release can change or remove anything. An engine depends on one exact version
of it, and installing the engine installs that version.
