// Virtual clock with idle time skipping.
//
// A test that awaits `findBy*`/`waitFor`/`user.click()`/`setTimeout` mostly waits for the app's
// own timers (debounces, mocked API latency, Suspense throttling, polling) or for waitFor's 50 ms
// interval and 1 s timeout. Nothing else can happen during those gaps: no microtask, no
// `setImmediate` (React's scheduler in Node), no I/O. Sleeping through them is pure wall time.
//
// The clock owns the timers created through the functions it installs (`setTimeout`,
// `setInterval`, their clears, and through them `window.setTimeout`, rAF and idle callbacks):
// they live in one binary heap driven by a single real host timer, so with skipping off they
// fire exactly when Node would have fired them. With skipping on, whenever the event loop is
// idle — no pending immediates and no I/O resource beyond the baseline — the clock jumps
// straight to the earliest timer: the skipped interval is added to the clock's offset, so
// `Date`, `performance.now()`, `event.timeStamp` and rAF timestamps all advance by it and app
// code sees time pass consistently (lodash's Date.now-based debounce, React's scheduler).
//
// Ordering is preserved: timers fire in (due, creation) order, one per macrotask (microtasks
// drain between them, as in Node), and only the earliest pending timer is ever skipped to, so
// a test awaiting a 50 ms timer resumes before a 300 ms debounce fires. Real I/O (sockets, fs,
// child processes, worker ports) blocks skipping, so real latency is never "skipped through".
//
// Unref'd timers stay on real time. `timeout.unref()` says "background: don't keep the process
// alive for me" — RPC and request timeouts (Vitest's birpc arms one per module fetch),
// watchdogs — never something a test waits for (browser code cannot even call it). While
// skipping, an unref'd timer moves to its own real host timer, so skipping to a later app timer
// can never fire an RPC timeout while that RPC is still in flight.
//
// HTML timer semantics: https://html.spec.whatwg.org/#timers (the map of active timers, run
// steps after a timeout). Node's Timeout object API (ref/unref/hasRef/refresh/close,
// Symbol.toPrimitive): https://nodejs.org/api/timers.html#class-timeout.

import { AsyncResource } from "node:async_hooks";
import { clearTimeout as nodeClearTimeout, setTimeout as nodeSetTimeout } from "node:timers";

type Callback = (...args: unknown[]) => unknown;

const hostSetTimeout = globalThis.setTimeout;
const hostClearTimeout = globalThis.clearTimeout;
const hostSetImmediate = globalThis.setImmediate;
const hostQueueMicrotask = globalThis.queueMicrotask;
const hostNextTick = process.nextTick;
const hostPerformance = globalThis.performance;
/** The host's performance.now(): real time, whatever clock is installed on the global. */
export const realNow: () => number = hostPerformance.now.bind(hostPerformance);
const getActiveResourcesInfo = process.getActiveResourcesInfo.bind(process);
const EMPTY_ARGS: unknown[] = [];
/** On the setTimeout/setInterval installClock puts on a global: its clock. Copies of the functions' own properties keep it. */
const $clock = Symbol("ctrl-dom.clock");

/**
 * One pending timer. Fields are `declare`d: the constructor assigns each one (a class field would
 * define it as `undefined` first).
 */
class TimerRecord {
  declare id: number;
  declare due: number;
  declare seq: number;
  declare delay: number;
  declare repeat: boolean;
  declare callback: Callback;
  declare args: unknown[];
  declare ref: boolean;
  /** Index in the heap, -1 when not scheduled (fired one-shot, cleared, real-time track). */
  declare index: number;
  declare clock: VirtualClock;
  declare handle: VirtualTimeout | null;
  /** Real host timer while on the real-time track (unref'd while skipping), else null. */
  declare real: ReturnType<typeof setTimeout> | null;
  /** realNow() at which `real` fires. */
  declare realDue: number;
  /** The async context in which this timer was scheduled (null for internal/user-agent tasks). */
  declare context: AsyncResource | null;

  constructor(
    clock: VirtualClock,
    id: number,
    due: number,
    seq: number,
    delay: number,
    repeat: boolean,
    callback: Callback,
    args: unknown[],
    createHandle = true,
  ) {
    this.id = id;
    this.due = due;
    this.seq = seq;
    this.delay = delay;
    this.repeat = repeat;
    this.callback = callback;
    this.args = args;
    this.ref = true;
    this.index = -1;
    this.clock = clock;
    this.handle = createHandle ? new VirtualTimeout(clock, this) : null;
    this.real = null;
    this.realDue = 0;
    this.context = createHandle ? new AsyncResource("Timeout") : null;
  }
  invoke(): void {
    if (this.context === null) {
      if (this.args.length === 0) this.callback();
      else Reflect.apply(this.callback, undefined, this.args);
      return;
    }
    if (this.args.length === 0) this.context.runInAsyncScope(this.callback, this.handle);
    else this.context.runInAsyncScope(Reflect.apply, null, this.callback, this.handle, this.args);
  }
}

/** Only completed one-shots need records outside the clock's active timer map. */
class FiredTimers {
  records: WeakMap<VirtualTimeout, TimerRecord> | null = new WeakMap();
}

const timerRecord = Symbol("timerRecord");
const timerFired = Symbol("timerFired");
const timerCleared = Symbol("timerCleared");

/** The handle setTimeout/setInterval return: Node's Timeout API surface. */
export class VirtualTimeout {
  #state: TimerRecord | FiredTimers | null;
  #id: number;
  #ref = true;

  constructor(_clock: VirtualClock, record: TimerRecord) {
    this.#state = record;
    this.#id = record.id;
  }

  get [timerRecord](): TimerRecord | undefined {
    const state = this.#state;
    return state instanceof FiredTimers ? state.records?.get(this) : (state ?? undefined);
  }

