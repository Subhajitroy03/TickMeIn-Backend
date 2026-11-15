/**
 * Generates ADMIN_PASSWORD_HASH (bcrypt, cost 12).
 *   npm run hash-password            -> prompts without echoing
 * Never pass the password as a CLI argument (it would land in shell history).
 */
import bcrypt from 'bcryptjs';
import readline from 'node:readline';

function promptHidden(question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const w = rl as unknown as { _writeToOutput: (s: string) => void };
    let muted = false;
    const original = w._writeToOutput.bind(rl);
    w._writeToOutput = (s: string) => { if (!muted) original(s); };
    rl.question(question, (answer) => { rl.close(); process.stdout.write('\n'); resolve(answer); });
    muted = true;
  });
}

async function main() {
  const pw = await promptHidden('Admin password (min 12 chars): ');
  if (pw.length < 12) { console.error('Password must be at least 12 characters.'); process.exit(1); }
  const again = await promptHidden('Repeat password: ');
  if (pw !== again) { console.error('Passwords do not match.'); process.exit(1); }
  const hash = await bcrypt.hash(pw, 12);
  console.log('\nAdd this to your environment (single quotes are required in .env files because the hash contains "$"):\n');
  console.log(`ADMIN_PASSWORD_HASH='${hash}'\n`);
}
main();
