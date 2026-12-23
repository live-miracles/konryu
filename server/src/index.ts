// Konryu control plane: Producer dashboard, Translator pages, and the reconcile loop that
// drives MediaMTX and the mixer.
import http from 'node:http';
import express from 'express';
import { Auth, setPassword } from './auth.ts';
import { loadConfig } from './config.ts';
import { Db } from './db.ts';
import { MediaMtx, Mixer } from './clients.ts';
import { Live } from './live.ts';
import { mountRoutes } from './api.ts';
import { attachWebSockets } from './ws.ts';

const cfg = loadConfig();
const db = new Db(cfg.dbPath);
const auth = new Auth(db);

if (!auth.hasPassword() && process.env.KONRYU_PASSWORD) {
    await setPassword(db, process.env.KONRYU_PASSWORD);
    console.log('Dashboard password set from KONRYU_PASSWORD.');
}
if (!auth.hasPassword()) {
    console.warn('No dashboard password yet: set KONRYU_PASSWORD or run `npm run set-password`.');
}

const live = new Live(db, new MediaMtx(cfg.mediamtxApi), new Mixer(cfg.mixerUrl, cfg.mixerToken));

const app = express();
app.disable('x-powered-by');
if (cfg.trustProxy) app.set('trust proxy', 'loopback');
app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; media-src 'self' blob:; worker-src 'self' blob:; connect-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-ancestors 'none'",
    );
    next();
});
mountRoutes(app, cfg, db, live, auth);

const pub = new URL('../public/', import.meta.url).pathname;
app.get('/t/:token', (_req, res) => res.sendFile('translator.html', { root: pub }));
app.use(express.static(pub, { index: 'index.html' }));
app.use('/vendor', express.static(new URL('../node_modules/hls.js/dist/', import.meta.url).pathname));
app.use('/vendor/fonts', express.static(new URL('../node_modules/@fontsource-variable/inter/files/', import.meta.url).pathname));

const server = http.createServer(app);
attachWebSockets(server, cfg, db, live, auth);

await live.adoptExistingForwards();
live.start();
server.listen(cfg.port, cfg.bind, () => console.log(`konryu listening on http://${cfg.bind}:${cfg.port}`));

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => {
        live.stop();
        server.close();
        process.exit(0);
    });
}
