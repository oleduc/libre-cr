// A client for Marionette, the automation protocol built into Firefox: what
// geckodriver speaks to it. The newer WebDriver BiDi can't open extension pages.
//
// A message is `<length>:<json>`: `[0, id, command, params]` one way and
// `[1, id, error, result]` the other.

import { connect, type Socket } from "node:net";

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void };

export class Marionette {
  private buffer = Buffer.alloc(0);
  private lastId = 0;
  private pending = new Map<number, Pending>();

  private constructor(private socket: Socket) {
    socket.on("data", (chunk) => this.read(chunk));
    socket.on("close", () => {
      for (const p of this.pending.values()) p.reject(new Error("Firefox closed the connection"));
      this.pending.clear();
    });
  }

  /** Connects once Firefox listens, which takes it a while on a busy machine. */
  static async connect(port: number, timeoutMs = 30_000): Promise<Marionette> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const socket = await new Promise<Socket | null>((resolve) => {
        const s = connect(port, "127.0.0.1", () => resolve(s));
        s.once("error", () => resolve(null));
      });
      if (socket) {
        socket.on("error", () => {}); // "close" follows
        return new Marionette(socket);
      }
      if (Date.now() > deadline) throw new Error("Firefox did not start");
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  async send<T = { value: unknown }>(command: string, params: object = {}): Promise<T> {
    const id = ++this.lastId;
    const json = JSON.stringify([0, id, command, params]);
    return new Promise<T>((resolve, reject) => {
      // "close" has been, and will reject nothing sent after it. A write that
      // fails makes it follow.
      if (this.socket.destroyed) {
        reject(new Error("Firefox closed the connection"));
        return;
      }
      this.pending.set(id, { resolve: resolve as Pending["resolve"], reject });
      this.socket.write(`${Buffer.byteLength(json)}:${json}`);
    });
  }

  close(): void {
    this.socket.destroy();
  }

  private read(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const colon = this.buffer.indexOf(":");
      if (colon < 0) return;
      const end = colon + 1 + Number(this.buffer.subarray(0, colon));
      if (this.buffer.length < end) return;
      const message: unknown = JSON.parse(this.buffer.subarray(colon + 1, end).toString());
      this.buffer = this.buffer.subarray(end);
      if (!Array.isArray(message)) continue; // the greeting
      const [, id, error, result] = message;
      const waiting = this.pending.get(id);
      this.pending.delete(id);
      if (error) waiting?.reject(new Error(`${error.error}: ${error.message}`));
      else waiting?.resolve(result);
    }
  }
}
