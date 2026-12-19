// What the web views' Workers lack: Safari 17 has no async iteration of a ReadableStream, which the providers' code uses on a reply's body.
const proto = ReadableStream.prototype as any;
if (!proto[Symbol.asyncIterator])
  proto[Symbol.asyncIterator] = async function* (this: ReadableStream<Uint8Array>) {
    const reader = this.getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        yield value;
      }
    } finally {
      reader.releaseLock();
    }
  };
