// Runtime tests of monitorSwap() against the built package. No chain: the venue is a stub.
const { describe, it: nodeIt } = require('node:test');
const assert = require('node:assert');
const spi = require('../dist/index.js');

// a broken loop fails the test instead of a hang
const it = (name, fn) => nodeIt(name, { timeout: 5_000 }, fn);

const nowSeconds = () => Math.floor(Date.now() / 1000);
const intentOf = (deadline) => ({
  operationId: 'op-1',
  give: { token: '0xaaa', party: '0x111', amount: 1n },
  take: { token: '0xbbb', party: '0x222', amount: 10n },
  ...(deadline === undefined ? {} : { deadline }),
});
const wallet = {};

const loggerOf = () => {
  const lines = { info: [], warn: [], error: [], debug: [] };
  const logger = Object.fromEntries(Object.keys(lines).map((level) => [level, (message) => lines[level].push(message)]));
  return { logger, lines };
};

// answers come in order; a function answer is called (it may throw); the last answer repeats
const venueOf = (...answers) => {
  const venue = {
    venueAddress: '0xvenue',
    calls: 0,
    callTimes: [],
    async swap() { throw new Error('the observer never calls swap()'); },
    async check(w, intent, logger) {
      assert.strictEqual(w, wallet);
      assert.strictEqual(intent.operationId, 'op-1');
      assert.ok(logger);
      const answer = answers[Math.min(this.calls, answers.length - 1)];
      this.calls++;
      this.callTimes.push(Date.now());
      return typeof answer === 'function' ? answer() : answer;
    },
  };
  return venue;
};

const pending = { status: 'pending' };
// a signal that aborts after the test timeout only: it ends a broken loop, so the run cannot hang
const live = () => AbortSignal.timeout(4_000);
// a controller that also aborts after the test timeout
const controller = () => {
  const c = new AbortController();
  setTimeout(() => c.abort(new Error('test timeout')), 4_000).unref();
  return c;
};
const executed = spi.executedSwap('0xexec', 7, 1700000000);
const boom = () => { throw new Error('rpc down'); };

