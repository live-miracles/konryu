// Child processes and free ports for the checks in this folder.
import { spawn } from 'node:child_process';
import dgram from 'node:dgram';
import net from 'node:net';

// Each child leads its own process group, so stopping it takes its helpers too.
const children = [];
process.on('exit', () => children.forEach(stop));
for (const signal of ['SIGHUP', 'SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(1));

// Stops every child and waits for them to exit.
export async function stopAll() {
    children.forEach(stop);
    await Promise.all(children.map((c) => c.done));
}

export function start(command, argv, options) {
    const child = spawn(command, argv, { ...options, detached: true });
    child.done = new Promise((resolve) => child.once('exit', resolve).once('error', resolve));
    children.push(child);
    return child;
}

export function stop(child) {
    try {
        process.kill(-child.pid, 'SIGKILL');
    } catch {
        // already gone
    }
}

export const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

export async function freePort() {
    const s = net.createServer();
    const port = await listen(s);
    await new Promise((resolve) => s.close(resolve));
    return port;
}

export async function freeUdpPort() {
    const s = dgram.createSocket('udp4');
    const port = await new Promise((resolve) => s.bind(0, '127.0.0.1', () => resolve(s.address().port)));
    await new Promise((resolve) => s.close(resolve));
    return port;
}
