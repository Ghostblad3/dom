/**
 * Virtual clock with idle time skipping (packages/dom/src/window/clock.ts).
 *
 * Specs:
 *   HTML Standard — Timers: https://html.spec.whatwg.org/#timers (timer initialisation steps,
 *     https://html.spec.whatwg.org/#timer-initialisation-steps; ordering by due time then
 *     creation, "run steps after a timeout": https://html.spec.whatwg.org/#run-steps-after-a-timeout)
 *   HTML Standard — Event loop processing model (what runs before a 0 ms timer's task):
 *     https://html.spec.whatwg.org/multipage/webappapis.html#event-loop-processing-model
 *   Node.js — class Timeout (ref/unref/hasRef/refresh/close/Symbol.toPrimitive):
 *     https://nodejs.org/api/timers.html#class-timeout
 *   High Resolution Time — performance.now(): https://w3c.github.io/hr-time/#dom-performance-now
 *   User Timing — performance.mark() and measure():
 *     https://w3c.github.io/user-timing/#dom-performance-mark,
 *     https://w3c.github.io/user-timing/#dom-performance-measure
 *   ECMAScript — the Date constructor (new Date(...), and Date() called as a function, which
 *     returns ToDateString(now)): https://tc39.es/ecma262/#sec-date-constructor,
 *     https://tc39.es/ecma262/#sec-todatestring
 *
 * The clock is installed on a scratch object standing in for a test file's global, so the
 * Vitest worker's own timers are never replaced. `virtualDate` is driven by a clock whose real
 * time is frozen (FrozenClock), so a second boundary is crossed only when a test moves it.
 * Time zone changes happen in a child process: `process.env.TZ` does not reach a worker thread.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { VirtualClock, installClock, virtualDate, type InstalledClock } from "@ctrl/dom/internal";
import {
  canSkipZeroDelayWait,
  foreignImmediatesPending,
  loopTurn,
  queueUserAgentTask,
  skipZeroDelayWait,
  yieldZeroDelay,
  YIELD_BEHIND_IMMEDIATES,
  YIELD_IDLE,
  YIELD_TIMER,
  type YieldEnd,
} from "../../src/window/clock.ts";

type G = {
  setTimeout: (
    cb: (...a: unknown[]) => void,
    ms?: number,
    ...args: unknown[]
  ) => { hasRef(): boolean; ref(): unknown; unref(): unknown; refresh(): unknown };
  setInterval: (cb: (...a: unknown[]) => void, ms?: number) => unknown;
  clearTimeout: (h: unknown) => void;
  clearInterval: (h: unknown) => void;
  Date: DateConstructor;
  performance: Performance;
};

let installed: InstalledClock | null = null;

function setup(skip: boolean): G {
  const global = { Date, performance } as unknown as G & Record<PropertyKey, unknown>;
  installed = installClock(new VirtualClock({ skip }), global as unknown as Record<PropertyKey, unknown>);
  return global;
}

afterEach(() => {
  installed?.uninstall();
  installed = null;
  vi.restoreAllMocks();
});

const sleep = (g: G, ms: number) => new Promise<void>((resolve) => g.setTimeout(() => resolve(), ms));
const runNode = promisify(execFile);

describe("real-time mode (timeSkip: false) — https://html.spec.whatwg.org/#timers", () => {
  test("timers fire in due order, then creation order, at real time", async () => {
    const g = setup(false);
    const order: string[] = [];
    g.setTimeout(() => order.push("b20"), 20);
    g.setTimeout(() => order.push("a5"), 5);
    g.setTimeout(() => order.push("c5"), 5);
    const start = performance.now();
    await sleep(g, 30);
    expect(order).toEqual(["a5", "c5", "b20"]);
    expect(performance.now() - start).toBeGreaterThanOrEqual(25);
  });

  test("clearTimeout by handle or numeric id; intervals repeat until cleared", async () => {
    const g = setup(false);
    const fired: string[] = [];
    const a = g.setTimeout(() => fired.push("a"), 1);
    const b = g.setTimeout(() => fired.push("b"), 1);
    g.clearTimeout(a);
    g.clearTimeout(Number(b));
    let n = 0;
    const i = g.setInterval(() => {
      if (++n === 3) g.clearInterval(i);
    }, 2);
    await sleep(g, 30);
    expect(fired).toEqual([]);
    expect(n).toBe(3);
  });

  test("two clocks can clear their own handles even when their numeric IDs coincide", () => {
    const first = new VirtualClock();
    const second = new VirtualClock();
    try {
      const a = first.schedule(() => {}, 60_000, [], false);
      const b = second.schedule(() => {}, 60_000, [], false);
      expect(Number(a)).toBe(Number(b));
      expect(first.clear(b)).toBe(false);
      expect(first.size).toBe(1);
      expect(second.clear(b)).toBe(true);
      expect(first.clear(Number(a))).toBe(true);
    } finally {
      first.dispose();
      second.dispose();
    }
  });

  test("Timeout hasRef/unref/ref and refresh restarts a pending timeout with its original arguments", () => {
    const g = setup(false);
    const clock = installed!.clock;
    const now = vi.spyOn(clock, "now").mockReturnValue(0);
    const callback = vi.fn();
    const h = g.setTimeout(callback, 20, "x", "y");
    expect(h.hasRef()).toBe(true);
    h.unref();
    expect(h.hasRef()).toBe(false);
    h.ref();
    expect(h.hasRef()).toBe(true);

    now.mockReturnValue(10);
    h.refresh();
    now.mockReturnValue(20);
    clock.fireNext();
    expect(callback).not.toHaveBeenCalled();
    now.mockReturnValue(30);
    clock.fireNext();
    expect(callback.mock.calls).toEqual([["x", "y"]]);
  });

  test("Date and performance are not replaced", () => {
    const g = setup(false);
    expect(g.Date).toBe(Date);
    expect(g.performance).toBe(performance);
  });
});

describe("timer initialisation steps, the timeout — https://html.spec.whatwg.org/#timer-initialisation-steps", () => {
  test("a timeout below 1 ms (0, negative, NaN, fractional) waits 1 ms, as jsdom's Node timers do: a 0 ms timer created after a 1 ms one fires after it", async () => {
    const g = setup(true);
    const order: string[] = [];
    g.setTimeout(() => order.push("1ms"), 1);
    g.setTimeout(() => order.push("0ms"), 0);
    g.setTimeout(() => order.push("negative"), -5);
    g.setTimeout(() => order.push("NaN"), Number.NaN);
    g.setTimeout(() => order.push("fraction"), 0.9);
    g.setTimeout(() => order.push("2ms"), 2);
    await sleep(g, 10);
    expect(order).toEqual(["1ms", "0ms", "negative", "NaN", "fraction", "2ms"]);
  });

  test("the timeout is converted to a WebIDL long (https://webidl.spec.whatwg.org/#es-long): 2^31 wraps to a negative timeout, which waits 1 ms", async () => {
    const g = setup(true);
    const order: string[] = [];
    // The reference timer is 50 ms out, not 2: each deadline counts from its own setTimeout call,
    // and a machine that stalls 1 ms between two lines would put a 2 ms timer ahead.
    g.setTimeout(() => order.push("50ms"), 50);
    g.setTimeout(() => order.push("wrapped"), 2 ** 31);
    g.setTimeout(() => order.push("1.9ms"), 1.9);
    await sleep(g, 60);
    expect(order).toEqual(["wrapped", "1.9ms", "50ms"]);
  });
});

describe("idle time skipping (timeSkip: true) — https://html.spec.whatwg.org/#timers", () => {
  test("every setTimeout(0) hop advances time by 1 ms, as on Node: a 16 ms animation frame runs within 16 chained hops", async () => {
    // user-event waits with setTimeout(0) between actions; React Aria restores focus in an
    // animation frame after a menu closes. Without the minimum, hops would cost no virtual time
    // and the frame would run only after 16 ms of real time, many actions later.
    const g = setup(true);
    const start = g.performance.now();
    let elapsed = -1;
    g.setTimeout(() => (elapsed = g.performance.now() - start), 16);
    let hops = 0;
    while (elapsed === -1) {
      await sleep(g, 0);
      hops++;
    }
    // At most 16: real time passing between hops also moves the clock.
    expect(hops).toBeLessThanOrEqual(16);
    // Never early: a timer run by the continuation right after another one still sees its full delay.
    expect(elapsed).toBeGreaterThanOrEqual(16);
  });

  test("a long timer resolves without waiting; Date and performance advance by the skipped time", async () => {
    const g = setup(true);
    const realStart = performance.now();
    const dateStart = g.Date.now();
    const perfStart = g.performance.now();
    await sleep(g, 10_000);
    expect(performance.now() - realStart).toBeLessThan(500);
    expect(g.Date.now() - dateStart).toBeGreaterThanOrEqual(10_000);
    expect(g.performance.now() - perfStart).toBeGreaterThanOrEqual(10_000);
    expect(new g.Date().getTime()).toBeGreaterThanOrEqual(dateStart + 10_000);
    expect(new g.Date() instanceof Date).toBe(true);
    expect(typeof (g.Date as unknown as () => string)()).toBe("string");
  });

  test("skipIdle(ms) lets idle time pass at once, but not past a timer that falls due in it (user-event's waits between actions)", () => {
    const g = setup(true);
    const clock = installed!.clock;
    vi.spyOn(clock, "now").mockImplementation(() => clock.skipped);
    const start = g.performance.now();
    expect(clock.skipIdle(1)).toBe(true);
    expect(g.performance.now() - start).toBe(1);
    g.setTimeout(() => {}, 3);
    expect(clock.skipIdle(1)).toBe(true);
    expect(clock.skipIdle(2)).toBe(false);
    expect(g.performance.now() - start).toBe(2);
  });

  test("only the earliest timer is skipped to: awaiting 50 ms resumes before a 300 ms debounce fires", async () => {
    const g = setup(true);
    const fired: string[] = [];
    g.setTimeout(() => fired.push("debounce"), 300);
    await sleep(g, 50);
    expect(fired).toEqual([]);
    await sleep(g, 300);
    expect(fired).toEqual(["debounce"]);
  });

  test("pending immediates (React's scheduler in Node) run before time is skipped", async () => {
    const g = setup(true);
    const order: string[] = [];
    let chain = 0;
    const step = () => {
      order.push(`immediate${chain}`);
      if (++chain < 5) setImmediate(step);
    };
    setImmediate(step);
    g.setTimeout(() => order.push("timer"), 1_000);
    await sleep(g, 2_000);
    expect(order).toEqual(["immediate0", "immediate1", "immediate2", "immediate3", "immediate4", "timer"]);
  });

  test("I/O beyond what was active at install (a listening server) blocks skipping: a 50 ms timer waits for real, and skipping resumes once the server closes", async () => {
    const g = setup(true);
    const { createServer } = await import("node:net");
    const server = createServer().listen(0);
    let start = performance.now();
    try {
      await sleep(g, 50);
      expect(performance.now() - start).toBeGreaterThanOrEqual(40);
    } finally {
      server.close();
    }
    start = performance.now();
    await sleep(g, 10_000);
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  test("busy(): a queued Immediate first; else I/O when a resource type outnumbers its count at creation (a new type, or one more of a type); Timeouts and unref'd handles never count", async () => {
    const { createServer, connect } = await import("node:net");
    await new Promise<void>((resolve) => setImmediate(resolve)); // earlier tests' queued immediates run
    const first = createServer().listen(0); // one TCPServerWrap in the baseline
    const second = createServer();
    let socket: ReturnType<typeof connect> | null = null;
    try {
      const clock = new VirtualClock({ skip: true });
      expect(clock.busy()).toBe(null);
      const timer = setTimeout(() => {}, 1_000);
      expect(clock.busy()).toBe(null);
      clearTimeout(timer);
      second.listen(0); // two TCPServerWraps
      expect(clock.busy()).toBe("io");
      second.unref();
      expect(clock.busy()).toBe(null);
      // A type the baseline lacks counts, though there are no more handles in all than at creation.
      first.unref();
      socket = connect({ port: (second.address() as { port: number }).port, host: "127.0.0.1" });
      expect(clock.busy()).toBe("io");
      // Node lists immediates after handles: the scan goes on past the I/O it found.
      const immediate = setImmediate(() => {});
      expect(clock.busy()).toBe("immediate");
      clearImmediate(immediate);
      socket.unref();
      expect(clock.busy()).toBe(null);
    } finally {
      socket?.destroy();
      first.close();
      second.close();
    }
  });

  test("foreignImmediatesPending counts queued immediates except the clock's own driver turn (user-event yields until React's continue)", async () => {
    const g = setup(true);
    g.setTimeout(() => {}, 1_000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    // The driver's next turn is queued, waiting for the loop to go idle: not someone else's work.
    expect(process.getActiveResourcesInfo()).toContain("Immediate");
    expect(foreignImmediatesPending()).toBe(false);
    const other = setImmediate(() => {});
    expect(foreignImmediatesPending()).toBe(true);
    clearImmediate(other);
    expect(foreignImmediatesPending()).toBe(false);
  });

  test("skipZeroDelayWait: on an idle loop the millisecond a 0 ms timer waits passes at once, so the caller yields one event-loop turn instead of the driver's two idle turns (Testing Library's asyncWrapper drain)", async () => {
    // Earlier tests' leftovers (an uninstalled clock's queued driver turn, a closing server) settle first.
    for (let i = 0; i < 3; i++) await new Promise<void>((resolve) => setImmediate(resolve));
    const g = setup(true) as G & Record<PropertyKey, unknown>;
    g.setImmediate = setImmediate;
    const clock = installed!.clock;
    // The first look, from a microtask, lets no time pass.
    expect(canSkipZeroDelayWait(g)).toBe(true);
    expect(clock.skipped).toBe(0);
    expect(skipZeroDelayWait(g)).toBe(true);
    expect(clock.skipped).toBe(1);
    // With only the driver's own turn queued (a far timer is pending), the loop still counts as idle.
    g.setTimeout(() => {}, 1_000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(process.getActiveResourcesInfo()).toContain("Immediate");
    expect(skipZeroDelayWait(g)).toBe(true);
    expect(clock.skipped).toBe(2);
    // user-event's timer observer wraps setTimeout and copies its own properties: still the clock's.
    const original = g.setTimeout;
    const observer = function (this: unknown, ...args: Parameters<G["setTimeout"]>) {
      return original.apply(this, args);
    };
    Object.defineProperties(observer, Object.getOwnPropertyDescriptors(original));
    g.setTimeout = observer as G["setTimeout"];
    expect(skipZeroDelayWait(g)).toBe(true);
    expect(clock.skipped).toBe(3);
  });

  test("skipZeroDelayWait: false, letting no time pass, when a timer falls due within the millisecond, someone else's immediate is queued, or setTimeout/setImmediate are not the clock's and Node's (fake timers, spies)", () => {
    const g = setup(true) as G & Record<PropertyKey, unknown>;
    g.setImmediate = setImmediate;
    const clock = installed!.clock;
    const due = g.setTimeout(() => {}, 0);
    expect(skipZeroDelayWait(g)).toBe(false);
    g.clearTimeout(due);
    const other = setImmediate(() => {});
    expect(skipZeroDelayWait(g)).toBe(false);
    clearImmediate(other);
    const timeout = g.setTimeout;
    g.setTimeout = Object.assign(() => ({}) as never, { clock: {} });
    expect(skipZeroDelayWait(g)).toBe(false);
    g.setTimeout = timeout;
    g.setImmediate = Object.assign(() => {}, { clock: {} });
    expect(skipZeroDelayWait(g)).toBe(false);
    g.setImmediate = Object.assign(() => {}, { _isMockFunction: true });
    expect(skipZeroDelayWait(g)).toBe(false);
    g.setImmediate = undefined;
    expect(skipZeroDelayWait(g)).toBe(false);
    expect(clock.skipped).toBe(0);
  });

  test("skipZeroDelayWait: false without a clock that skips idle time (the 0 ms timer waits for real)", () => {
    const g = setup(false) as G & Record<PropertyKey, unknown>;
    g.setImmediate = setImmediate;
    expect(skipZeroDelayWait(g)).toBe(false);
  });

  test("a user agent task (selectionchange) runs before a 0 ms timer set after it, also when that timer would run as a continuation of one due with it (https://html.spec.whatwg.org/#queue-a-task)", async () => {
    const g = setup(true);
    const order: string[] = [];
    await new Promise<void>((resolve) => {
      // Two timers due together: the second runs right after the first, which queues the task.
      g.setTimeout(() => {
        queueUserAgentTask(() => order.push("task"));
        g.setTimeout(() => {
          order.push("timer");
          resolve();
        }, 0);
      }, 50);
      g.setTimeout(() => order.push("sibling"), 50);
    });
    expect(order).toEqual(["sibling", "task", "timer"]);
  });

  test("driverTurn does not queue another driver turn after firing the last timer", () => {
    const g = setup(true);
    const clock = installed!.clock;
    // The loop counts as idle whatever the runner has in flight.
    vi.spyOn(clock, "busy").mockReturnValue(null);
    let fired = false;
    g.setTimeout(() => (fired = true), 50);
    // The driver skips on its second idle turn: this is that turn.
    clock.idleTurns = 1;
    clock.driverTurn();
    expect(fired).toBe(true);
    expect(clock.size).toBe(0);
    expect(clock.driverScheduled).toBe(false);
    expect(clock.driverImmediate).toBe(false);
  });

  test("a finished user-agent task leaves the numeric timer index (clearTimeout by number), so it cannot keep its window", async () => {
    const g = setup(true);
    const clock = installed!.clock as unknown as { indexed: Map<number, unknown> | null };
    const handle = g.setTimeout(() => {}, 1000);
    let ran = false;
    queueUserAgentTask(() => (ran = true));
    // Clearing by number builds the index from every pending record, the task's included.
    g.clearTimeout(Number(handle));
    await sleep(g, 5);
    expect([ran, clock.indexed?.size]).toEqual([true, 0]);
  });

  test("microtasks drain between timers that become due together", async () => {
    const g = setup(true);
    const order: string[] = [];
    g.setTimeout(() => {
      order.push("t1");
      queueMicrotask(() => order.push("micro"));
    }, 100);
    g.setTimeout(() => order.push("t2"), 100);
    await sleep(g, 200);
    expect(order).toEqual(["t1", "micro", "t2"]);
  });

  test("intervals keep their period in virtual time", async () => {
    const g = setup(true);
    const times: number[] = [];
    const start = g.performance.now();
    const i = g.setInterval(() => {
      times.push(Math.round(g.performance.now() - start));
      if (times.length === 4) g.clearInterval(i);
    }, 250);
    await sleep(g, 2_000);
    expect(times.length).toBe(4);
    for (let k = 0; k < 4; k++) expect(times[k]).toBeGreaterThanOrEqual(250 * (k + 1));
  });

  test("unref'd timers (RPC/request timeouts) stay on real time: skipping past their due time never fires them", async () => {
    const g = setup(true);
    const fired: string[] = [];
    g.setTimeout(() => fired.push("rpc-timeout"), 1_000).unref();
    await sleep(g, 60_000);
    expect(fired).toEqual([]);
    const h = g.setTimeout(() => fired.push("unref-short"), 5);
    h.unref();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(fired).toEqual(["unref-short"]);
  });

  test("uninstall restores the global and drops pending timers", async () => {
    const global = { Date, performance, setTimeout: globalThis.setTimeout } as unknown as Record<PropertyKey, unknown>;
    const inst = installClock(new VirtualClock({ skip: true }), global);
    let fired = false;
    (global.setTimeout as G["setTimeout"])(() => (fired = true), 5);
    inst.uninstall();
    expect(global.setTimeout).toBe(globalThis.setTimeout);
    expect(global.Date).toBe(Date);
    await new Promise((r) => setTimeout(r, 20));
    expect(fired).toBe(false);
  });
});

describe("yieldZeroDelay: a 0 ms timer's wait without the timer — https://html.spec.whatwg.org/multipage/timers-and-user-prompts.html#timers, https://html.spec.whatwg.org/multipage/webappapis.html#event-loop-processing-model", () => {
  /** Busy-waits `ms` of real time: a slow machine, or a callback doing work. */
  const stall = (ms: number) => {
    const end = performance.now() + ms;
    while (performance.now() < end);
  };
  const wait = () => new Promise<YieldEnd>((resolve) => yieldZeroDelay(resolve));

  test("yieldZeroDelay flushes due user-agent tasks inline and falls back for due app timers", async () => {
    const g = setup(true);
    const order: string[] = [];
    queueUserAgentTask(() => {
      order.push("ua");
      queueMicrotask(() => order.push("ua-micro"));
    });
    // Whether this wait took a real event-loop turn depends on how long ago the loop last turned
    // and on what else the process has open: only the order is the clock's to decide.
    await new Promise<YieldEnd>((resolve) => yieldZeroDelay(resolve));
    expect(order).toEqual(["ua", "ua-micro"]);

    // With a due app setTimeout(0), yieldZeroDelay refuses to inline-flush and invokes onFallback.
    let fallbackCalled = false;
    let appTimerRan = false;
    g.setTimeout(() => (appTimerRan = true), 0);
    const skippedWithApp = await new Promise<unknown>((resolve) =>
      yieldZeroDelay(resolve, () => {
        fallbackCalled = true;
        resolve(false);
      }),
    );
    expect(skippedWithApp).toBe(false);
    expect(fallbackCalled).toBe(true);
    expect(appTimerRan).toBe(false);
    await sleep(g, 1);
    expect(appTimerRan).toBe(true);
  });

  test("yieldZeroDelay runs a due user-agent task after a microtask that a tick queued, as a task of its own would", async () => {
    setup(true);
    // The first wait on a clock takes a real event-loop turn; the one after it is the turnless kind.
    await new Promise<YieldEnd>((resolve) => yieldZeroDelay(resolve));
    const order: string[] = [];
    queueUserAgentTask(() => order.push("task"));
    const waited = new Promise<YieldEnd>((resolve) => yieldZeroDelay(resolve));
    // Queued after the wait began, so its tick is behind the wait's own.
    queueMicrotask(() => process.nextTick(() => queueMicrotask(() => order.push("microtask"))));
    await waited;
    expect(order).toEqual(["microtask", "task"]);
  });

  test("yieldZeroDelay falls back at once for an application timer already due, so the caller's timer queues ahead of later ones", async () => {
    const g = setup(true);
    const order: string[] = [];
    g.setTimeout(() => order.push("A"), 0);
    // Two microtasks from now, after the wait has started: a timer the wait must not let ahead.
    void Promise.resolve()
      .then(() => {})
      .then(() => g.setTimeout(() => order.push("B"), 0));
    await new Promise<void>((resolve) =>
      yieldZeroDelay(
        () => resolve(),
        () =>
          g.setTimeout(() => {
            order.push("wait over");
            resolve();
          }, 0),
      ),
    );
    expect(order).toEqual(["A", "wait over"]);
  });

  test("an immediate queued before the wait (React's passive effects) runs first, without the wait falling back to a timer", async () => {
    setup(true);
    const clock = installed!.clock;
    const order: string[] = [];
    let skippedInImmediate = -1;
    let fellBack = false;
    setImmediate(() => {
      order.push("immediate");
      skippedInImmediate = clock.skipped;
    });
    await new Promise<unknown>((resolve) =>
      yieldZeroDelay(resolve, () => {
        fellBack = true;
        resolve(true);
      }),
    );
    order.push("wait over");
    expect(order).toEqual(["immediate", "wait over"]);
    expect(skippedInImmediate).toBe(0);
    expect(fellBack).toBe(false);
    expect(clock.yieldImmediates).toBe(0);
    expect(clock.yieldWaiters).toEqual([]);
  });

  test("what that immediate queues runs first too while the wait's millisecond lasts, and after the wait once it has passed (a 0 ms timer would have fired)", async () => {
    // Load the clock with a controlled performance.now() in a fresh process so Vitest's
    // monotonic clock stays real. The module captures the function on import.
    const clockUrl = new URL("../../src/window/clock.ts", import.meta.url).href;
    const script = `
      let now = 100;
      const descriptor = Object.getOwnPropertyDescriptor(performance, "now");
      Object.defineProperty(performance, "now", { configurable: true, value: () => now });
      const { VirtualClock, installClock, loopTurn, yieldZeroDelay } = await import(${JSON.stringify(clockUrl)});
      if (descriptor === undefined) delete performance.now;
      else Object.defineProperty(performance, "now", descriptor);

      // The immediate queued before the wait takes "work" ms of real time.
      async function run(work) {
        // With no clock installed, loopTurn takes a real turn and records its time.
        await new Promise((resolve) => loopTurn(resolve));
        const installed = installClock(new VirtualClock({ skip: true }), { Date, performance });
        try {
          const order = [];
          setImmediate(() => {
            order.push("immediate");
            now += work;
            queueMicrotask(() => setImmediate(() => order.push("queued by it")));
          });
          await new Promise((resolve) => yieldZeroDelay(resolve));
          order.push("wait over");
          for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve));
          return order;
        } finally {
          installed.uninstall();
        }
      }

      console.log(JSON.stringify([await run(0), await run(0.999), await run(1)]));
    `;
    const { stdout } = await runNode(process.execPath, ["--input-type=module", "-e", script], {
      timeout: 4_000,
    });
    expect(JSON.parse(stdout)).toEqual([
      ["immediate", "queued by it", "wait over"],
      ["immediate", "queued by it", "wait over"],
      ["immediate", "wait over", "queued by it"],
    ]);
  });

  test("a 0 ms timer set by the immediate the wait is behind, which then works 3 ms and queues another, runs after the wait and before that other immediate: Node's 0 ms timer order", async () => {
    const g = setup(true);
    const order: string[] = [];
    setImmediate(() => {
      order.push("immediate");
      g.setTimeout(() => order.push("timer"), 0);
      stall(3);
      setImmediate(() => order.push("next immediate"));
    });
    await wait();
    order.push("wait over");
    await sleep(g, 5);
    expect(order).toEqual(["immediate", "wait over", "timer", "next immediate"]);
  });

  test("waits end in the order they began: one begun in the immediate the first waits behind ends after it", async () => {
    setup(true);
    const order: string[] = [];
    let second!: Promise<void>;
    setImmediate(() => {
      second = wait().then(() => void order.push("second"));
    });
    await wait().then(() => void order.push("first"));
    await second;
    expect(order).toEqual(["first", "second"]);
    expect(installed!.clock.yieldWaiters).toEqual([]);
  });

  test("waits end in the order they began: three, each begun in an immediate the one before waits behind", async () => {
    setup(true);
    const order: string[] = [];
    let second!: Promise<void>;
    let third!: Promise<void>;
    const { promise: thirdBegun, resolve: beginThird } = Promise.withResolvers<void>();
    setImmediate(() => {
      second = wait().then(() => void order.push("second"));
      setImmediate(() => {
        third = wait().then(() => void order.push("third"));
        beginThird();
      });
    });
    await wait().then(() => void order.push("first"));
    await thirdBegun;
    await second;
    await third;
    expect(order).toEqual(["first", "second", "third"]);
    expect(installed!.clock.yieldWaiters).toEqual([]);
  });

  test("yieldZeroDelay does not skip past a timer scheduled by a foreign immediate and resolves before that timer", async () => {
    const g = setup(true);
    const order: string[] = [];
    let timerDueAtSchedule = 0;
    let nowAtTimerFire = 0;
    let fallbackCalled = false;
    setImmediate(() => {
      order.push("imm");
      timerDueAtSchedule = g.performance.now() + 1;
      g.setTimeout(() => {
        nowAtTimerFire = g.performance.now();
        order.push("later-timer");
      }, 0);
    });
    await new Promise<void>((resolve) =>
      yieldZeroDelay(
        () => {
          order.push("yield-done");
          resolve();
        },
        () => {
          fallbackCalled = true;
          resolve();
        },
      ),
    );
    expect(fallbackCalled).toBe(false);
    expect(order).toEqual(["imm", "yield-done"]);
    await sleep(g, 5);
    expect(order).toEqual(["imm", "yield-done", "later-timer"]);
    expect(nowAtTimerFire).toBeGreaterThanOrEqual(timerDueAtSchedule);
  });

  test("concurrent yieldZeroDelay waits behind a foreign immediate settle without ping-ponging or falling back", async () => {
    setup(true);
    const clock = installed!.clock;
    const order: string[] = [];
    let fallbacks = 0;
    setImmediate(() => order.push("imm"));
    const waitOne = (label: string) =>
      new Promise<unknown>((resolve) =>
        yieldZeroDelay(
          (end) => {
            order.push(label);
            resolve(end);
          },
          () => {
            fallbacks++;
            resolve(true);
          },
        ),
      );
    const results = await Promise.all([waitOne("w1"), waitOne("w2")]);
    expect(order).toEqual(["imm", "w1", "w2"]);
    expect(results).toEqual([YIELD_IDLE, YIELD_IDLE]);
    expect(fallbacks).toBe(0);
    expect(clock.yieldImmediates).toBe(0);
  });

  test("yieldZeroDelay still falls back when real I/O is active or opened by a foreign immediate", async () => {
    setup(true);
    const { createServer } = await import("node:net");
    const server = createServer();
    let fallbackCalled = false;
    try {
      setImmediate(() => {
        server.listen(0);
      });
      await new Promise<void>((resolve) =>
        yieldZeroDelay(
          () => resolve(),
          () => {
            fallbackCalled = true;
            resolve();
          },
        ),
      );
      expect(fallbackCalled).toBe(true);
    } finally {
      server.close();
    }
  });

  test("behind an immediate that reschedules itself and works 2 ms each time, a wait ends after one callback, where its 0 ms timer would have fired, and reports immediates queued since before it", async () => {
    setup(true);
    let callbacks = 0;
    const work = () => {
      callbacks++;
      stall(2);
      handle = setImmediate(work);
    };
    let handle = setImmediate(work);
    onTestFinished(() => clearImmediate(handle));
    const end = await wait();
    expect(callbacks).toBe(1);
    expect(end).toBe(YIELD_BEHIND_IMMEDIATES);
  });

  test("behind an immediate that reschedules itself, a wait follows it for its millisecond of real time, then ends without falling back to a timer", async () => {
    setup(true);
    let callbacks = 0;
    const spin = () => {
      callbacks++;
      handle = setImmediate(spin);
    };
    let handle = setImmediate(spin);
    onTestFinished(() => clearImmediate(handle));
    let fellBack = false;
    const start = performance.now();
    const end = await new Promise<unknown>((resolve) =>
      yieldZeroDelay(resolve, () => {
        fellBack = true;
        resolve(true);
      }),
    );
    expect(performance.now() - start).toBeGreaterThanOrEqual(1);
    expect(fellBack).toBe(false);
    expect(end).toBe(YIELD_BEHIND_IMMEDIATES);
    expect(callbacks).toBeGreaterThan(0);
    expect(installed!.clock.yieldWaiters).toEqual([]);
  });

  test.each([
    ["it resolves on an idle loop", () => {}],
    ["it waits behind an immediate", (sample: () => void) => void setImmediate(sample)],
    [
      "it waits behind an immediate that works 3 ms",
      (sample: () => void) =>
        void setImmediate(() => {
          sample();
          stall(3);
          sample();
        }),
    ],
  ])(
    "performance.now() and Date.now() move on by at least 1 ms across a wait, never back, when %s",
    async (_case, queue: (sample: () => void) => void) => {
      const g = setup(true);
      const times: number[] = [];
      const sample = () => void times.push(g.performance.now());
      const date = g.Date.now();
      sample();
      queue(sample);
      await wait();
      sample();
      expect(times.at(-1)! - times[0]!).toBeGreaterThanOrEqual(1);
      expect(times).toEqual(times.toSorted((a, b) => a - b));
      expect(g.Date.now() - date).toBeGreaterThanOrEqual(1);
    },
  );

  /**
   * Timers `a` and `b` fall due together, so firing `a` queues the clock's continuation immediate
   * for `b`. `a` runs `body` (given `b`'s handle) after 2 ms of work, so a wait begun there takes
   * an event-loop turn (MAX_TURNLESS_MS); the order is returned once every timer has run.
   */
  async function inTimerWithContinuationQueued(g: G, body: (order: string[], b: unknown) => void) {
    const order: string[] = [];
    let b: unknown;
    await new Promise<void>((done) => {
      g.setTimeout(() => {
        stall(2);
        body(order, b);
        g.setTimeout(() => done(), 5);
      }, 5);
      b = g.setTimeout(() => order.push("b"), 5);
    });
    return order;
  }

  test("a 0 ms timer set after the wait began ends after it, also when the clock's continuation immediate is queued ahead of the wait's turn (its place among timers: https://html.spec.whatwg.org/#run-steps-after-a-timeout)", async () => {
    // Downstream regression (Sentry's issuesQuery.spec): RTL's asyncWrapper drain ended after a
    // TanStack Query notification timer set after it began, so findByRole returned an extra render late.
    const g = setup(true);
    const order = await inTimerWithContinuationQueued(g, (order, b) => {
      g.clearTimeout(b);
      void wait().then(() => void order.push("wait over"));
      queueMicrotask(() => g.setTimeout(() => order.push("later timer"), 0));
    });
    expect(order).toEqual(["wait over", "later timer"]);
    expect(installed!.clock.yieldWaiters).toEqual([]);
  });

  test("a timer due before the wait began still runs first when the continuation is queued", async () => {
    const g = setup(true);
    const order = await inTimerWithContinuationQueued(g, (order) => {
      void wait().then(() => void order.push("wait over"));
      queueMicrotask(() => g.setTimeout(() => order.push("later timer"), 0));
    });
    expect(order).toEqual(["b", "wait over", "later timer"]);
  });

  test("two waits and a 0 ms timer set between them end in the order they began", async () => {
    const g = setup(true);
    const order = await inTimerWithContinuationQueued(g, (order, b) => {
      g.clearTimeout(b);
      void wait().then(() => void order.push("first wait"));
      g.setTimeout(() => order.push("timer"), 0);
      void wait().then(() => void order.push("second wait"));
    });
    expect(order).toEqual(["first wait", "timer", "second wait"]);
    expect(installed!.clock.yieldWaiters).toEqual([]);
  });

  test("a wait reports whose immediates may be queued when it ends: YIELD_TIMER for those a timer firing during it queued (a mocked response starting React's render chain), YIELD_BEHIND_IMMEDIATES for those queued when it first looked", async () => {
    // Downstream regression (Sentry's settingsNavigationTour.spec and tempest/index.spec):
    // user-event yields for the second kind only, as React work its own action started.
    const g = setup(true);
    const stop: unknown[] = [];
    onTestFinished(() => stop.forEach((handle) => clearImmediate(handle as never)));
    const chain = () => void stop.push(setImmediate(chain));
    g.setTimeout(chain, 0);
    stall(2);
    const afterTimer = await wait();
    stop.forEach((handle) => clearImmediate(handle as never));
    stop.length = 0;
    chain();
    const behindImmediates = await wait();
    expect([afterTimer, behindImmediates]).toEqual([YIELD_TIMER, YIELD_BEHIND_IMMEDIATES]);
  });

  test("a wait that took a real turn with nothing queued and finds nothing queued after it reports YIELD_IDLE", async () => {
    const g = setup(true);
    let end: YieldEnd | undefined;
    await new Promise<void>((done) => {
      g.setTimeout(() => {
        stall(2);
        void wait().then((value) => {
          end = value;
          done();
        });
      }, 5);
    });
    expect(end).toBe(YIELD_IDLE);
  });

  test("a wait begun before clearAll() (the next file's reset) never ends, also once it has taken a turn", async () => {
    const g = setup(true);
    const clock = installed!.clock;
    let ended = false;
    await new Promise<void>((done) => {
      g.setTimeout(() => {
        stall(2);
        void wait().then(() => (ended = true));
        // An immediate queued behind the wait's turn: the wait takes another turn behind it.
        queueMicrotask(() => process.nextTick(() => setImmediate(() => clock.clearAll())));
        setImmediate(() => setImmediate(done));
      }, 5);
    });
    await sleep(g, 5);
    expect(ended).toBe(false);
    expect(clock.size).toBe(0);
  });

  test("a wait that spent 3 ms behind an immediate lets no more time pass on the clock: its millisecond went by in real time", async () => {
    setup(true);
    const clock = installed!.clock;
    setImmediate(() => stall(3));
    const skipped = clock.skipped;
    await wait();
    expect(clock.skipped).toBe(skipped);
  });
});

