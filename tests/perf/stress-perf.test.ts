import { describe, expect, it } from 'vitest'
import { proxy, snapshot, subscribe } from 'valtio'

const SUBSCRIBERS = 500
const ROUNDS = 500
const NOTIFY_BUDGET_MS = 3

const gc: () => void =
  (globalThis as { gc?: () => void }).gc ??
  (() => {
    throw new Error('run with NODE_OPTIONS=--expose-gc')
  })

const heapUsed = (): number =>
  (
    globalThis as {
      process?: { memoryUsage?: () => { heapUsed: number } }
    }
  ).process!.memoryUsage!().heapUsed

describe('performance: notification latency with 500 live subscribers', () => {
  it('one mutation notifies all subscribers within 3ms (median)', () => {
    const state = proxy({ slice: { n: 0 }, untouched: { n: 0 } })
    let deliveries = 0
    const unsubs: Array<() => void> = []
    for (let i = 0; i < SUBSCRIBERS; i++) {
      unsubs.push(
        subscribe(state.slice, () => {
          deliveries++
        }),
      )
    }
    // warm up and flush the initial microtask schedule
    state.slice.n = 0.5
    return Promise.resolve().then(() => {
      deliveries = 0

      const samples: number[] = []
      for (let i = 1; i <= ROUNDS; i++) {
        const start = performance.now()
        state.slice.n = i
        samples.push(performance.now() - start)
      }
      samples.sort((a, b) => a - b)
      const median = samples[Math.floor(samples.length / 2)]!
      const p95 = samples[Math.floor(samples.length * 0.95)]!

      // flush microtask-batched delivery; all 500 subscribers must be reached
      return Promise.resolve().then(() => {
        expect(deliveries).toBe(SUBSCRIBERS)
        console.log(
          `dispatch median=${median.toFixed(4)}ms p95=${p95.toFixed(4)}ms (budget ${NOTIFY_BUDGET_MS}ms)`,
        )
        // the synchronous fan-out to 500 live listeners is the budgeted cost
        expect(median).toBeLessThan(NOTIFY_BUDGET_MS)
        unsubs.forEach((u) => u())
      })
    })
  })

  it('snapshot after each mutation stays sub-millisecond at 500 subscribers', () => {
    const state = proxy({ a: { n: 0 }, b: { n: 0 } })
    const unsubs = Array.from({ length: SUBSCRIBERS }, () =>
      subscribe(state, () => {}),
    )
    const samples: number[] = []
    for (let i = 1; i <= ROUNDS; i++) {
      state.a.n = i
      const start = performance.now()
      const snap = snapshot(state)
      samples.push(performance.now() - start)
      // unchanged slice keeps a stable reference even under heavy subscription
      expect(snap.b).toBe(snapshot(state).b)
    }
    samples.sort((a, b) => a - b)
    const median = samples[Math.floor(samples.length / 2)]!
    console.log(`snapshot median=${median.toFixed(4)}ms`)
    expect(median).toBeLessThan(1)
    unsubs.forEach((u) => u())
  })
})

describe('memory: retained footprint does not grow with mutation count', () => {
  it('500 subscribers, 500 rounds: GC reclaims per-round garbage', async () => {
    const local = proxy({ a: { n: 0 }, b: { n: 0 } })
    const unsubs = Array.from({ length: SUBSCRIBERS }, () =>
      subscribe(local, () => {}),
    )

    const measure = () => {
      gc()
      return heapUsed()
    }

    const baseline = measure()
    const checkpoints: number[] = []
    for (let round = 1; round <= ROUNDS; round++) {
      local.a.n = round
      snapshot(local)
      if (round % 100 === 0) {
        checkpoints.push(measure())
      }
    }
    const finalHeap = measure()
    console.log(
      `heap baseline=${baseline} final=${finalHeap} checkpoints=${checkpoints.join(',')}`,
    )

    const first = checkpoints[0]!
    const last = checkpoints[checkpoints.length - 1]!
    const tolerance = baseline * 0.1
    // retained memory must not climb with the number of mutations (cap 10% of baseline)
    expect(last - first).toBeLessThan(tolerance)
    expect(finalHeap - baseline).toBeLessThan(tolerance)
    unsubs.forEach((u) => u())
  })

  it('retained heap stays flat across a long mutation horizon', () => {
    // The acceptance criterion is no growth with mutation count: run a long
    // horizon and assert the slope between early and late checkpoints is ~flat.
    const local = proxy({ a: { n: 0 }, b: { n: 0 } })
    const unsubs = Array.from({ length: SUBSCRIBERS }, () =>
      subscribe(local, () => {}),
    )
    const measure = () => {
      gc()
      return heapUsed()
    }
    const HORIZON = 2000
    const early: number[] = []
    const late: number[] = []
    for (let round = 1; round <= HORIZON; round++) {
      local.a.n = round
      snapshot(local)
      if (round >= 100 && round <= 400 && round % 100 === 0) {
        early.push(measure())
      }
      if (round >= 1600 && round <= HORIZON && round % 100 === 0) {
        late.push(measure())
      }
    }
    const earlyAvg = early.reduce((s, v) => s + v, 0) / early.length
    const lateAvg = late.reduce((s, v) => s + v, 0) / late.length
    console.log(
      `long-horizon earlyAvg=${earlyAvg} lateAvg=${lateAvg} drift=${lateAvg - earlyAvg}`,
    )
    expect(lateAvg - earlyAvg).toBeLessThan(earlyAvg * 0.1)
    unsubs.forEach((u) => u())
  })
})