  [timerFired](record: TimerRecord, fired: FiredTimers): void {
    if (this.#state === fired) return;
    fired.records!.set(this, record);
    this.#state = fired;
  }

  [timerCleared](): void {
    if (this.#state instanceof FiredTimers) this.#state.records?.delete(this);
    this.#state = null;
  }

  ref(): this {
    this.#ref = true;
    const record = this[timerRecord];
    record?.clock._setRef(record, true);
    return this;
  }

  unref(): this {
    this.#ref = false;
    const record = this[timerRecord];
    record?.clock._setRef(record, false);
    return this;
  }

  hasRef(): boolean {
    return this.#ref;
  }

  get _destroyed(): boolean {
    const record = this[timerRecord];
    return record === undefined || (record.index === -1 && record.real === null);
  }

  refresh(): this {
    const record = this[timerRecord];
    record?.clock._refresh(record);
    return this;
  }

  close(): this {
    this[timerRecord]?.clock.clear(this);
    return this;
  }

  [Symbol.toPrimitive](): number {
    return this.#id;
  }

  [Symbol.dispose](): void {
    this[timerRecord]?.clock.clear(this);
  }
}

function before(a: TimerRecord, b: TimerRecord): boolean {
  return a.due < b.due || (a.due === b.due && a.seq < b.seq);
}

export interface VirtualClockOptions {
  /** Jump to the next timer whenever the event loop is idle (default false: real time only). */
  skip?: boolean;
}

/**
 * Timers on a min-heap, a monotonic `now()` (real time + skipped time), and the idle driver that
 * skips. One clock per window/test file; dispose() drops every pending timer. The `declare`d
 * fields are assigned by the constructor.
 */
export class VirtualClock {
  private fired: FiredTimers | null = null;
  /** ms added to real time by skipping. */
  declare skipped: number;
  /** Date.now() - performance.now() when the clock was created (epoch of now() = 0). */
  declare epochOffset: number;
  declare skip: boolean;
  declare heap: TimerRecord[];
  private indexed: Map<number, TimerRecord> | null = null;
  declare nextId: number;
  declare seq: number;
  declare refCount: number;
  declare hostTimer: ReturnType<typeof setTimeout> | null;
  declare hostDue: number;
  /** The timer that armed a transferable host wakeup, and the clock offset when it did. */
  private hostId = 0;
  private hostOffset = 0;
  /** Whether hostTimer is ref'd (a new host timer starts ref'd), so updateHostRef calls Node only on a change. */
  declare hostRefd: boolean;
  declare continuation: boolean;
  declare driverScheduled: boolean;
  /** The driver's next turn is a queued immediate (not the 1 ms timer it waits on during I/O). */
  declare driverImmediate: boolean;
  /** yieldZeroDelay turns (immediates) queued and not yet run: the clock's own, for busy(). */
  declare yieldImmediates: number;
  /** Tickets of the yieldZeroDelay waits that have taken a turn and not ended, oldest first: they end in this order. */
  declare yieldWaiters: number[];
  /** The next yieldZeroDelay ticket. */
  declare yieldTicket: number;
  /** Bumped by clearAll(): a yieldZeroDelay wait begun before it never ends, like a timer it dropped. */
  declare generation: number;
  declare idleTurns: number;
  declare disposed: boolean;
  /**
   * The I/O resource types active when the clock was created (stdio, the runner's IPC channel)
   * and, at the same index in ioBaseline, how many of each: what busy() compares against.
   */
  declare ioTypes: string[];
  declare ioBaseline: number[];
  /** busy()'s per-probe counts by ioTypes index, reused. */
  declare ioCounts: number[];

  constructor(options: VirtualClockOptions = {}) {
    this.skipped = 0;
    this.epochOffset = Date.now() - realNow();
    this.skip = options.skip === true;
    this.heap = [];
    this.nextId = 1;
    this.seq = 0;
    this.refCount = 0;
    this.hostTimer = null;
    this.hostDue = Infinity;
    this.hostRefd = true;
    this.continuation = false;
    this.driverScheduled = false;
    this.driverImmediate = false;
    this.yieldImmediates = 0;
    this.yieldWaiters = [];
    this.yieldTicket = 0;
    this.generation = 0;
    this.idleTurns = 0;
    this.disposed = false;
    this.ioTypes = [];
    this.ioBaseline = [];
    if (this.skip) {
      // Node opens stdout/stderr lazily, on first access. A clock installed before anything has
      // logged (a --import preload, a setup file) would otherwise count the reporter's first
      // write as pending I/O and stop skipping for the rest of the run. stdin too: the first
      // `import ... from "node:process"` builds that module's namespace from every process
      // property, which opens it (Base UI's suite does this after environment setup).
      if (typeof process === "object") {
        void process.stdin;
        void process.stdout;
        void process.stderr;
      }
      countIO(this.ioTypes, this.ioBaseline);
    }
    this.ioCounts = new Array(this.ioTypes.length).fill(0);
  }

  /**
   * Monotonic ms (performance.now() origin) including skipped time. React's scheduler reads
   * performance.now() constantly: in Sentry's suite profile ~250 ms sat in the host `now` under
   * this, a cost jsdom's performance.now() has too.
   */
  now(): number {
    return realNow() + this.skipped;
  }

  /** Epoch ms including skipped time (Date.now()). */
  epochNow(): number {
    return Math.floor(this.epochOffset + realNow() + this.skipped);
  }

  /**
   * https://html.spec.whatwg.org/#timer-initialisation-steps, with the delay jsdom's timers end up
   * with: converted as a WebIDL `long` (https://webidl.spec.whatwg.org/#es-long: truncated,
   * wrapped to 32 bits, NaN to 0), negative to 0, then Node's 1 ms minimum (jsdom schedules on
   * Node's setTimeout). The minimum matters while skipping: every setTimeout(0) hop (user-event's
   * wait between actions, React's scheduler) advances time by 1 ms as it does on Node, so a 16 ms
   * animation frame runs after as many hops as it would in real time.
   */
  schedule(callback: Callback, delay: unknown, args: unknown[], repeat: boolean): VirtualTimeout {
    let ms = Number(delay) | 0;
    if (ms < 1) ms = 1;
    const record = new TimerRecord(this, this.nextId++, this.now() + ms, this.seq++, ms, repeat, callback, args);
    // A closed window schedules no further work (https://html.spec.whatwg.org/#close-a-browsing-context).
    if (this.disposed) {
      record.handle![timerCleared]();
      return record.handle!;
    }
    this.indexed?.set(record.id, record);
    this.refCount++;
    this.push(record);
    this.armHost();
    this.kickDriver();
    return record.handle!;
  }

  /** Schedule a one-shot internal/user-agent callback with no handle or AsyncResource overhead. */
  scheduleInternal(callback: Callback, due: number, seq: number): void {
    if (this.disposed) return;
    const record = new TimerRecord(this, this.nextId++, due, seq, 1, false, callback, EMPTY_ARGS, false);
    this.refCount++;
    this.push(record);
    this.armHost();
    this.kickDriver();
  }

  /**
   * An internal record at (`due`, `seq`) among the timers, for a yieldZeroDelay wait out on a turn:
   * whatever fires timers next (the host timer armed for a later one, the continuation, the idle
   * driver) reaches it before any timer that sorts after it. Neither arms the host timer nor kicks
   * the driver (the wait's own turn ends it in the common case), and is not ref'd. Off the heap
   * again with unplace(), unless fired or dropped by clearAll().
   *
   * unplace() leaves a host timer armed for the record as it is, counted as armed for the next
   * timer: firing early only makes fireNext re-arm, whereas re-arming (after real time passed
   * behind an immediate; Node measures a new timer from the current time) would push a timer that
   * is already overdue one more real millisecond out, behind the immediates queued meanwhile.
   */
  place(callback: Callback, due: number, seq: number): TimerRecord {
    const record = new TimerRecord(this, this.nextId++, due, seq, 1, false, callback, EMPTY_ARGS, false);
    record.ref = false;
    this.push(record);
    return record;
  }

  unplace(record: TimerRecord): void {
    this.indexed?.delete(record.id);
    this.remove(record);
    const first = this.heap[0];
    if (this.hostDue === record.due && first !== undefined) this.hostDue = first.due;
  }

  /** Pop `first` from the heap, advance skipped time if needed, and reschedule or complete it. */
  private dequeueTop(first: TimerRecord): void {
    // While skipping, a timer run up to 1 ms early moves the clock to its due time, so a
    // callback never sees less time elapsed than its delay.
    if (this.skip && first.due > this.now()) this.skipped += first.due - this.now();
    this.pop();
    if (first.repeat) {
      // Node re-arms an interval one period after this run, not after its missed deadline.
      first.due = this.now() + first.delay;
      first.seq = this.seq++;
      this.push(first);
    } else {
      this.complete(first);
      if (first.ref) this.refCount--;
    }
  }

  /** Pop and invoke the earliest heap timer without queuing a continuation immediate. */
  fireTop(): void {
    const first = this.heap[0]!;
    this.dequeueTop(first);
    this.armHost();
    first.invoke();
  }

  /** Most callers keep the handle. Build the numeric index when it or an off-heap timer needs it. */
  get byId(): Map<number, TimerRecord> {
    if (this.indexed !== null) return this.indexed;
    const indexed = new Map<number, TimerRecord>();
    for (const record of this.heap) indexed.set(record.id, record);
    return (this.indexed = indexed);
  }

  /** clearTimeout/clearInterval: a VirtualTimeout or its numeric id. Returns false for foreign handles. */
  clear(handle: unknown): boolean {
    const record =
      handle instanceof VirtualTimeout
        ? handle[timerRecord]
        : typeof handle === "number"
          ? this.byId.get(handle)
          : undefined;
    if (record === undefined || record.clock !== this || (record.index === -1 && record.real === null)) return false;
    this.indexed?.delete(record.id);
    record.handle?.[timerCleared]();
    if (record.ref) this.refCount--;
    if (record.real !== null) {
      hostClearTimeout(record.real);
      record.real = null;
    }
    if (record.index !== -1) {
      this.remove(record);
      this.armHost();
    }
    return true;
  }

  /**
   * Let `ms` of idle time pass at once, as the idle driver would, unless a timer falls due in it
   * (the caller then waits for real, so that timer runs first). Returns whether the time passed.
   */
  skipIdle(ms: number): boolean {
    const first = this.heap[0];
    if (first !== undefined && first.due <= this.now() + ms) return false;
    this.skipped += ms;
    return true;
  }

  /** Pending (scheduled) timers. */
  get size(): number {
    return this.indexed?.size ?? this.heap.length;
  }

  _setRef(record: TimerRecord, ref: boolean): void {
    if (record.ref === ref) return;
    record.ref = ref;
    const live = record.index !== -1 || record.real !== null;
    if (live) this.refCount += ref ? 1 : -1;
    if (live && this.skip) {
      if (!ref && record.index !== -1) this.toRealTrack(record, Math.max(0, record.due - this.now()));
      else if (ref && record.real !== null) this.toVirtualTrack(record);
    }
    this.updateHostRef();
  }

  /** Move `record` off the heap onto its own unref'd real host timer firing in `delay` ms. */
  toRealTrack(record: TimerRecord, delay: number): void {
    // Off-heap timers still belong to the clock and clearAll() must be able to find them.
    this.byId.set(record.id, record);
    if (record.index !== -1) {
      // setTimeout(...).unref() can keep the wakeup it just armed. A change
      // in virtual time or a refresh makes the old native deadline unusable.
      if (delay > 1 && record.id === this.hostId && this.skipped === this.hostOffset && record.due === this.hostDue) {
        record.real = this.hostTimer;
        this.hostTimer = null;
        this.hostId = 0;
      }
      this.remove(record);
      this.armHost();
    }
    record.realDue = realNow() + delay;
    record.real ??= hostSetTimeout(this.fireReal, delay, record);
    record.real.unref?.();
  }

  toVirtualTrack(record: TimerRecord): void {
    hostClearTimeout(record.real!);
    record.real = null;
    record.due = this.now() + Math.max(0, record.realDue - realNow());
    record.seq = this.seq++;
    this.push(record);
    this.armHost();
    this.kickDriver();
  }

  fireReal = (record: TimerRecord): void => {
    record.real = null;
    if (this.disposed || !this.byId.has(record.id)) return;
    if (record.repeat) this.toRealTrack(record, record.delay);
    else this.complete(record);
    record.invoke();
  };

  private complete(record: TimerRecord): void {
    // The numeric index also lists internal tasks (byId builds it from the heap): drop every
    // finished record from it, or it keeps the task's callback and, through it, a closed window.
    this.indexed?.delete(record.id);
    if (record.handle !== null) record.handle[timerFired](record, (this.fired ??= new FiredTimers()));
  }

  _refresh(record: TimerRecord): void {
    if (this.disposed) return;
    if (record.real !== null) {
      hostClearTimeout(record.real);
      record.real = null;
      this.toRealTrack(record, record.delay);
      return;
    }
    if (record.index === -1) {
      // Node: refresh() on a fired one-shot reschedules it.
      this.indexed?.set(record.id, record);
      if (record.ref) this.refCount++;
      else if (this.skip) {
        // Unref'd timers stay on real time while skipping (see _setRef).
        this.toRealTrack(record, record.delay);
        return;
      }
    } else {
      this.remove(record);
    }
    record.due = this.now() + record.delay;
    record.seq = this.seq++;
    this.push(record);
    this.armHost();
    this.kickDriver();
  }

  /** Drop every pending timer; the clock goes on (a test file ended in a worker the next one shares). */
  clearAll(): void {
    if (this.fired !== null) {
      // Invalidate the refresh() data of all completed handles without retaining the handles.
      this.fired.records = null;
      this.fired = null;
    }
    for (const record of this.indexed?.values() ?? this.heap) {
      if (record.real !== null) hostClearTimeout(record.real);
      record.real = null;
      record.handle?.[timerCleared]();
      record.index = -1;
    }
    if (this.hostTimer !== null) hostClearTimeout(this.hostTimer);
    this.hostTimer = null;
    this.hostDue = Infinity;
    this.heap.length = 0;
    this.indexed?.clear();
    this.refCount = 0;
    this.yieldWaiters.length = 0;
    this.generation++;
  }

  dispose(): void {
    this.disposed = true;
    this.clearAll();
    // VM pools dispose without uninstalling: the next file must not see this clock as active.
    if (activeClock === this) activeClock = null;
  }

  // --- firing -------------------------------------------------------------------------------

  /** Keep one real host timer armed for the earliest due timer (ref'd while any timer is). */
  armHost(): void {
    if (this.disposed || this.continuation) return;
    const first = this.heap[0];
    if (first === undefined) {
      if (this.hostTimer !== null) hostClearTimeout(this.hostTimer);
      this.hostTimer = null;
      this.hostDue = Infinity;
      return;
    }
    if (this.hostTimer !== null && this.hostDue === first.due) {
      // Same deadline, but a ref'd timer may have been added or cleared behind it.
      this.updateHostRef();
      return;
    }
    if (this.hostTimer !== null) hostClearTimeout(this.hostTimer);
    this.hostDue = first.due;
    this.hostTimer = this.createHostTimer(first);
    this.hostRefd = true;
    this.updateHostRef();
  }

  private createHostTimer(first: TimerRecord): ReturnType<typeof setTimeout> {
    const delay = Math.max(0, first.due - this.now());
    // Pass only the id so a cleared timer can't keep its callback alive.
    // Within Node's 1 ms minimum, unref needs a fresh timeout anyway.
    if (delay > 1 && this.skip) {
      this.hostId = first.id;
      this.hostOffset = this.skipped;
      return hostSetTimeout(this.onHostTimer, delay, first.id);
    }
    this.hostId = 0;
    return hostSetTimeout(this.onHostTimer, delay);
  }

  updateHostRef(): void {
    const timer = this.hostTimer as unknown as { ref?(): void; unref?(): void } | null;
    const ref = this.refCount > 0;
    if (timer === null || ref === this.hostRefd) return;
    this.hostRefd = ref;
    if (ref) timer.ref?.();
    else timer.unref?.();
  }

  fireContinuation = (): void => {
    this.fireNext();
  };

  onHostTimer = (id?: number): void => {
    // A timer handed to an unref'd handle no longer drives the heap.
    if (id !== undefined && id !== this.hostId) {
      const record = this.indexed?.get(id);
      if (record !== undefined && record.real !== null) this.fireReal(record);
      return;
    }
    lastLoopTurn = realNow();
    this.hostTimer = null;
    this.hostDue = Infinity;
    this.fireNext();
  };

  /**
   * Run the earliest timer if it is due, then continue with the next due one on the following
   * macrotask (setImmediate: microtasks drain in between, as between Node timers).
   */
  fireNext(): void {
    this.continuation = false;
    if (this.disposed) return;
    const first = this.heap[0];
    // Host timers can fire a fraction of a ms early relative to performance.now().
    if (first === undefined || first.due > this.now() + 1) {
      this.armHost();
      return;
    }
    this.dequeueTop(first);
    const next = this.heap[0];
    // Only a skipping clock runs the next timer up to 1 ms early: in real time that would
    // shorten every hop of a chain of 1 ms timers.
    if (next !== undefined && next.due <= this.now() + (this.skip ? 1 : 0)) {
      this.continuation = true;
      hostSetImmediate(this.fireContinuation);
    } else {
      this.armHost();
    }
    // Last, so a throwing callback (reported by Node as an uncaught exception, as before)
    // leaves the clock consistent.
    first.invoke();
  }

  // --- skipping -----------------------------------------------------------------------------

  kickDriver(): void {
    if (!this.skip || this.driverScheduled || this.disposed) return;
    this.driverScheduled = true;
    this.driverImmediate = true;
    hostSetImmediate(this.driverTurn);
  }

  /** Immediates this clock has queued itself: the driver's next turn, a due-timer continuation, and yield turns. */
  get ownImmediates(): number {
    return (this.driverImmediate ? 1 : 0) + (this.continuation ? 1 : 0) + this.yieldImmediates;
  }

  /**
   * Runs on the check phase. Skips to the earliest timer once the loop has been idle for two
   * consecutive turns (pending promise reactions and the immediates they schedule settle first).
   */
  driverTurn = (): void => {
    lastLoopTurn = realNow();
    this.driverScheduled = false;
    this.driverImmediate = false;
    if (this.disposed || this.heap.length === 0) {
      this.idleTurns = 0;
      return;
    }
    const busy = this.busy();
    if (busy !== null) {
      this.idleTurns = 0;
      if (busy === "immediate") this.kickDriver();
      else {
        // I/O in flight: look again shortly without spinning.
        this.driverScheduled = true;
        hostSetTimeout(() => {
          this.driverScheduled = false;
          this.kickDriver();
        }, 1);
      }
      return;
    }
    if (++this.idleTurns < 2) {
      this.kickDriver();
      return;
    }
    this.idleTurns = 0;
    const first = this.heap[0]!;
    const gap = first.due - this.now();
    if (gap > 0) this.skipped += gap;
    if (this.hostTimer !== null) hostClearTimeout(this.hostTimer);
    this.hostTimer = null;
    this.hostDue = Infinity;
    try {
      this.fireNext();
    } finally {
      // A throwing callback (an uncaught exception for Node) must not stop the skipping.
      if (this.heap.length > 0) this.kickDriver();
    }
  };

  /**
   * null when idle; "immediate" when immediates are pending; "io" when I/O beyond the baseline is.
   * Timeouts never block skipping: the clock's own host timer, the test runner's. On a Vitest
   * worker's resources (four pipes and a timer) a probe takes ~0.18 µs warm and ~0.34 µs over a
   * fresh process's first 2,000, ~0.16 µs of it Node building the list; tallying into a Map took
   * 0.31 and 0.83 µs. `ownImmediates` queued immediates are disregarded: the clock's own, for a
   * caller outside the driver's turn (skipZeroDelayWait).
   */
  busy(ownImmediates = 0): "immediate" | "io" | null {
    const resources = getActiveResourcesInfo();
    const types = this.ioTypes;
    const baseline = this.ioBaseline;
    const counts = this.ioCounts;
    for (let k = 0; k < counts.length; k++) counts[k] = 0;
    let io = false;
    let immediates = 0;
    for (let i = 0; i < resources.length; i++) {
      const type = resources[i];
      if (type === "Immediate") {
        if (++immediates > ownImmediates) return "immediate";
        continue;
      }
      // Once I/O is found only an Immediate further on changes the answer.
      if (io || type === "Timeout") continue;
      let k = 0;
      while (k < types.length && types[k] !== type) k++;
      // A type the baseline lacks, or one more of a type than the baseline had.
      if (k === types.length || ++counts[k] > baseline[k]) io = true;
    }
    return io ? "io" : null;
  }

  // --- heap -----------------------------------------------------------------------------------

  push(record: TimerRecord): void {
    const heap = this.heap;
    record.index = heap.length;
    heap.push(record);
    this.up(record.index);
  }

  pop(): TimerRecord {
    const heap = this.heap;
    const top = heap[0]!;
    const last = heap.pop()!;
    top.index = -1;
    if (last !== top) {
      heap[0] = last;
      last.index = 0;
      this.down(0);
    }
    return top;
  }

  remove(record: TimerRecord): void {
    const heap = this.heap;
    const i = record.index;
    const last = heap.pop()!;
    record.index = -1;
    if (last !== record) {
      heap[i] = last;
      last.index = i;
      this.down(i);
      this.up(last.index);
    }
  }

  up(i: number): void {
    const heap = this.heap;
    const record = heap[i]!;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!before(record, heap[parent]!)) break;
      heap[i] = heap[parent]!;
      heap[i]!.index = i;
      i = parent;
    }
    heap[i] = record;
    record.index = i;
  }