describe("Node's Timeout semantics — https://nodejs.org/api/timers.html#class-timeout", () => {
  test("the host timer is ref'd while any pending timer is, also when that timer is not the earliest", () => {
    const g = setup(false);
    const host = () => installed!.clock.hostTimer as unknown as { hasRef(): boolean };
    const early = g.setTimeout(() => {}, 20).unref();
    const late = g.setTimeout(() => {}, 40);
    expect(host().hasRef()).toBe(true); // the process waits for `late`
    g.clearTimeout(late);
    expect(host().hasRef()).toBe(false); // only the unref'd one is left: the process may exit
    g.clearTimeout(early);
  });

  test("unref hands the armed deadline to just that timer and promotes the next one", () => {
    const g = setup(true);
    const clock = installed!.clock;
    const first = g.setTimeout(() => {}, 1_000);
    const host = clock.hostTimer;
    const next = g.setTimeout(() => {}, 2_000);
    first.unref();
    expect(clock.byId.get(+first)!.real).toBe(host);
    expect(clock.hostTimer).not.toBe(host);
    expect(clock.heap[0].handle).toBe(next);
    g.clearTimeout(+first);
    expect(clock.size).toBe(1);
    expect(clock.heap[0].handle).toBe(next);
  });

  test("a jump in virtual time invalidates the native deadline before unref", () => {
    const g = setup(true);
    const clock = installed!.clock;
    const handle = g.setTimeout(() => {}, 10_000);
    const host = clock.hostTimer;
    expect(clock.skipIdle(9_000)).toBe(true);
    handle.unref();
    const record = clock.byId.get(+handle)!;
    expect(record.real).not.toBe(host);
    expect(record.realDue - performance.now()).toBeLessThan(1_100);
    handle.ref();
    expect(clock.heap[0]).toBe(record);
    expect(record.real).toBeNull();
  });

  test("refresh() does nothing on a cleared timer or after the clock is disposed", async () => {
    const g = setup(false);
    let fired = 0;
    const h = g.setTimeout(() => fired++, 1);
    g.clearTimeout(h);
    h.refresh();
    await new Promise((r) => setTimeout(r, 15));
    expect(fired).toBe(0);
    installed!.clock.dispose();
    h.refresh();
    expect(installed!.clock.size).toBe(0);
  });

  test("refresh() on a fired unref'd timer keeps it on real time while skipping", async () => {
    const g = setup(true);
    let fired = 0;
    const h = g.setTimeout(() => fired++, 30);
    h.unref();
    await new Promise((r) => setTimeout(r, 45));
    expect(fired).toBe(1);
    const start = performance.now();
    h.refresh();
    await new Promise((r) => setTimeout(r, 10));
    expect(fired).toBe(1); // not skipped to: 30 real ms have not passed
    await new Promise((r) => setTimeout(r, 35));
    expect(fired).toBe(2);
    expect(performance.now() - start).toBeGreaterThanOrEqual(25);
  });

  test("_destroyed is true once a one-shot ran or a timer was cleared (window timer tracking sweeps on it)", async () => {
    const g = setup(true);
    const a = g.setTimeout(() => {}, 5) as unknown as { _destroyed: boolean };
    const b = g.setTimeout(() => {}, 50_000) as unknown as { _destroyed: boolean };
    expect(a._destroyed).toBe(false);
    await sleep(g, 10);
    expect(a._destroyed).toBe(true);
    g.clearTimeout(b);
    expect(b._destroyed).toBe(true);
  });

  test("real time: a chain of 1 ms timers is not run early (each hop waits its millisecond)", async () => {
    const g = setup(false);
    const start = performance.now();
    await new Promise<void>((resolve) => {
      let hops = 0;
      const hop = () => {
        if (++hops === 200) return resolve();
        g.setTimeout(hop, 1);
        g.setTimeout(() => {}, 1); // a sibling due with the next hop
      };
      g.setTimeout(hop, 1);
      g.setTimeout(() => {}, 1);
    });
    expect(performance.now() - start).toBeGreaterThanOrEqual(150);
  });

  test("an interval delayed by a stalled callback re-arms one period after it ran, not back to back", async () => {
    const g = setup(false);
    const runs: number[] = [];
    await new Promise<void>((resolve) => {
      const i = g.setInterval(() => {
        runs.push(performance.now());
        if (runs.length === 1) {
          const until = performance.now() + 60;
          while (performance.now() < until); // stall past two periods
        }
        if (runs.length === 3) {
          g.clearInterval(i);
          resolve();
        }
      }, 20);
    });
    expect(runs[2] - runs[1]).toBeGreaterThanOrEqual(15);
  });
});

