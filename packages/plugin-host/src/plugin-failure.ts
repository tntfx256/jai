/**
 * Why a plugin that is turned on is not working. Only these codes are kept and shown: a plugin's own error text is
 * untrusted and may hold a key or private content.
 */
export type PluginFailure =
  | "start-failed"
  | "start-timeout"
  | "stopped"
  | "protocol"
  | "call-failed"
  | "provider-review"
  | "reserved-name"
  | "not-accepted";

/** A host adapter's refusal that has its own explanation. */
export class PluginRefusal extends Error {
  readonly reason: PluginFailure;
  constructor(reason: PluginFailure, message: string) {
    super(message);
    this.name = "PluginRefusal";
    this.reason = reason;
  }
}
