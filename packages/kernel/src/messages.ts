/**
 * Bounded store of everything the ghost said, keyed by message id, with cached audio.
 * Speech is requested by id, so a client can only make the kernel voice text the kernel wrote.
 */

import type { GhostMessage } from "./types.js";

export class MessageStore {
  readonly #entries = new Map<string, { message: GhostMessage; audio?: { audio: Uint8Array; mimeType: string } }>();

  constructor(readonly capacity = 500) {}

  put(message: GhostMessage): void {
    this.#entries.delete(message.id);
    this.#entries.set(message.id, { message });
    while (this.#entries.size > this.capacity) {
      const oldest = this.#entries.keys().next();
      if (oldest.done) break;
      this.#entries.delete(oldest.value);
    }
  }

  get(id: string): GhostMessage | undefined {
    return this.#entries.get(id)?.message;
  }

  getAudio(id: string): { audio: Uint8Array; mimeType: string } | undefined {
    return this.#entries.get(id)?.audio;
  }

  setAudio(id: string, audio: { audio: Uint8Array; mimeType: string }): void {
    const entry = this.#entries.get(id);
    if (entry !== undefined) entry.audio = audio;
  }

  /** Most recent last. */
  recent(limit = 50): GhostMessage[] {
    return [...this.#entries.values()].slice(-limit).map((e) => e.message);
  }
}
