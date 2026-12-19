import type { Platform } from "@jai/phone-ui/parts";

/** The system the page runs on, from the web view's user agent (the two systems draw their own bars). */
export const platformOf = (userAgent: string = navigator.userAgent): Platform =>
  /Android/i.test(userAgent) ? "android" : "ios";
