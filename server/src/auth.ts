// Producer login: one dashboard password (scrypt), session cookies stored only as
// SHA-256 hashes, and a per-IP limit on failed logins. Adapted from bunryu's auth.
import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type { Db } from './db.ts';

const SESSION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const MIN_PASSWORD_LENGTH = 12;
const LOGIN_WINDOW_MS = 60_000;
const LOGIN_MAX_FAILURES = 5;
const LOGIN_BLOCK_MS = 5 * 60_000;
export const COOKIE = 'konryu_session';

function scrypt(password: string, salt: string): Promise<Buffer> {
    return new Promise((resolve, reject) =>
        crypto.scrypt(password, salt, 32, (err, key) => (err ? reject(err) : resolve(key))),
    );
}

const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

export async function setPassword(db: Db, password: string): Promise<void> {
    if (password.length < MIN_PASSWORD_LENGTH) throw new Error(`password must be at least ${MIN_PASSWORD_LENGTH} characters`);
    const salt = crypto.randomBytes(16).toString('hex');
    db.set('password', `${salt}:${(await scrypt(password, salt)).toString('hex')}`);
    db.sql.exec('DELETE FROM producer_sessions');
}

async function checkPassword(db: Db, password: string): Promise<boolean> {
    const stored = db.get('password');
    if (!stored) return false;
    const [salt, hash] = stored.split(':');
    const got = await scrypt(password, salt);
    const want = Buffer.from(hash, 'hex');
    return want.length === got.length && crypto.timingSafeEqual(want, got);
}

export function parseCookies(header: string | undefined): Record<string, string> {
    const out: Record<string, string> = {};
    for (const part of (header ?? '').split(';')) {
        const i = part.indexOf('=');
        if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
    }
    return out;
}

export class Auth {
    private failures = new Map<string, { count: number; windowStart: number; blockedUntil: number }>();

    private readonly db: Db;

    constructor(db: Db) {
        this.db = db;
    }

    hasPassword(): boolean {
        return this.db.get('password') !== undefined;
    }

    validSession(token: string | undefined): boolean {
        if (!token) return false;
        const row = this.db.sql
            .prepare('SELECT expires_at FROM producer_sessions WHERE token_hash = ?')
            .get(sha256(token)) as { expires_at: number } | undefined;
        return !!row && row.expires_at > Date.now();
    }

    sessionFromRequest(req: { headers: { cookie?: string } }): boolean {
        return this.validSession(parseCookies(req.headers.cookie)[COOKIE]);
    }

    async login(ip: string, password: string): Promise<{ token?: string; error?: string; status: number }> {
        const now = Date.now();
        const f = this.failures.get(ip);
        if (f && f.blockedUntil > now) return { status: 429, error: 'too many attempts, try again in a few minutes' };
        if (!(await checkPassword(this.db, password))) {
            const st = f && now - f.windowStart < LOGIN_WINDOW_MS ? f : { count: 0, windowStart: now, blockedUntil: 0 };
            st.count++;
            if (st.count >= LOGIN_MAX_FAILURES) st.blockedUntil = now + LOGIN_BLOCK_MS;
            this.failures.set(ip, st);
            if (this.failures.size > 10_000) this.failures.clear();
            return { status: 401, error: 'wrong password' };
        }
        this.failures.delete(ip);
        const token = crypto.randomBytes(32).toString('base64url');
        this.db.sql.prepare('DELETE FROM producer_sessions WHERE expires_at < ?').run(now);
        this.db.sql
            .prepare('INSERT INTO producer_sessions (token_hash, expires_at) VALUES (?, ?)')
            .run(sha256(token), now + SESSION_MAX_AGE_MS);
        return { status: 200, token };
    }

    logout(token: string | undefined): void {
        if (token) this.db.sql.prepare('DELETE FROM producer_sessions WHERE token_hash = ?').run(sha256(token));
    }

    cookie(token: string, secure: boolean): string {
        return `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_MAX_AGE_MS / 1000}${secure ? '; Secure' : ''}`;
    }

    require = (req: Request, res: Response, next: NextFunction): void => {
        if (this.sessionFromRequest(req)) return next();
        res.status(401).json({ error: 'login required' });
    };
}