  down(i: number): void {
    const heap = this.heap;
    const n = heap.length;
    const record = heap[i]!;
    for (;;) {
      const l = 2 * i + 1;
      if (l >= n) break;
      const r = l + 1;
      const child = r < n && before(heap[r]!, heap[l]!) ? r : l;
      if (!before(heap[child]!, record)) break;
      heap[i] = heap[child]!;
      heap[i]!.index = i;
      i = child;
    }
    heap[i] = record;
    record.index = i;
  }
}

/** The I/O resource types active right now into `types`, how many of each into `counts` (busy()'s baseline). */
function countIO(types: string[], counts: number[]): void {
  for (const type of getActiveResourcesInfo()) {
    if (type === "Timeout" || type === "Immediate") continue;
    const k = types.indexOf(type);
    if (k === -1) {
      types.push(type);
      counts.push(1);
    } else {
      counts[k]++;
    }
  }
}

// --- the clock the DOM reads (event.timeStamp) ---------------------------------------------

let activeClock: VirtualClock | null = null;

/** performance.now() of the active clock (event.timeStamp, https://dom.spec.whatwg.org/#dom-event-timestamp). */
export function clockNow(): number {
  return activeClock === null ? realNow() : activeClock.now();
}

/**
 * https://html.spec.whatwg.org/#queue-a-task for a task the user agent queues itself
 * (selectionchange), never through the global timer functions: like jsdom's internal task queue,
 * fake timers and setTimeout spies do not see it. A 0 ms timer on Node's own timers, in order with
 * the page's timers (Node runs timers of the same duration first in, first out); with a clock that
 * skips idle time active, a 0 ms timer on that clock instead, so it keeps its place among the
 * page's timers there and skipping goes on.
 */