describe('monitorSwap', () => {
  it('returns the execution after pending answers, with 1 check() per poll and nothing sent', async () => {
    const venue = venueOf(pending, pending, executed);
    const { logger, lines } = loggerOf();
    const answer = await spi.monitorSwap(venue, wallet, intentOf(nowSeconds() + 600), logger, { signal: live(), pollIntervalMs: 30 });
    assert.deepStrictEqual(answer, executed);
    assert.strictEqual(venue.calls, 3);
    assert.ok(venue.callTimes[2] - venue.callTimes[0] >= 55, 'waits pollIntervalMs between 2 calls');
    assert.deepStrictEqual(lines.warn, []);
  });

  it('returns a failure as it is, with preparedTransactionId', async () => {
    const failure = spi.failedSwap('not executed before the deadline', '0xprep');
    const venue = venueOf(failure);
    const answer = await spi.monitorSwap(venue, wallet, intentOf(nowSeconds() - 10), loggerOf().logger, { signal: live(), pollIntervalMs: 5 });
    assert.deepStrictEqual(answer, failure);
    assert.strictEqual(venue.calls, 1);
  });

  it('calls check() on the venue, so a class venue keeps this', async () => {
    class Venue {
      constructor() { this.venueAddress = '0xvenue'; this.answer = executed; }
      async swap() { throw new Error('not called'); }
      async check() { return this.answer; }
    }
    assert.deepStrictEqual(await spi.monitorSwap(new Venue(), wallet, intentOf(), loggerOf().logger, { signal: live(), pollIntervalMs: 5 }), executed);
  });

  it('rejects when the venue has no check()', async () => {
    const venue = { venueAddress: '0xvenue', async swap() { throw new Error('not called'); } };
    await assert.rejects(spi.monitorSwap(venue, wallet, intentOf(), loggerOf().logger, { signal: live(), pollIntervalMs: 5 }), /has no check\(\)/);
  });

  it('rejects with the abort reason before the first check() when the signal is already aborted', async () => {
    const venue = venueOf(executed);
    const reason = new Error('shutdown');
    await assert.rejects(spi.monitorSwap(venue, wallet, intentOf(), loggerOf().logger, { signal: AbortSignal.abort(reason), pollIntervalMs: 5 }), (e) => e === reason);
    assert.strictEqual(venue.calls, 0);
  });

  it('stops the wait at once when the signal aborts during a poll', async () => {
    const venue = venueOf(pending);
    const shutdown = controller();
    const reason = new Error('shutdown');
    const started = Date.now();
    setTimeout(() => shutdown.abort(reason), 30);
    await assert.rejects(
      spi.monitorSwap(venue, wallet, intentOf(nowSeconds() + 600), loggerOf().logger, { signal: shutdown.signal, pollIntervalMs: 60_000 }),
      (e) => e === reason,
    );
    assert.ok(Date.now() - started < 5_000, 'does not wait for the poll interval');
    assert.strictEqual(venue.calls, 1);
  });

  it('calls check() again after it throws, with 1 warning for a run of failures', async () => {
    const venue = venueOf(boom, boom, boom, executed);
    const { logger, lines } = loggerOf();
    const answer = await spi.monitorSwap(venue, wallet, intentOf(nowSeconds() + 600), logger, { signal: live(), pollIntervalMs: 5 });
    assert.deepStrictEqual(answer, executed);
    assert.strictEqual(venue.calls, 4);
    assert.strictEqual(lines.warn.length, 1);
    assert.match(lines.warn[0], /op-1.*rpc down/);
    assert.strictEqual(lines.debug.length, 2);
  });

  it('warns again for a new run of failures after a good read', async () => {
    const venue = venueOf(boom, pending, boom, executed);
    const { logger, lines } = loggerOf();
    await spi.monitorSwap(venue, wallet, intentOf(nowSeconds() + 600), logger, { signal: live(), pollIntervalMs: 5 });
    assert.strictEqual(lines.warn.length, 2);
  });

  it('rejects with SwapOutcomeUnknownError when check() still throws graceMs after the deadline', async () => {
    const venue = venueOf(boom);
    const error = await spi.monitorSwap(venue, wallet, intentOf(nowSeconds() - 1), loggerOf().logger, { signal: live(), pollIntervalMs: 5, graceMs: 50 })
      .then(() => assert.fail('resolved'), (e) => e);
    assert.ok(error instanceof spi.SwapOutcomeUnknownError);
    assert.ok(error instanceof Error);
    assert.strictEqual(error.name, 'SwapOutcomeUnknownError');
    assert.strictEqual(error.operationId, 'op-1');
    assert.strictEqual(error.cause.message, 'rpc down');
    assert.match(error.message, /op-1.*unknown.*still fails: rpc down 50 ms after the deadline/);
  });

  it('rejects with SwapOutcomeUnknownError when check() still answers pending graceMs after the deadline', async () => {
    const venue = venueOf(pending);
    const error = await spi.monitorSwap(venue, wallet, intentOf(nowSeconds() - 1), loggerOf().logger, { signal: live(), pollIntervalMs: 5, graceMs: 50 })
      .then(() => assert.fail('resolved'), (e) => e);
    assert.ok(error instanceof spi.SwapOutcomeUnknownError);
    assert.strictEqual(error.cause, undefined);
    assert.match(error.message, /still answers pending/);
  });

  it('calls check() through the grace, then rejects once graceMs after the deadline has passed', async () => {
    const venue = venueOf(pending);
    const deadline = nowSeconds() + 1;
    const error = await spi.monitorSwap(venue, wallet, intentOf(deadline), loggerOf().logger, { signal: live(), pollIntervalMs: 5, graceMs: 50 })
      .then(() => assert.fail('resolved'), (e) => e);
    assert.ok(error instanceof spi.SwapOutcomeUnknownError);
    assert.ok(Date.now() > deadline * 1000 + 50, 'not before the grace ends');
    assert.ok(venue.calls > 5, `calls ${venue.calls}`);
  });

  it('keeps the grace: a pending answer just after the deadline is read again', async () => {
    const venue = venueOf(pending, pending, executed);
    const answer = await spi.monitorSwap(venue, wallet, intentOf(nowSeconds() - 1), loggerOf().logger, { signal: live(), pollIntervalMs: 5, graceMs: 60_000 });
    assert.deepStrictEqual(answer, executed);
  });

  it('without intent.deadline, a failing check() is called until the signal aborts', async () => {
    const venue = venueOf(boom);
    const shutdown = controller();
    const reason = new Error('shutdown');
    const watching = spi.monitorSwap(venue, wallet, intentOf(), loggerOf().logger, { signal: shutdown.signal, pollIntervalMs: 5, graceMs: 0 });
    await new Promise((resolve) => setTimeout(resolve, 60));
    shutdown.abort(reason);
    await assert.rejects(watching, (e) => e === reason);
    assert.ok(venue.calls >= 3, `calls ${venue.calls}`);
  });

  it('removes its abort listener after each poll', async () => {
    const venue = venueOf(pending, pending, pending, executed);
    const shutdown = controller();
    let added = 0;
    let removed = 0;
    const { addEventListener, removeEventListener } = shutdown.signal;
    shutdown.signal.addEventListener = function (...args) { added++; return addEventListener.apply(this, args); };
    shutdown.signal.removeEventListener = function (...args) { removed++; return removeEventListener.apply(this, args); };
    await spi.monitorSwap(venue, wallet, intentOf(), loggerOf().logger, { signal: shutdown.signal, pollIntervalMs: 5 });
    assert.strictEqual(added, 3);
    assert.strictEqual(removed, 3);
  });
});
