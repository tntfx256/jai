// A module worker started from the page's folder, as pdf.js starts its own: what may it do under the app's CSP? Reports back to the page.
const out = {};
try {
  await WebAssembly.compile(
    new Uint8Array([0, 97, 109 + 0, 109, 1, 0, 0, 0]).map(
      (b, i) => [0, 97, 115, 109, 1, 0, 0, 0][i],
    ),
  );
  out.wasm = "allowed";
} catch (error) {
  out.wasm = "refused: " + String(error.message).slice(0, 100);
}
try {
  new Function("return 1")();
  out.eval = "allowed";
} catch {
  out.eval = "refused";
}
try {
  await fetch(new URL("page.html", self.location.href));
  out.fetch = "allowed";
} catch (error) {
  out.fetch = "refused: " + String(error.message).slice(0, 80);
}
postMessage(out);