describe("idle time skipping: robustness", () => {
  test("a callback that throws does not stop skipping to the next timer", async () => {
    const g = setup(true);
    const errors: unknown[] = [];
    const onError = (error: unknown) => errors.push(error);
    process.on("uncaughtException", onError);
    try {
      g.setTimeout(() => {
        throw new Error("boom");
      }, 100);
      const start = performance.now();
      await sleep(g, 5_000);
      expect(errors).toHaveLength(1);
      expect(performance.now() - start).toBeLessThan(1_000);
    } finally {
      process.off("uncaughtException", onError);
    }
  });

  test("stdin opened after install (the first import of node:process) does not stop skipping", async () => {
    // A fresh process with stdin on a pipe, so nothing has imported node:process yet: install the
    // clock, then import it (its ESM namespace reads every process property, opening stdin).
    const clockUrl = new URL("../../src/window/clock.ts", import.meta.url).href;
    const script = `
      const { VirtualClock, installClock } = await import(${JSON.stringify(clockUrl)});
      const g = { Date, performance };
      const installed = installClock(new VirtualClock({ skip: true }), g);
      await import("node:process");
      const start = performance.now();
      await new Promise((resolve) => g.setTimeout(resolve, 5000));
      console.log(Math.round(performance.now() - start));
      installed.uninstall();
    `;
    const { stdout } = await runNode(process.execPath, ["--input-type=module", "-e", script], {
      timeout: 8_000,
    });
    const elapsed = stdout.trim();
    expect(elapsed).toMatch(/^\d+$/);
    expect(Number(elapsed)).toBeLessThan(1_000);
  }, 10_000);

  test("dispose() without uninstall (VM pools) leaves no active clock behind", async () => {
    const { clockSkipping } = await import("../../src/window/clock.ts");
    setup(true);
    expect(clockSkipping()).toBe(true);
    installed!.clock.dispose();
    expect(clockSkipping()).toBe(false);
  });

  test("performance.mark() and measure() use the virtual now: marks follow skipped time, measures are not negative (https://w3c.github.io/user-timing/#dom-performance-mark)", async () => {
    const g = setup(true);
    await sleep(g, 10_000);
    const now = g.performance.now();
    const mark = g.performance.mark("ctrl-dom-after-skip") as unknown as { startTime: number };
    expect(mark.startTime).toBeGreaterThanOrEqual(now);
    const measure = g.performance.measure("ctrl-dom-span", { start: now }) as unknown as { duration: number };
    expect(measure.duration).toBeGreaterThanOrEqual(0);
    expect(measure.duration).toBeLessThan(1_000);
    performance.clearMarks("ctrl-dom-after-skip");
    performance.clearMeasures("ctrl-dom-span");
  });
});