export function queueUserAgentTask(task: () => void): void {
  if (activeClock !== null) activeClock.scheduleInternal(task, activeClock.now() + 1, activeClock.seq++);
  else nodeSetTimeout(task, 0);
}

/** setTimeout/clearTimeout for delayed tasks the user agent queues itself, on queueUserAgentTask's timers. */
export const userAgentTimers = {
  setTimeout(task: () => void, delay: number): unknown {
    return activeClock !== null ? activeClock.schedule(task, delay, EMPTY_ARGS, false) : nodeSetTimeout(task, delay);
  },
  clearTimeout(handle: unknown): void {
    if (activeClock === null || !activeClock.clear(handle)) nodeClearTimeout(handle as never);
  },
};

/** Whether a clock that skips idle time is active (the test file's timers run on it). */
export function clockSkipping(): boolean {
  return activeClock !== null;
}

/** The active skipping clock's skipIdle(ms); true without one (there is no clock to move). */
export function skipIdleTime(ms: number): boolean {
  return activeClock === null || activeClock.skipIdle(ms);
}

/**
 * Whether a wait done with `setTimeout(resolve, 0)` (Testing Library's asyncWrapper drain) can
 * take one event-loop turn instead of the two idle turns the driver waits before firing that
 * timer (driverTurn). True when the active clock skips idle time, `global.setTimeout` is still its
 * own (fake timers and spies replace it; user-event's timer observer copies its marker),
 * `global.setImmediate` is not faked, and the loop is idle as the driver sees it (no immediates
 * but the clock's own, no I/O beyond the baseline) with no timer due within 1 ms.
 *
 * From a microtask this is only a first look: microtasks still queued behind the caller can
 * schedule work (React's scheduler, through setImmediate) that the 0 ms timer would wait for. The
 * caller yields one turn and decides with skipZeroDelayWait there.
 */
