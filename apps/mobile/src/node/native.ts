// The phone's native side (Swift on iPhone, Java on Android), as the aliases see it. The aliases that need it (`node:http`'s loopback
// listener) take it from here, so they run in Node tests with a fake and on a phone with the real plugin (step 3, P2).
export interface PhoneNative {
  call(method: string, args?: Record<string, unknown>): Promise<Record<string, any>>;
  on(name: string, handler: (event: any) => void): void;
}

let current: PhoneNative | undefined;

export function setNative(native: PhoneNative | undefined): void {
  current = native;
}

export function phoneNative(): PhoneNative {
  if (!current) throw new Error("The phone's native side is not connected.");
  return current;
}
