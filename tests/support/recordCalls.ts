import type { FakeTracker } from './fakeTracker.js';

export interface RecordedCall {
  method: string;
  args: unknown[];
}

/**
 * `tracker` behind a proxy that logs every method call made through it (reads too, which the fake's own
 * counters do not), in order. Calls the fake makes on itself are not logged: only what a command asks of it.
 */
export function recordCalls(tracker: FakeTracker): { tracker: FakeTracker; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const proxy = new Proxy(tracker, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        calls.push({ method: String(property), args });
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  return { tracker: proxy, calls };
}
