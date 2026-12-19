// A dedicated worker: answers every message with "pong".
self.onmessage = () => self.postMessage("pong");
