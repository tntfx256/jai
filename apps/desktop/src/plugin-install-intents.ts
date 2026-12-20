import { randomUUID } from "node:crypto";
import { parseInstallLink, type InstallLink } from "@jai/plugin-api/marketplace-links";

const MAX_PENDING = 16;
export type InstallIntent = InstallLink & { requestId: string };
/** Native open-url and second-instance events can arrive before app/renderer readiness. No installation is performed here. */
export class InstallIntents {
  readonly #pending: InstallIntent[] = [];
  #renderer: string | null = null;
  #delivered: string | null = null;
  offer(url: unknown): boolean {
    const link = parseInstallLink(url);
    if (!link) return false;
    if (this.#pending.some((intent) => intent.id === link.id && intent.kind === link.kind))
      return true;
    if (this.#pending.length >= MAX_PENDING) return false;
    this.#pending.push({ ...link, requestId: randomUUID() });
    return true;
  }
  /** Called by the host after the trusted renderer's readiness handshake, never by a website. */
  ready(renderer: string): void {
    if (!renderer || renderer.length > 128) throw new Error("Invalid renderer session");
    if (this.#renderer !== renderer) {
      this.#renderer = renderer;
      this.#delivered = null;
    }
  }
  detach(renderer: string): void {
    if (this.#renderer === renderer) {
      this.#renderer = null;
      this.#delivered = null;
    }
  }
  next(renderer: string, known: (link: InstallLink) => boolean): InstallIntent | null {
    if (this.#renderer !== renderer || this.#delivered) return null;
    while (this.#pending.length) {
      const intent = this.#pending[0];
      if (!known(intent)) {
        this.#pending.shift();
        continue;
      }
      this.#delivered = intent.requestId;
      return { ...intent };
    }
    return null;
  }
  /** Acknowledge closing the confirmation sheet, whether the user approved or cancelled. */
  acknowledge(renderer: string, requestId: string): boolean {
    if (
      this.#renderer !== renderer ||
      this.#delivered !== requestId ||
      this.#pending[0]?.requestId !== requestId
    )
      return false;
    this.#pending.shift();
    this.#delivered = null;
    return true;
  }
}
