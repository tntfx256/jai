// A shared worker: answers every message on every port with "pong".
self.onconnect = (event) => {
  const port = event.ports[0];
  port.onmessage = () => port.postMessage("pong");
};