export function canSkipZeroDelayWait(global: Global): boolean {
  const clock = activeClock;
  if (clock === null || !isClockTimer(global.setTimeout)) return false;
  const immediate = global.setImmediate as (Callback & { clock?: unknown; _isMockFunction?: boolean }) | undefined;
  if (typeof immediate !== "function" || immediate.clock !== undefined || immediate._isMockFunction === true)
    return false;
  if (clock.busy(clock.ownImmediates) !== null) return false;
  const first = clock.heap[0];
  return first === undefined || first.due > clock.now() + 1;
}

/**
 * canSkipZeroDelayWait, then that millisecond passes at once, as it would on the driver's second
 * idle turn. Called from the turn the caller yielded (a check-phase immediate): every microtask
 * queued before has run, and any immediate they scheduled shows as pending.
 */
export function skipZeroDelayWait(global: Global): boolean {
  return canSkipZeroDelayWait(global) && activeClock!.skipIdle(1);
}

/**
 * Whether `fn` is the setTimeout or setInterval installClock put on a global for the active
 * idle-skipping clock, or a function that copied its own properties (user-event's timer
 * observer): the timers it creates are the clock's, which knows every deadline.
 */
export function isClockTimer(fn: unknown): boolean {
  return (
    activeClock !== null && typeof fn === "function" && (fn as { [$clock]?: VirtualClock })[$clock] === activeClock
  );
}

/**
 * Whether immediates other than the active clock's own are queued: work that still has to run
 * before the event loop goes idle, such as React's scheduler continuing a render that ran past its
 * 5 ms slice. Without a clock every queued immediate counts.
 */
export function foreignImmediatesPending(): boolean {
  const resources = getActiveResourcesInfo();
  let immediates = 0;
  for (let i = 0; i < resources.length; i++) if (resources[i] === "Immediate") immediates++;
  return immediates > (activeClock === null ? 0 : activeClock.ownImmediates);
}

/** Real time of the last event-loop turn loopTurn knows of: its own, the driver's, a host timer's. */
let lastLoopTurn = 0;
/** Real time loopTurn lets pass between two event-loop turns. */
const MAX_TURNLESS_MS = 1;

/**
 * A macrotask boundary for a caller that yields so pending work can run, and has nothing of its
 * own to wait for: user-event between two actions and at the end of a call, Testing Library's
 * asyncWrapper drain. `resolve` runs where a `setImmediate(resolve)` would have run it, without
 * the event-loop turn when that turn has nothing else to do.
 *
 * A turn costs Node ~12.6 µs here even when empty (libuv polls for I/O on every one), and
 * user-event takes two to four per call: half of a `user.click()`. What a turn does for such a
 * caller is finish the microtasks (and process.nextTick callbacks) queued so far, with everything
 * they queue in turn, then run timers that are due, I/O that is ready and the immediates queued
 * before the caller's. So:
 *
 * - `resolve` is called from a process.nextTick callback queued from a microtask. Node runs its
 *   tick queue only once V8's microtask queue is empty (processTicksAndRejections in
 *   lib/internal/process/task_queues.js), so every microtask queued before, and every one those
 *   queued, has run by then, as at the end of a macrotask.
 * - There, the loop must be idle as the driver sees it (busy(): no immediate but the clock's own,
 *   which covers React's scheduler; no I/O resource beyond the baseline) with no timer of the
 *   clock's due. Otherwise the caller gets its real turn.
 * - Every MAX_TURNLESS_MS of real time a real turn is taken regardless, so Node's own timers (the
 *   test runner's timeout for a test that loops forever on `await user.click()`), unref'd timers
 *   and the runner's messages are never starved. That turn is asked for from the same tick
 *   callback, so `resolve` comes after the immediates the pending microtasks queued whether or
 *   not the allowance had run out: the order does not depend on how fast the machine is.
 *
 * Without a clock that skips idle time: `setImmediate(resolve)`.
 */
