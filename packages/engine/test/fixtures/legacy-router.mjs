import { routers } from "@jai/router-plugin/routers";
import { matchesModelSelection } from "@jai/plugin-api/models";

/** The retired implicit picker, retained only for the pre-plugin regression fixtures. */
export const UNROUTED = Object.freeze({
  ...routers["keywords@1"],
  route: ({ routes, preferred }) =>
    !preferred || preferred === "automatic"
      ? { route: routes[0], reason: "First eligible route" }
      : {
          route: routes.find((route) => matchesModelSelection(route, preferred)),
          reason: "User selected route",
        },
});