// --- virtual Date ------------------------------------------------------------------------------

/** A VirtualClock whose epoch time moves only through `skipped`: real time does not advance it. */
class FrozenClock extends VirtualClock {
  override epochNow(): number {
    return Math.floor(this.epochOffset + this.skipped);
  }
}

function frozenClock(epochMs: number, skipped = 0): FrozenClock {
  const clock = new FrozenClock();
  clock.epochOffset = epochMs;
  clock.skipped = skipped;
  return clock;
}

/**
 * A virtual Date over a native Date whose toString() counts its calls: `formats.count` is how
 * often Date() formatted a string rather than returning the cached one.
 */
function countingVirtualDate(clock: VirtualClock) {
  const formats = { count: 0 };
  class CountingDate extends Date {
    override toString(): string {
      formats.count++;
      return super.toString();
    }
  }
  return { VDate: virtualDate(clock, CountingDate as unknown as DateConstructor), formats };
}

/** What Date() must return at the clock's current reading: the native string of Date.now(). */
const nativeDateString = (VDate: DateConstructor) => new Date(VDate.now()).toString();

/**
 * mockdate 3's Date (https://github.com/boblauer/MockDate, src/mockdate.ts) as TypeScript compiles
 * it to ES5: `super()` in `class extends RealDate` becomes `_super.call(this) || this`, which
 * calls RealDate as a function (Date(): a string, thrown away) on every `new MockDate()`, and
 * `MockDate.now()` is `new MockDate().valueOf()`.
 */
