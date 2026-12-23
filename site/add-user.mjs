// Prints a SITE_USERS entry for a new account.
// usage: node site/add-user.mjs <username>   (asks for the password)
import { scryptSync, randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';

const name = process.argv[2];
if (!name || name.includes(':') || name.includes(',')) {
  console.error('usage: node add-user.mjs <username>');
  process.exit(1);
}
const rl = createInterface({ input: process.stdin, output: process.stderr });
rl.question('Password: ', (password) => {
  rl.close();
  if (password.length < 10) {
    console.error('Use at least 10 characters.');
    process.exit(1);
  }
  const salt = randomBytes(16).toString('hex');
  console.log(`${name}:${salt}:${scryptSync(password, salt, 64).toString('hex')}`);
});
