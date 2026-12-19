// The screens' entry: loaded by the page (app/main.ts) once it knows the app was not launched for the self-test, so `window.jaiPhone`
// (the bridge client) and `window.jaiPhoneBoot` are there.
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { initializeAppearance } from "./appearance.ts";
import { startNavigation } from "./nav.ts";
import { trackViewport } from "./viewport.ts";
import { createPhoneState, PhoneContext } from "./state.ts";

initializeAppearance();
startNavigation();
trackViewport();
const state = createPhoneState(window.jaiPhone);
createRoot(document.getElementById("root")!).render(
  <PhoneContext.Provider value={state}>
    <App />
  </PhoneContext.Provider>,
);