function es5MockDate(RealDate: DateConstructor) {
  function MockDate(this: unknown, ...args: unknown[]): Date {
    void ((RealDate as unknown as (this: unknown) => string).call(this) || this);
    switch (args.length) {
      case 0:
        return new RealDate();
      case 1:
        return new RealDate(args[0] as number);
      default:
        return Reflect.construct(RealDate, args) as Date;
    }
  }
  MockDate.prototype = RealDate.prototype;
  MockDate.now = () => (new (MockDate as unknown as DateConstructor)() as Date).valueOf();
  return MockDate as unknown as DateConstructor;
}

describe("Date called as a function returns ToDateString(now), cached per second — https://tc39.es/ecma262/#sec-date-constructor, https://tc39.es/ecma262/#sec-todatestring", () => {
  test("within one second every Date() call returns the same string, formatted once", () => {
    const clock = frozenClock(1_700_000_000_000);
    const { VDate, formats } = countingVirtualDate(clock);
    const first = VDate();
    clock.skipped = 500;
    const middle = VDate();
    clock.skipped = 999;
    const last = VDate();
    expect([middle, last]).toEqual([first, first]);
    expect(first).toBe(nativeDateString(VDate));
    expect(formats.count).toBe(1);
  });

  test("moving the clock into the next second formats again, and the string changes", () => {
    const clock = frozenClock(1_700_000_000_999);
    const { VDate, formats } = countingVirtualDate(clock);
    const before = VDate();
    clock.skipped += 1;
    const after = VDate();
    expect(after).not.toBe(before);
    expect(after).toBe(nativeDateString(VDate));
    expect(formats.count).toBe(2);
  });

  test("moving the clock back into the previous second formats again, and the string changes", () => {
    const clock = frozenClock(1_700_000_000_000);
    const { VDate, formats } = countingVirtualDate(clock);
    const before = VDate();
    clock.skipped -= 1;
    const after = VDate();
    expect(after).not.toBe(before);
    expect(after).toBe(nativeDateString(VDate));
    expect(formats.count).toBe(2);
  });

  test.each([
    ["a whole second", 1_700_000_000_000, 0],
    ["the last millisecond of a second", 1_700_000_000_999, 0],
    ["a fractional skipped that reaches the next second", 1_700_000_000_999.25, 0.75],
    ["a fractional skipped that stays in the second", 1_700_000_000_999.25, 0.5],
    ["the epoch", 0, 0],
    ["a negative epoch inside a second (floored, not truncated, to the second)", -1_500, 0],
    ["a fractional skipped just before the epoch", 0, -0.5],
    ["a leap day", Date.UTC(2024, 1, 29, 12), 0],
  ])("%s: Date() equals new Date(Date.now()).toString(), also a second later", (_, epochMs, skipped) => {
    const clock = frozenClock(epochMs, skipped);
    const { VDate } = countingVirtualDate(clock);
    expect(VDate()).toBe(nativeDateString(VDate));
    clock.skipped += 1_000;
    expect(VDate()).toBe(nativeDateString(VDate));
  });

  test("Date(1, 2, 3) and Date(Symbol()) ignore their arguments; Date.call({}) returns the same string", () => {
    const { VDate } = countingVirtualDate(frozenClock(1_700_000_000_000));
    const now = nativeDateString(VDate);
    expect((VDate as unknown as (...args: unknown[]) => string)(1, 2, 3)).toBe(now);
    expect((VDate as unknown as (...args: unknown[]) => string)(Symbol("x"))).toBe(now);
    expect((VDate as unknown as (this: unknown) => string).call({})).toBe(now);
  });

  test("an ES5 subclass (mockdate 3: `_super.call(this)` in every new MockDate() and MockDate.now()) formats once per second and keeps its results", () => {
    const clock = frozenClock(1_700_000_000_000);
    const { VDate, formats } = countingVirtualDate(clock);
    const MockDate = es5MockDate(VDate);
    expect([MockDate.now(), MockDate.now(), new MockDate().getTime()]).toEqual([
      1_700_000_000_000, 1_700_000_000_000, 1_700_000_000_000,
    ]);
    expect(new MockDate(5).getTime()).toBe(5);
    expect(new MockDate(2020, 1, 29).getTime()).toBe(new Date(2020, 1, 29).getTime());
    expect(formats.count).toBe(1);
  });

  test("installing the clock constructs no Date with a finite time value (the process's first one has ICU detect the host time zone); the first Date() call still returns the native string", () => {
    const times: number[] = [];
    // A construct trap rather than a subclass, so every construction is recorded with its exact
    // arguments (a one-parameter subclass constructor would turn `new NativeDate()` into an invalid
    // `new Date(undefined)`).
    const RecordingDate = new Proxy(Date, {
      construct(target, args, newTarget) {
        const date = Reflect.construct(target, args, newTarget) as Date;
        times.push(date.getTime());
        return date;
      },
    });
    const clock = new FrozenClock({ skip: true });
    clock.epochOffset = 1_700_000_000_250;
    const global = { Date: RecordingDate, performance } as unknown as G & Record<PropertyKey, unknown>;
    installed = installClock(clock, global);
    expect(times.filter(Number.isFinite)).toEqual([]);
    expect(global.Date()).toBe(nativeDateString(global.Date));
    expect(times.filter(Number.isFinite)).toEqual([]);
  });
});