export function loopTurn(resolve: () => void): void {
  const clock = activeClock;
  if (clock === null) realTurn(resolve);
  else hostQueueMicrotask(() => hostNextTick(settleTurn, clock, resolve));
}

function settleTurn(clock: VirtualClock, resolve: () => void): void {
  if (
    activeClock === clock &&
    realNow() - lastLoopTurn <= MAX_TURNLESS_MS &&
    clock.busy(clock.ownImmediates) === null
  ) {
    const first = clock.heap[0];
    if (first === undefined || first.due > clock.now()) {
      resolve();
      return;
    }
  }
  realTurn(resolve);
}

function realTurn(resolve: () => void): void {
  hostSetImmediate(() => {
    lastLoopTurn = realNow();
    resolve();
  });
}

function yieldTurn(clock: VirtualClock, resolve: () => void): void {
  clock.yieldImmediates++;
  hostSetImmediate(() => {
    clock.yieldImmediates--;
    lastLoopTurn = realNow();
    resolve();
  });
}

/** A yieldZeroDelay wait that took a turn has ended, resolved or fallen back: out of line. */
function leaveYieldLine(clock: VirtualClock, ticket: number): void {
  const waiters = clock.yieldWaiters;
  const i = waiters.indexOf(ticket);
  if (i !== -1) waiters.splice(i, 1);
}

/**
 * A yieldZeroDelay wait out on a turn has ended other than at its place among the timers: the
 * place comes off the heap (unless clearAll() dropped it, generation) and the wait out of line.
 */
function leaveYieldWait(clock: VirtualClock, ticket: number, place: TimerRecord, generation: number): void {
  if (clock.generation === generation) clock.unplace(place);
  leaveYieldLine(clock, ticket);
}

/** How a yieldZeroDelay wait ended (the value `resolve` gets). */
export type YieldEnd = typeof YIELD_IDLE | typeof YIELD_TIMER | typeof YIELD_BEHIND_IMMEDIATES;
/** The loop was idle: nothing of anyone's is queued. */
export const YIELD_IDLE = 0;
/**
 * The wait ended through the 0 ms timer, at its place among the timers, or with others'
 * immediates still queued that were not queued yet when it first looked: work a timer, I/O or
 * an immediate started during the wait (upstream's 0 ms timer lets it run only so far).
 */
export const YIELD_TIMER = 1;
/**
 * Others' immediates were already queued when the wait first looked, after the microtasks and
 * ticks queued before it (the work the caller has just started, or work going on since before
 * it), and may still be queued: user-event yields for them when they are its action's.
 */
export const YIELD_BEHIND_IMMEDIATES = 2;

/**
 * A 0 ms macrotask yield on the active skipping clock (user-event's `yieldBetweenActions` and
 * RTL's `finishAsyncWrapper`): `resolve` runs where a `setTimeout(resolve, 0)` would have run it,
 * with the clock 1 ms on, without that timer and the two idle driver turns that skip to it, and
 * without an event-loop turn while the loop is idle.
 *
 * - Microtasks and ticks queued so far run first (`resolve` is called from a tick queued from a
 *   microtask), and so does a due user-agent task (selectionchange), as a task of its own.
 * - Immediates other code has queued (React's scheduler: passive effects after a commit) run
 *   first, as before the timer: the wait takes a `setImmediate` turn behind them. What they queue
 *   runs first too while the timer would still be pending, until the wait's millisecond has
 *   passed in real time; after that the timer would have fired ahead of the next immediate and
 *   of any timer set since, so the wait ends where it stands.
 * - A real turn is taken every MAX_TURNLESS_MS regardless, so Node's timers and IPC are never
 *   starved. Waits that have taken a turn end in the order they began.
 * - From its first turn on, the wait also holds its 0 ms timer's place among the clock's timers
 *   (VirtualClock.place, at `targetDue`/`cutoffSeq`): whatever fires timers while the wait is out
 *   on a turn (the clock's continuation immediate queued ahead of the turn, the host timer, the
 *   driver) ends it there, as it would fire that timer, before any timer set after the wait began
 *   (stock RTL's drain timer always fires before TanStack Query's notification timer set after it).
 * - An application timer due before the wait's, or I/O beyond the baseline: `onFallback`
 *   (default: a 0 ms timer of the clock's, in the wait's place among the timers).
 * - A wait begun before clearAll() (the next test file's reset) never ends, as its timer would
 *   not have run; one whose clock is uninstalled or disposed under it falls back.
 *
 * Virtual time moves on to the end of the wait's millisecond: by 1 ms when no real turn was taken,
 * by what is left of it after one (or up to its place, when that was fired). `resolve` gets a
 * YieldEnd: how the wait ended, and whose immediates may still be queued.
 */
