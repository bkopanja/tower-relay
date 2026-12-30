// HTTP client for the Unraid API that can trust one self-signed certificate by its fingerprint.
import http from 'node:http';
import https from 'node:https';
import { connect } from 'node:tls';

const TIMEOUT_MS = 15_000;
const normalize = (fingerprint) => (fingerprint ?? '').replace(/[^0-9a-f]/gi, '').toUpperCase();

/** Verifies the certificate before the socket is handed over, so the API key is never sent to a server that fails the check. */
function createAgent(fingerprint) {
  const pin = normalize(fingerprint);
  const agent = new https.Agent({ keepAlive: false });
  agent.createConnection = (options, done) => {
    const socket = connect({ ...options, servername: options.servername ?? '', rejectUnauthorized: false });
    const fail = (e) => done(e);
    socket.once('error', fail);
    socket.once('secureConnect', () => {
      const seen = socket.getPeerCertificate().fingerprint256;
      if (socket.authorized || (pin && normalize(seen) === pin)) {
        socket.off('error', fail);
        done(null, socket);
        return;
      }
      const what = pin ? 'is not the one in UNRAID_CERT_FINGERPRINT' : 'is not trusted';
      socket.destroy();
      done(new Error(`The server certificate ${what}. If this is your server, set UNRAID_CERT_FINGERPRINT=${seen}`));
    });
  };
  return agent;
}

export function createUnraidClient({ url, apiKey, fingerprint }) {
  const secure = url.startsWith('https:');
  const agent = secure ? createAgent(fingerprint) : undefined;

  return function gql(query) {
    return new Promise((resolve, reject) => {
      const body = JSON.stringify({ query });
      const req = (secure ? https : http).request(
        `${url}/graphql`,
        {
          method: 'POST',
          agent,
          headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'x-api-key': apiKey },
          signal: AbortSignal.timeout(TIMEOUT_MS),
        },
        async (res) => {
          try {
            let raw = '';
            res.setEncoding('utf8');
            for await (const chunk of res) raw += chunk;
            const status = res.statusCode ?? 0;
            if (status === 401 || status === 403) throw new Error('API key rejected');
            if (status >= 300 && status < 400) throw new Error(`UNRAID_URL redirects to ${new URL(res.headers.location ?? '/', url).origin}. Set UNRAID_URL to that address`);
            if (status < 200 || status >= 300) throw new Error(`HTTP ${status}`);
            const json = JSON.parse(raw);
            if (!json.data) throw new Error(json.errors?.[0]?.message ?? 'Empty response');
            resolve(json.data);
          } catch (e) {
            reject(e);
          }
        },
      );
      req.on('error', (e) => reject(e.name === 'AbortError' || e.name === 'TimeoutError' ? new Error('The server did not respond in time') : e));
      req.end(body);
    });
  };
}
