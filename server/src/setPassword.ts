// Sets the Producer dashboard password and signs out every session.
//   KONRYU_PASSWORD=... node src/setPassword.ts     (or run it in a terminal to be asked)
import { Db } from './db.ts';
import { setPassword } from './auth.ts';

async function ask(question: string): Promise<string> {
    process.stderr.write(question);
    process.stdin.setRawMode?.(true);
    process.stdin.resume();
    process.stdin.setEncoding('utf8');
    let value = '';
    return new Promise((resolve, reject) => {
        process.stdin.on('data', (chunk: string) => {
            for (const ch of chunk) {
                if (ch === '\r' || ch === '\n') {
                    process.stdin.setRawMode?.(false);
                    process.stdin.pause();
                    process.stderr.write('\n');
                    return resolve(value);
                }
                if (ch === '\u0003') return reject(new Error('cancelled'));
                if (ch === '\u007f') value = value.slice(0, -1);
                else value += ch;
            }
        });
    });
}

const db = new Db(process.env.DB_PATH ?? 'konryu.sqlite');
const password = process.env.KONRYU_PASSWORD || (await ask('New dashboard password: '));
await setPassword(db, password);
console.log('Password set. Restart is not needed; existing sessions were signed out.');
