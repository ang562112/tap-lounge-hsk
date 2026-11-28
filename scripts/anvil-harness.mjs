// Starts a local Anvil node for tests. Lives outside test/ so `node --test` does not run it as a test file.
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

async function freePort() {
  const reservation = createServer();
  await new Promise((resolve) => reservation.listen(0, '127.0.0.1', resolve));
  const { port } = reservation.address();
  await new Promise((resolve) => reservation.close(resolve));
  return port;
}

/** Returns { url, stop } once the node answers eth_chainId, or null if it did not start within the timeout. */
export async function startAnvil(extraArgs = [], { timeoutMs = 10_000 } = {}) {
  const port = await freePort();
  const binary = fileURLToPath(new URL('../node_modules/@foundry-rs/anvil/bin.mjs', import.meta.url));
  const child = spawn(process.execPath, [binary, '--host', '127.0.0.1', '--port', String(port), '--silent', ...extraArgs],
    { stdio: 'ignore' });
  let exited = false;
  child.on('exit', () => { exited = true; });
  const stop = () => { if (!exited) child.kill('SIGTERM'); };
  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && !exited) {
    try {
      const response = await fetch(url, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
        signal: AbortSignal.timeout(2_000),
      });
      if (response.ok && (await response.json()).result) return { url, stop };
    } catch { /* not listening yet */ }
    await delay(150);
  }
  stop();
  return null;
}

/**
 * Polls for a receipt. viem's waitForTransactionReceipt waits for a new block number before retrying, and an
 * automining Anvil can publish the block number a moment before the receipt, then never mine another block.
 */
export async function receiptOf(client, hash, { timeoutMs = 120_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try { return await client.getTransactionReceipt({ hash }); }
    catch (error) { if (error.name !== 'TransactionReceiptNotFoundError' || Date.now() > deadline) throw error; }
    await delay(50);
  }
}
