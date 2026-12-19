/**
 * Set by the build (renderer/bundle.mjs): `true` only in the renderer that `bench:scale` builds for itself. The shipped renderer defines it
 * `false`; a bundle that defines nothing, such as a test's, leaves it undeclared, so every use is `typeof __JAI_BENCH__ !== "undefined" && __JAI_BENCH__`.
 */
declare const __JAI_BENCH__: boolean;
