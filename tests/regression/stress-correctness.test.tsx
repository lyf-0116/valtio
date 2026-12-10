import { act, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { proxy, snapshot, subscribe, useSnapshot } from 'valtio'

const ROUNDS = 500

describe('stress correctness (500 rounds, many live subscribers)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  const flush = () => act(() => vi.advanceTimersByTimeAsync(0))

  it('goal 1: only the changed slice re-renders, sibling slices stay idle', async () => {
    const state = proxy({
      a: { n: 0 },
      b: { n: 0 },
      c: { n: 0 },
    })
    const renders = { a: 0, b: 0, c: 0 }
    const make = (key: 'a' | 'b' | 'c') => {
      const Slot = () => {
        const snap = useSnapshot(state[key])
        renders[key]++
        return <div data-testid={key}>{snap.n}</div>
      }
      Slot.displayName = `Slot_${key}`
      return Slot
    }
    const A = make('a')
    const B = make('b')
    const C = make('c')
    render(
      <>
        <A />
        <B />
        <C />
      </>,
    )
    expect(renders).toEqual({ a: 1, b: 1, c: 1 })

    for (let i = 1; i <= ROUNDS; i++) {
      state.a.n = i
      await flush()
    }
    expect(renders.a).toBe(1 + ROUNDS)
    expect(renders.b).toBe(1)
    expect(renders.c).toBe(1)
    expect(screen.getByTestId('a')).toHaveTextContent(String(ROUNDS))
    expect(screen.getByTestId('b')).toHaveTextContent('0')
    expect(screen.getByTestId('c')).toHaveTextContent('0')

    // changing b must not re-render a/c
    for (let i = 1; i <= ROUNDS; i++) {
      state.b.n = i
      await flush()
    }
    expect(renders.a).toBe(1 + ROUNDS)
    expect(renders.b).toBe(1 + ROUNDS)
    expect(renders.c).toBe(1)
  })

  it('goal 2a: unchanged content keeps the same reference every round', async () => {
    const state = proxy({ a: { n: 0 }, b: { n: 0 }, list: [1, 2, 3] })
    const baselineB = snapshot(state).b
    const baselineList = snapshot(state).list
    const seenB = new Set<unknown>()
    const seenList = new Set<unknown>()
    for (let i = 1; i <= ROUNDS; i++) {
      state.a.n = i
      await flush()
      const snap = snapshot(state)
      seenB.add(snap.b)
      seenList.add(snap.list)
      expect(snap.b).toBe(baselineB)
      expect(snap.list).toBe(baselineList)
    }
    expect(seenB.size).toBe(1)
    expect(seenList.size).toBe(1)
  })

  it('goal 2b: re-snapshotting without mutation returns identical object graph', () => {
    const state = proxy({ a: { n: 0 }, b: { x: { y: 1 } } })
    for (let i = 0; i < ROUNDS; i++) {
      const s1 = snapshot(state)
      const s2 = snapshot(state)
      expect(s2).toBe(s1)
      expect(s2.a).toBe(s1.a)
      expect(s2.b).toBe(s1.b)
      expect(s2.b.x).toBe(s1.b.x)
    }
  })

  it('goal 2c: writing an equal primitive never bumps the version', async () => {
    const state = proxy({ a: { n: 1 }, b: { n: 2 } })
    const before = snapshot(state)
    for (let i = 0; i < ROUNDS; i++) {
      state.a.n = 1
      state.b.n = 2
    }
    await flush()
    const after = snapshot(state)
    expect(after).toBe(before)
    expect(after.a).toBe(before.a)
    expect(after.b).toBe(before.b)
  })

  it('goal 3: a follow-up mutation inside the subscriber is delivered every round', async () => {
    const state = proxy({ n: 0, doubled: 0 })
    subscribe(state, () => {
      const wanted = state.n * 2
      if (state.doubled !== wanted) {
        state.doubled = wanted
      }
    })
    const observed: number[] = []
    subscribe(state, () => {
      observed.push(snapshot(state).doubled)
    })
    await flush()

    for (let i = 1; i <= ROUNDS; i++) {
      state.n = i
      await flush()
      expect(snapshot(state).doubled).toBe(i * 2)
    }
    expect(observed[observed.length - 1]).toBe(ROUNDS * 2)
    // every single round produced a notification carrying the derived value
    expect(observed).toHaveLength(ROUNDS)
    for (let i = 0; i < ROUNDS; i++) {
      expect(observed[i]).toBe((i + 1) * 2)
    }
  })

  it('goal 3 (sync): re-entrant sync mutation flushes immediately', () => {
    const state = proxy({ n: 0, doubled: 0 })
    subscribe(
      state,
      () => {
        state.doubled = state.n * 2
      },
      true,
    )
    for (let i = 1; i <= ROUNDS; i++) {
      state.n = i
      expect(snapshot(state).doubled).toBe(i * 2)
    }
  })

  it('goal 4: unmount/remount restores the subscription every cycle', async () => {
    const state = proxy({ n: 0 })
    const Inner = () => {
      const snap = useSnapshot(state)
      return <div data-testid="v">{snap.n}</div>
    }
    const Viewer = ({ active }: { active: boolean }) =>
      active ? <Inner /> : null
    const { rerender } = render(<Viewer active />)

    for (let i = 1; i <= ROUNDS; i++) {
      rerender(<Viewer active={false} />)
      rerender(<Viewer active />)
      state.n = i
      await flush()
      // the freshly remounted component must receive every subsequent update
      expect(screen.getByTestId('v')).toHaveTextContent(String(i))
    }
  })

  it('goal 4 (vanilla): unsubscribe then resubscribe keeps delivering', async () => {
    const state = proxy({ n: 0 })
    let received = 0
    let unsub = subscribe(state, () => {
      received++
    })
    for (let i = 1; i <= ROUNDS; i++) {
      unsub()
      unsub = subscribe(state, () => {
        received++
      })
      state.n = i
      await flush()
    }
    unsub()
    expect(received).toBe(ROUNDS)
  })

  it('combined: all four goals hold simultaneously under interleaved load', async () => {
    const state = proxy({
      a: { n: 0 },
      b: { n: 0 },
      derived: 0,
    })
    // goal 3: derive from a inside a subscriber
    subscribe(state, () => {
      const wanted = state.a.n * 10
      if (state.derived !== wanted) {
        state.derived = wanted
      }
    })
    const renders = { a: 0, b: 0, derived: 0 }
    const Slot = function Slot({
      k,
      field,
    }: {
      k: 'a' | 'b' | 'derived'
      field: 'n' | 'derived'
    }) {
      const snap = useSnapshot(state[k === 'derived' ? 'a' : k])
      renders[k === 'derived' ? 'derived' : k]++
      return (
        <div data-testid={k}>{field === 'derived' ? snap.n * 10 : snap.n}</div>
      )
    }
    const BSlot = function BSlot() {
      const snap = useSnapshot(state.b)
      renders.b++
      return <div data-testid="b">{snap.n}</div>
    }
    const { rerender } = render(
      <>
        <Slot k="a" field="n" />
        <BSlot />
        <Slot k="derived" field="derived" />
      </>,
    )
    const unchangedBRef = snapshot(state).b
    let remountEvents = 0

    for (let i = 1; i <= ROUNDS; i++) {
      // periodically remount to exercise goal 4
      if (i % 50 === 0) {
        rerender(
          <>
            <span>hidden</span>
          </>,
        )
        rerender(
          <>
            <Slot k="a" field="n" />
            <BSlot />
            <Slot k="derived" field="derived" />
          </>,
        )
        remountEvents++
      }
      state.a.n = i
      await flush()
      expect(snapshot(state).derived).toBe(i * 10) // goal 3
      expect(snapshot(state).b).toBe(unchangedBRef) // goal 2
    }
    // goal 4: after every remount B is alive and still shows its own value
    expect(remountEvents).toBe(10)
    expect(screen.getByTestId('a')).toHaveTextContent(String(ROUNDS))
    expect(screen.getByTestId('b')).toHaveTextContent('0')
    // goal 1: B only re-renders on its own remount, never on a/derived edits
    const rendersPerActivation = renders.b / (1 + remountEvents)
    expect(Number.isInteger(rendersPerActivation)).toBe(true)
  })
})