export function yieldZeroDelay(resolve: (end: YieldEnd) => void, onFallback?: () => void): void {
  const clock = activeClock;
  if (clock === null || !clock.skip || clock.disposed) {
    if (onFallback !== undefined) onFallback();
    else realTurn(() => resolve(YIELD_TIMER));
    return;
  }
  const startReal = realNow();
  const targetDue = clock.now() + 1;
  const cutoffSeq = clock.seq++;
  const generation = clock.generation;
  let advanced = false;
  // Whether the microtasks and ticks queued so far have had a second round to run (see step).
  let drained = false;
  /** The wait's ticket in clock.yieldWaiters from its first real turn on, -1 before it. */
  let ticket = -1;
  /** From the first real turn on, the wait's place among the timers (VirtualClock.place). */
  let place: TimerRecord | null = null;
  /** Whether the place was fired: the wait ended there. */
  let endedAtPlace = false;
  /** Set at the first turn: YIELD_BEHIND_IMMEDIATES when others' immediates were queued then. */
  let ended: YieldEnd = YIELD_TIMER;
  const fallback = (): void => {
    if (ticket !== -1) leaveYieldWait(clock, ticket, place!, generation);
    if (onFallback !== undefined) onFallback();
    else if (activeClock === clock && !clock.disposed)
      clock.scheduleInternal(() => resolve(ended), targetDue, cutoffSeq);
    else realTurn(() => resolve(ended));
  };
  // An application timer already due before this wait: fall back now, not after yielding. The
  // caller's own 0 ms timer (RTL's drain timer) then takes its place in the queue here, ahead of
  // any timer the microtasks still queued go on to set, as when the wait was a timer from the start.
  const heap = clock.heap;
  for (let i = 0; i < heap.length; i++) {
    const record = heap[i]!;
    if (record.handle !== null && (record.due < targetDue || (record.due === targetDue && record.seq < cutoffSeq))) {
      fallback();
      return;
    }
  }
  const step = (): void => {
    // Ended at its place while this turn was queued: only the line is left to leave.
    if (endedAtPlace) {
      leaveYieldLine(clock, ticket);
      return;
    }
    if (activeClock !== clock || clock.disposed) {
      fallback();
      return;
    }
    // The clock's timers were dropped under this wait (the next test file's reset).
    if (clock.generation !== generation) return;
    const first = clock.heap[0];
    const firstDueBeforeUs =
      first !== undefined && (first.due < targetDue || (first.due === targetDue && first.seq < cutoffSeq));
    // Only user-agent tasks (handle === null, e.g. selectionchange) are flushed inline; app
    // timers (setTimeout) fall back immediately before any realTurn so spies and ordering match.
    if (firstDueBeforeUs && first.handle !== null) {
      fallback();
      return;
    }
    const waiters = clock.yieldWaiters;
    let busy: "immediate" | "io" | null = null;
    if (
      realNow() - lastLoopTurn > MAX_TURNLESS_MS ||
      // A wait out on its turn since before this one took its own: this one ends after it.
      (waiters.length !== 0 && waiters[0] !== ticket) ||
      // Others' immediates: behind those queued before the wait's first turn, and behind those
      // they queue while its millisecond lasts. (busy() answers "io" only without an immediate.)
      ((busy = clock.busy(clock.ownImmediates)) === "immediate" && (ticket === -1 || realNow() - startReal < 1))
    ) {
      if (ticket === -1) {
        // Before the first turn, which may run timers: whose immediates are queued now (busy() is
        // "immediate" here when computed, null when the turn was decided before it was).
        if (busy === "immediate" || clock.busy(clock.ownImmediates) === "immediate") ended = YIELD_BEHIND_IMMEDIATES;
        waiters.push((ticket = clock.yieldTicket++));
        place = clock.place(
          () => {
            endedAtPlace = true;
            resolve(ended);
          },
          targetDue,
          cutoffSeq,
        );
      }
      yieldTurn(clock, step);
      return;
    }
    if (busy === "io") {
      fallback();
      return;
    }
    if (!firstDueBeforeUs) {
      // No real turn and nothing due within the millisecond: let it pass whole. Otherwise only
      // what is left of it, so a turn's real time is not counted twice.
      if (!advanced && ticket === -1 && (first === undefined || first.due > clock.now() + 1)) {
        clock.skipped += 1;
      } else {
        const gap = targetDue - clock.now();
        if (gap > 0) clock.skipped += gap;
      }
      if (ticket !== -1) leaveYieldWait(clock, ticket, place!, generation);
      resolve(busy === "immediate" ? ended : YIELD_IDLE);
      return;
    }
    // A user-agent task is due. As a real task it would run after everything the current one
    // queued: give that a second round of microtasks and ticks first, so a tick that queues a
    // microtask (`queueMicrotask(() => process.nextTick(() => queueMicrotask(f)))`) still runs
    // `f` before the task, as it did when this wait took a timer turn.
    if (!drained) {
      drained = true;
      hostQueueMicrotask(() => hostNextTick(step));
      return;
    }
    drained = false;
    advanced = true;
    try {
      clock.fireTop();
    } finally {
      hostQueueMicrotask(() => hostNextTick(step));
    }
  };
  hostQueueMicrotask(() => hostNextTick(step));
}

/** Milliseconds the active clock has skipped (0 without one): what a traced span reads at start and end. */
export function clockSkipped(): number {
  return activeClock === null ? 0 : activeClock.skipped;
}

/** Drop the active clock's pending timers (window/file-reset.ts); nothing without one. */
export function clearActiveClockTimers(): void {
  activeClock?.clearAll();
}

/** The active clock's skipped time and pending timers (for test observability), or null without one. */
export function clockStats(): { skippedMs: number; pendingTimers: number } | null {
  return activeClock === null ? null : { skippedMs: activeClock.skipped, pendingTimers: activeClock.size };
}

// --- installing on a global ------------------------------------------------------------------

type Global = Record<PropertyKey, unknown>;

/** A Date constructor reading `clock` (new Date(), Date(), Date.now()); everything else is the native one's. */
export function virtualDate(clock: VirtualClock, NativeDate: DateConstructor): DateConstructor {
  // Date() (without `new`) returns ToDateString(now) (https://tc39.es/ecma262/#sec-date-constructor,
  // https://tc39.es/ecma262/#sec-todatestring), which has 1-second resolution. ES5 subclasses call
  // it and throw the string away: mockdate 3's compiled `_super.call(this)` runs on every
  // `new MockDate()` and `MockDate.now()`, i.e. every `new Date()` / `Date.now()` once it is
  // installed. So the string is cached for the clock's current whole second (the same
  // `clock.epochNow()` reading Date.now() returns) and re-formatted when the clock leaves that
  // second, either way, or when `getTimezoneOffset()` for that second changes (a `process.env.TZ`
  // change; V8's DateCache answers in ~10 ns, reading `process.env.TZ` costs ~125 ns). Measured:
  // Date() 463 → 21 ns, the mockdate pattern 587 → 125 ns; a hit allocates nothing.
  // Known limit: only the offset is compared, so after a TZ change between zones with the same
  // offset for that second (UTC → Africa/Abidjan) the string keeps the old zone name until the
  // second ends.
  const dateToString = NativeDate.prototype.toString;
  const getTzOffset = NativeDate.prototype.getTimezoneOffset;
  const setTime = NativeDate.prototype.setTime;
  // The scratch date starts invalid: constructing a Date with a finite time value computes its local
  // offset, and the process's first such computation has ICU detect the host time zone. Install
  // leaves that to whatever first needs local time (the first Date() call at the latest). Its
  // offset is NaN, never equal to cachedOffset, and the first call takes the refill branch anyway
  // (startMs is NaN).
  const cachedDate = new NativeDate(NaN);
  let startMs = NaN;
  let endMs = NaN;
  let cachedOffset = NaN;
  let cachedStr = "";
  // A rest parameter with the two common arities taken directly, the rest through
  // Reflect.construct. Seven formal parameters and an arity switch measured slower on the common
  // paths (rest / formals): new Date(ms) 29 / 38 ns, new Date() 46.5 / 50, three arguments
  // 104 / 115, a `class extends Date` instance 72 / 81, the mockdate pattern 125 / 136.
  function Date(this: unknown, ...args: unknown[]): unknown {
    if (new.target === undefined) {
      const raw = clock.epochNow();
      const offset = getTzOffset.call(cachedDate);
      if (!(raw >= startMs && raw < endMs) || offset !== cachedOffset) {
        const sec = Math.floor(raw / 1000);
        startMs = sec * 1000;
        endMs = startMs + 1000;
        setTime.call(cachedDate, startMs);
        cachedOffset = getTzOffset.call(cachedDate);
        cachedStr = dateToString.call(cachedDate);
      }
      return cachedStr;
    }
    const date =
      args.length === 1
        ? new NativeDate(args[0] as string | number)
        : args.length === 0
          ? new NativeDate(clock.epochNow())
          : Reflect.construct(NativeDate, args, NativeDate);
    if (new.target !== Date) Object.setPrototypeOf(date, new.target.prototype);
    return date;
  }
  Object.defineProperties(Date, {
    length: { value: 7 },
    prototype: { value: NativeDate.prototype, writable: false },
    now: { value: () => clock.epochNow(), writable: true, configurable: true },
    parse: { value: NativeDate.parse, writable: true, configurable: true },
    UTC: { value: NativeDate.UTC, writable: true, configurable: true },
  });
  return Date as unknown as DateConstructor;
}

