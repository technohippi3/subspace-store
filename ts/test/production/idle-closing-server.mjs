// A separate-process HTTP server that closes a keep-alive connection after it
// has been idle for the given milliseconds, as a server keep-alive timeout does.
// It answers every request with a pending acknowledgment and prints its port.
import { createServer } from "node:http";
const idle = Number(process.argv[2] ?? 100);
const server = createServer((request, response) => {
  const socket = request.socket;
  clearTimeout(socket.idle);
  request.resume();
  request.on("end", () => {
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end('{"acknowledged":true}', () => { socket.idle = setTimeout(() => socket.destroy(), idle); });
  });
});
server.listen(0, "127.0.0.1", () => console.log(server.address().port));