/** The time value the native `new Date(...args)` constructs, at the clock's now for no arguments. */
function nativeTime(args: unknown[], clock: VirtualClock): number {
  return (Reflect.construct(Date, args.length === 0 ? [clock.epochNow()] : args) as Date).getTime();
}

/** The order `new C(year, month, day)` coerces its arguments in when the month's valueOf throws. */
function coercionOrder(C: DateConstructor): string[] {
  const log: string[] = [];
  const arg = (name: string, value: () => number) => ({
    valueOf() {
      log.push(name);
      return value();
    },
  });
  const args = [
    arg("year", () => 2020),
    arg("month", () => {
      throw new Error("month");
    }),
    arg("day", () => 1),
  ];
  expect(() => Reflect.construct(C, args)).toThrow("month");
  return log;
}

describe("new Date(...values) — https://tc39.es/ecma262/#sec-date-constructor", () => {
  const clock = frozenClock(1_700_000_000_123);
  const VDate = virtualDate(clock, Date);

  test.each<[string, unknown[]]>([
    ["no arguments: the clock's now", []],
    ["a time value", [1_700_000_000_123]],
    ["a fractional time value (TimeClip truncates)", [1.9]],
    ["-0", [-0]],
    ["the largest time value", [8.64e15]],
    ["a time value out of range", [8.64e15 + 1]],
    ["an ISO date-time string", ["2024-02-29T12:34:56.789Z"]],
    ["an ISO date-only string", ["2024-02-29"]],
    ["a local date string", ["March 7, 2020 10:00"]],
    ["an unparseable string", ["not a date"]],
    ["undefined", [undefined]],
    ["null", [null]],
    ["NaN", [NaN]],
    ["true", [true]],
    ["a Date (its time value)", [new Date(1_700_000_000_123)]],
    ["an object with valueOf", [{ valueOf: () => 42 }]],
    ["an object whose ToPrimitive is a string", [{ [Symbol.toPrimitive]: () => "2020-01-01T00:00:00Z" }]],
    ["year and month", [2020, 1]],
    ["a two-digit year (1900 + year)", [99, 11]],
    ["year 0 (1900)", [0, 0, 1]],
    ["out-of-range month and day roll over", [2020, 13, 40]],
    ["year to hours", [2020, 1, 29, 23]],
    ["year to minutes", [2020, 1, 29, 23, 59]],
    ["year to seconds", [2020, 1, 29, 23, 59, 59]],
    ["all seven components", [2020, 1, 29, 23, 59, 59, 999]],
    ["eight arguments (the eighth ignored)", [2020, 1, 29, 23, 59, 59, 999, 123]],
    ["nine arguments", [2020, 1, 29, 23, 59, 59, 999, 1, 2]],
    ["a NaN month", [2020, NaN]],
    ["an undefined month", [2020, undefined]],
    ["null components", [2020, null, null]],
    ["string components", ["2020", "1", "29"]],
    ["negative components", [2020, -1, -1, -1, -1, -1, -1]],
    ["a year past the time value range", [275_760, 8, 13, 0, 0, 0, 1]],
  ])("%s: the same time value as the native Date, an instance of both, with Date.prototype", (_, args) => {
    const date = Reflect.construct(VDate, args) as Date;
    expect(date.getTime()).toBe(nativeTime(args, clock));
    expect(date).toBeInstanceOf(VDate);
    expect(date).toBeInstanceOf(Date);
    expect(Object.getPrototypeOf(date)).toBe(Date.prototype);
  });

  test("arguments are coerced in order: a throwing valueOf in the second stops before the third is read, as natively", () => {
    expect(coercionOrder(VDate)).toEqual(["year", "month"]);
    expect(coercionOrder(Date)).toEqual(["year", "month"]);
  });

  test.each<[string, unknown[]]>([
    ["a Symbol", [Symbol("x")]],
    ["a BigInt", [1n]],
    ["a Symbol month", [2020, Symbol("x")]],
    ["a BigInt month", [2020, 1n]],
  ])("%s throws a TypeError, as natively", (_, args) => {
    expect(() => Reflect.construct(VDate, args)).toThrow(TypeError);
    expect(() => Reflect.construct(Date, args)).toThrow(TypeError);
  });

  test("class S extends Date: instances of S with S.prototype, the same time values", () => {
    class S extends VDate {}
    const fromValue = new S(5);
    expect(fromValue).toBeInstanceOf(S);
    expect(fromValue).toBeInstanceOf(Date);
    expect(Object.getPrototypeOf(fromValue)).toBe(S.prototype);
    expect(fromValue.getTime()).toBe(5);
    expect(new S().getTime()).toBe(1_700_000_000_123);
    expect(new S(2020, 1, 29, 12).getTime()).toBe(new Date(2020, 1, 29, 12).getTime());
  });

  test("an ES5 subclass (mockdate 3) constructs through Date() called as a function and the native Date", () => {
    const MockDate = es5MockDate(VDate);
    expect(MockDate.now()).toBe(1_700_000_000_123);
    expect(new MockDate(5).getTime()).toBe(5);
    expect(new MockDate()).toBeInstanceOf(Date);
  });

  test("Reflect.construct(Date, [5], Other) gets Other.prototype, as natively", () => {
    function Other() {}
    const date = Reflect.construct(VDate, [5], Other) as Date;
    expect(Object.getPrototypeOf(date)).toBe(Other.prototype);
    expect(Object.getPrototypeOf(date)).toBe(Object.getPrototypeOf(Reflect.construct(Date, [5], Other)));
    expect(Date.prototype.getTime.call(date)).toBe(5);
  });

  test('Date.length is 7 and Date.name is "Date", with the native descriptors; Date.prototype is the native one', () => {
    expect(VDate.length).toBe(7);
    expect(VDate.name).toBe("Date");
    expect(Object.getOwnPropertyDescriptor(VDate, "length")).toEqual(Object.getOwnPropertyDescriptor(Date, "length"));
    expect(Object.getOwnPropertyDescriptor(VDate, "name")).toEqual(Object.getOwnPropertyDescriptor(Date, "name"));
    expect(VDate.prototype).toBe(Date.prototype);
  });
});