/** A `performance` whose now() reads `clock`; the rest delegates to the native object. */
export function virtualPerformance(clock: VirtualClock, native: Performance): Performance {
  const perf = Object.create(Object.getPrototypeOf(native) as object) as Record<string, unknown>;
  for (let o: object | null = native; o !== null && o !== Object.prototype; o = Object.getPrototypeOf(o)) {
    for (const key of Reflect.ownKeys(o)) {
      if (key === "constructor" || (key in perf && Object.hasOwn(perf, key))) continue;
      const desc = Object.getOwnPropertyDescriptor(o, key)!;
      if (typeof desc.value === "function") {
        Object.defineProperty(perf, key, {
          value: (desc.value as Callback).bind(native),
          writable: true,
          configurable: true,
          enumerable: desc.enumerable,
        });
      } else if (desc.get !== undefined) {
        Object.defineProperty(perf, key, {
          get: () => Reflect.get(native, key),
          configurable: true,
          enumerable: desc.enumerable,
        });
      }
    }
  }
  Object.defineProperty(perf, "now", {
    value: () => clock.now(),
    writable: true,
    configurable: true,
    enumerable: true,
  });
  // Marks and measures default to "now" (https://w3c.github.io/user-timing/#dom-performance-mark,
  // #dom-performance-measure): the virtual now, or they would sit before the skipped time and a
  // measure from performance.now() would come out negative.
  type MarkOptions = { startTime?: number; detail?: unknown };
  type MeasureOptions = { start?: string | number; end?: string | number; duration?: number; detail?: unknown };
  const mark = native.mark.bind(native) as (name: string, options?: MarkOptions) => unknown;
  const measure = native.measure.bind(native) as (
    name: string,
    start?: string | MeasureOptions,
    end?: string,
  ) => unknown;
  Object.defineProperty(perf, "mark", {
    value: (name: string, options?: MarkOptions) =>
      mark(name, options?.startTime === undefined ? { ...options, startTime: clock.now() } : options),
    writable: true,
    configurable: true,
    enumerable: true,
  });
  Object.defineProperty(perf, "measure", {
    value: (name: string, start?: string | MeasureOptions, end?: string) => {
      if (typeof start === "object" && start !== null) {
        // Without end or duration it ends now; a lone duration stays the TypeError it is.
        const open = start.end === undefined && start.duration === undefined;
        return measure(name, open ? { ...start, end: clock.now() } : start);
      }
      if (end !== undefined) return measure(name, start, end);
      return measure(name, start === undefined ? { end: clock.now() } : { start, end: clock.now() });
    },
    writable: true,
    configurable: true,
    enumerable: true,
  });
  return perf as unknown as Performance;
}

const PROMISIFY_CUSTOM = Symbol.for("nodejs.util.promisify.custom");

export interface InstalledClock {
  clock: VirtualClock;
  /** Restore the global's previous timer functions, Date and performance, and dispose the clock. */
  uninstall(): void;
}

/**
 * Put `clock`'s timers on `global` (setTimeout, setInterval, clearTimeout, clearInterval), plus a
 * virtual `Date` and `performance` when the clock skips. The functions are plain writable data
 * properties without a `clock`/`_isMockFunction` property, so Testing Library and user-event
 * keep treating them as real timers, and fake timers can install over and restore them.
 * Clearing a handle the clock does not own falls through to the host's clear.
 */
export function installClock(clock: VirtualClock, global: Global): InstalledClock {
  const savedKeys: string[] = [];
  const savedDescs: (PropertyDescriptor | undefined)[] = [];
  const define = (name: string, value: unknown) => {
    savedKeys.push(name);
    savedDescs.push(Object.getOwnPropertyDescriptor(global, name));
    Object.defineProperty(global, name, { value, writable: true, enumerable: true, configurable: true });
  };
  const hostClearInterval = globalThis.clearInterval;
  const timers = {
    // Once disposed (the test file's window closed) nothing is scheduled and 0 is returned, as by
    // jsdom's closed window.
    setTimeout(callback: unknown, delay?: unknown, ...args: unknown[]): unknown {
      if (typeof callback !== "function") throw new TypeError('The "callback" argument must be of type function');
      return clock.disposed ? 0 : clock.schedule(callback as Callback, delay, args, false);
    },
    setInterval(callback: unknown, delay?: unknown, ...args: unknown[]): unknown {
      if (typeof callback !== "function") throw new TypeError('The "callback" argument must be of type function');
      return clock.disposed ? 0 : clock.schedule(callback as Callback, delay, args, true);
    },
    clearTimeout(handle?: unknown): void {
      if (handle == null) return;
      if (!clock.clear(handle)) hostClearTimeout(handle as never);
    },
    clearInterval(handle?: unknown): void {
      if (handle == null) return;
      if (!clock.clear(handle)) hostClearInterval(handle as never);
    },
  };
  // timers/promises-style `util.promisify(setTimeout)`.
  Object.defineProperty(timers.setTimeout, PROMISIFY_CUSTOM, {
    value: (delay?: number, value?: unknown) =>
      new Promise((resolve) => clock.schedule(resolve as Callback, delay, [value], false)),
  });
  Object.defineProperty(timers.setTimeout, $clock, { value: clock });
  Object.defineProperty(timers.setInterval, $clock, { value: clock });
  define("setTimeout", timers.setTimeout);
  define("setInterval", timers.setInterval);
  define("clearTimeout", timers.clearTimeout);
  define("clearInterval", timers.clearInterval);
  if (clock.skip) {
    // A contextified vm sandbox does not expose its realm's intrinsics as own properties: fall back
    // to this realm's Date (Date must follow the clock wherever its timers run, or Date-based
    // debounces would re-arm forever).
    const NativeDate = (typeof global.Date === "function" ? global.Date : Date) as DateConstructor;
    define("Date", virtualDate(clock, NativeDate));
    define(
      "performance",
      virtualPerformance(clock, (global.performance as Performance | undefined) ?? hostPerformance),
    );
    activeClock = clock;
  }
  return {
    clock,
    uninstall() {
      for (let i = 0; i < savedKeys.length; i++) {
        const name = savedKeys[i];
        const desc = savedDescs[i];
        if (desc === undefined) delete global[name];
        else Object.defineProperty(global, name, desc);
      }
      savedKeys.length = 0;
      savedDescs.length = 0;
      if (activeClock === clock) activeClock = null;
      clock.dispose();
    },
  };
}
