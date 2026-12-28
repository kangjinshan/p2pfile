import { createSignalServer } from './signal.js';

const host = process.env.HOST || '127.0.0.1';
const port = Number(process.env.PORT || 8787);
const server = createSignalServer();

server.listen(port, host, () => {
  console.log(`P2PFile signaling listening on ${host}:${server.address().port}`);
});

for (const event of ['SIGTERM', 'SIGINT']) {
  process.once(event, () => server.shutdown());
}