describe("Date() after a time zone change (child process) — https://tc39.es/ecma262/#sec-todatestring", () => {
  type Reading = { string: string; native: string; formats: number };

  /**
   * In a child process started with TZ=UTC: for each step, set `process.env.TZ` (a zone name) or
   * move the frozen clock a second on ("+1s"), then read Date(), the native string at that
   * moment and how many strings Date() has formatted so far.
   */
  async function readingsAcross(steps: string[]): Promise<Reading[]> {
    const clockUrl = new URL("../../src/window/clock.ts", import.meta.url).href;
    const script = `
      const { VirtualClock, virtualDate } = await import(${JSON.stringify(clockUrl)});
      class FrozenClock extends VirtualClock {
        epochNow() { return Math.floor(this.epochOffset + this.skipped); }
      }
      let formats = 0;
      class CountingDate extends Date {
        toString() { formats++; return super.toString(); }
      }
      const clock = new FrozenClock();
      clock.epochOffset = 1_700_000_000_250;
      const VDate = virtualDate(clock, CountingDate);
      const readings = [];
      for (const step of ${JSON.stringify(steps)}) {
        if (step === "+1s") clock.skipped += 1000;
        else process.env.TZ = step;
        readings.push({ string: VDate(), native: new Date(VDate.now()).toString(), formats });
      }
      console.log(JSON.stringify(readings));
    `;
    const { stdout } = await runNode(process.execPath, ["--input-type=module", "-e", script], {
      env: { ...process.env, TZ: "UTC" },
      timeout: 8_000,
    });
    return JSON.parse(stdout) as Reading[];
  }

  test("a change of offset (UTC → Asia/Tokyo) re-formats within the same second", async () => {
    const [utc, tokyo] = await readingsAcross(["UTC", "Asia/Tokyo"]);
    expect(utc.string).toBe(utc.native);
    expect(utc.string).toContain("GMT+0000");
    expect(tokyo.string).toBe(tokyo.native);
    expect(tokyo.string).toContain("GMT+0900");
    expect(tokyo.formats).toBe(2);
  });

  test("known limit: a zone with the same offset for that second (UTC → Africa/Abidjan) keeps the old zone name until the second ends", async () => {
    const [utc, abidjan, nextSecond] = await readingsAcross(["UTC", "Africa/Abidjan", "+1s"]);
    expect(utc.string).toContain("(Coordinated Universal Time)");
    // Only the offset is compared, so the cached string with the old zone name is returned.
    expect(abidjan.string).toBe(utc.string);
    expect(abidjan.native).toContain("(Greenwich Mean Time)");
    expect(abidjan.formats).toBe(1);
    expect(nextSecond.string).toBe(nextSecond.native);
    expect(nextSecond.string).toContain("(Greenwich Mean Time)");
  });
});

// --- virtual performance -----------------------------------------------------------------------

/** Install a skipping clock on a fresh scratch global, uninstalled when the test finishes. */
function installSkipping(): G {
  const global = { Date, performance } as unknown as G & Record<PropertyKey, unknown>;
  const clock = installClock(new VirtualClock({ skip: true }), global as unknown as Record<PropertyKey, unknown>);
  onTestFinished(() => clock.uninstall());
  return global;
}

/** Names of the members two `performance` objects hold the same function object for. */
function sharedFunctions(a: object, b: object): string[] {
  const shared: string[] = [];
  for (const key of Object.keys(a)) {
    const value = (a as Record<string, unknown>)[key];
    if (typeof value === "function" && value === (b as Record<string, unknown>)[key]) shared.push(key);
  }
  return shared;
}

/** Every enumerable member name of `object`, own or inherited (for...in order). */
function enumerableNames(object: object): string[] {
  const names: string[] = [];
  for (const key in object) names.push(key);
  return names;
}

/** Define `key` on the host `performance` for this test, removed (back to inherited) when it finishes. */
function defineOnHostPerformance(key: string, descriptor: PropertyDescriptor): void {
  Object.defineProperty(performance, key, { ...descriptor, configurable: true });
  onTestFinished(() => {
    delete (performance as unknown as Record<string, unknown>)[key];
  });
}

describe("performance per installation — https://w3c.github.io/hr-time/#dom-performance-now, https://w3c.github.io/user-timing/#dom-performance-mark", () => {
  test("two installations (two test files) share no method function objects: an expando on one's getEntries is not visible through the other's", () => {
    const a = installSkipping();
    const b = installSkipping();
    expect(sharedFunctions(a.performance, b.performance)).toEqual([]);
    (a.performance.getEntries as unknown as Record<string, unknown>).cleanup = () => a;
    expect("cleanup" in b.performance.getEntries).toBe(false);
  });

  test("a getter and a method added to the host performance after an installation are delegated by the next installation", () => {
    installSkipping();
    defineOnHostPerformance("ctrlDomClockProbeGetter", { get: () => 42, enumerable: true });
    defineOnHostPerformance("ctrlDomClockProbeMethod", {
      value(this: unknown) {
        return this;
      },
      writable: true,
    });
    const next = installSkipping().performance as unknown as Record<string, unknown>;
    expect(next.ctrlDomClockProbeGetter).toBe(42);
    expect((next.ctrlDomClockProbeMethod as () => unknown)()).toBe(performance);
  });

  test("a host mark replaced after an installation is the one the next installation's mark calls, with the virtual now as startTime", () => {
    installSkipping();
    const calls: unknown[][] = [];
    defineOnHostPerformance("mark", {
      value: (...args: unknown[]) => {
        calls.push(args);
      },
      writable: true,
    });
    const next = installSkipping();
    next.performance.mark("ctrl-dom-replaced-mark");
    expect(calls).toEqual([["ctrl-dom-replaced-mark", { startTime: expect.any(Number) }]]);
  });

  test("the object has the host's shape: Performance.prototype as its prototype and every host member as an own enumerable property", () => {
    const g = installSkipping();
    expect(Object.getPrototypeOf(g.performance)).toBe(Object.getPrototypeOf(performance));
    expect(Object.keys(g.performance)).toEqual(enumerableNames(performance));
  });

  test.each(["now", "mark", "measure"])("%s is an own writable, enumerable, configurable data property", (name) => {
    const g = installSkipping();
    expect(Object.getOwnPropertyDescriptor(g.performance, name)).toEqual({
      value: expect.any(Function),
      writable: true,
      enumerable: true,
      configurable: true,
    });
  });

  test("installing with Performance.prototype frozen (child process) defines now, mark and measure on the object and replaces Date and performance", async () => {
    const clockUrl = new URL("../../src/window/clock.ts", import.meta.url).href;
    const script = `
      Object.freeze(Performance.prototype);
      const { VirtualClock, installClock } = await import(${JSON.stringify(clockUrl)});
      const clock = new VirtualClock({ skip: true });
      const g = { Date, performance };
      const installed = installClock(clock, g);
      clock.skipped += 5000;
      console.log(JSON.stringify({
        own: ["now", "mark", "measure"].filter((name) => Object.hasOwn(g.performance, name)),
        performanceAhead: g.performance.now() - performance.now() > 4000,
        dateAhead: g.Date.now() - Date.now() > 4000,
      }));
      installed.uninstall();
    `;
    const { stdout } = await runNode(process.execPath, ["--input-type=module", "-e", script], {
      timeout: 8_000,
    });
    expect(JSON.parse(stdout)).toEqual({
      own: ["now", "mark", "measure"],
      performanceAhead: true,
      dateAhead: true,
    });
  });
});

describe("async context —https://nodejs.org/api/async_context.html#class-asynclocalstorage", () => {
  test("a timer callback runs in the async context it was scheduled in, as Node's timers do", async () => {
    const { AsyncLocalStorage } = await import("node:async_hooks");
    for (const skip of [false, true]) {
      const g = setup(skip);
      const store = new AsyncLocalStorage<string>();
      const seen: (string | undefined)[] = [];
      await new Promise<void>((resolve) => {
        store.run("A", () => g.setTimeout(() => seen.push(store.getStore()), 5));
        store.run("B", () => g.setTimeout(() => seen.push(store.getStore()), 5));
        g.setTimeout(() => resolve(), 10);
      });
      expect(seen).toEqual(["A", "B"]);
      installed!.uninstall();
      installed = null;
    }
  });

  test("an interval keeps its scheduling context on every run; an unref'd timer while skipping (real time) too", async () => {
    const { AsyncLocalStorage } = await import("node:async_hooks");
    const g = setup(true);
    const store = new AsyncLocalStorage<string>();
    const seen: (string | undefined)[] = [];
    await new Promise<void>((resolve) => {
      store.run("interval", () => {
        const i = g.setInterval(() => {
          seen.push(store.getStore());
          if (seen.length === 2) g.clearInterval(i);
        }, 5);
      });
      store.run("unref", () => {
        const h = g.setTimeout(() => {
          seen.push(store.getStore());
          resolve();
        }, 20);
        h.unref();
      });
    });
    expect(seen).toEqual(["interval", "interval", "unref"]);
  });
});

describe("loopTurn: a macrotask boundary without an event-loop turn when the loop is idle — https://html.spec.whatwg.org/#event-loop-processing-model, https://nodejs.org/en/learn/asynchronous-work/event-loop-timers-and-nexttick", () => {
  /** Runs on the check phase of the next event-loop turn without counting as pending work (unref'd). */
  const onNextTurn = (fn: () => void) => void setImmediate(fn).unref();
  const turn = () => new Promise<void>((resolve) => loopTurn(resolve));
  /** A turn of the event loop, so nothing queued by an earlier test is still pending. */
  const realTurn = () => new Promise<void>((resolve) => setImmediate(resolve));
  /** Lets the 1 ms turnless allowance run out, as a stalled machine does between two lines. */
  const stall = () => {
    const start = performance.now();
    while (performance.now() - start < 2);
  };

  test("idle loop: resolves after every microtask queued before it, and those they queue, without taking an event-loop turn", async () => {
    setup(true);
    const microtasks = [...Array.from({ length: 20 }, (_, i) => `microtask ${i}`), "microtask from a tick"];
    let turnless = false;
    // A stalled machine can let the 1 ms turnless allowance run out between two lines: the
    // microtasks drain either way, and one attempt in ten without a turn is the point.
    for (let attempt = 0; attempt < 10 && !turnless; attempt++) {
      await realTurn();
      const order: string[] = [];
      let turned = false;
      onNextTurn(() => (turned = true));
      let chain = Promise.resolve();
      for (let i = 0; i < 20; i++) chain = chain.then(() => void order.push(`microtask ${i}`));
      process.nextTick(() => queueMicrotask(() => order.push("microtask from a tick")));
      await turn();
      expect(order).toEqual(microtasks);
      turnless = !turned;
    }
    expect(turnless).toBe(true);
  });

  test("an immediate queued before it (React's scheduler) runs first: a real turn", async () => {
    setup(true);
    await realTurn();
    const order: string[] = [];
    setImmediate(() => order.push("immediate"));
    await turn();
    expect(order).toEqual(["immediate"]);
  });

  test("an immediate queued by a pending microtask runs first", async () => {
    setup(true);
    await realTurn();
    const order: string[] = [];
    void Promise.resolve().then(() => void setImmediate(() => order.push("immediate")));
    await turn();
    expect(order).toEqual(["immediate"]);
  });

  test("an immediate queued by a pending microtask runs first once the turnless allowance has run out too: the order does not depend on timing", async () => {
    setup(true);
    await realTurn();
    const order: string[] = [];
    void Promise.resolve().then(() => void setImmediate(() => order.push("immediate")));
    stall();
    await turn();
    expect(order).toEqual(["immediate"]);
  });

  test("a timer of the clock that falls due while the pending microtasks run takes a real turn", async () => {
    // Load the clock with a controlled performance.now() in a fresh process so Vitest's
    // monotonic clock stays real. The module captures the function on import.
    const clockUrl = new URL("../../src/window/clock.ts", import.meta.url).href;
    const script = `
      let now = 100;
      const descriptor = Object.getOwnPropertyDescriptor(performance, "now");
      Object.defineProperty(performance, "now", { configurable: true, value: () => now });
      const { VirtualClock, installClock, loopTurn } = await import(${JSON.stringify(clockUrl)});
      if (descriptor === undefined) delete performance.now;
      else Object.defineProperty(performance, "now", descriptor);
      const turn = () => new Promise((resolve) => loopTurn(resolve));

      async function run(delay) {
        // With no clock installed, loopTurn takes a real turn and records its time.
        await turn();
        const clock = new VirtualClock({ skip: true });
        const g = { Date, performance };
        const installed = installClock(clock, g);
        try {
          let turned = false;
          setImmediate(() => { turned = true; }).unref();
          g.setTimeout(() => {}, delay);
          // Put virtual time half a millisecond ahead of real time without reaching either timer.
          clock.skipIdle(0.5);
          queueMicrotask(() => { now += 0.75; });
          await turn();
          return turned;
        } finally {
          installed.uninstall();
        }
      }

      // Both runs use less than the 1 ms real-time allowance. Only the shorter timer falls due.
      console.log(JSON.stringify([await run(2), await run(1)]));
    `;
    const { stdout } = await runNode(process.execPath, ["--input-type=module", "-e", script], {
      timeout: 4_000,
    });
    expect(JSON.parse(stdout)).toEqual([false, true]);
  });

  test("after 1 ms of real time without an event-loop turn the next one is real, so Node's own timers are not starved", async () => {
    setup(true);
    await realTurn();
    let turned = false;
    onNextTurn(() => (turned = true));
    stall();
    await turn();
    expect(turned).toBe(true);
  });

  test("without a skipping clock it is setImmediate", async () => {
    setup(false);
    let turned = false;
    onNextTurn(() => (turned = true));
    await turn();
    expect(turned).toBe(true);
  });
});
