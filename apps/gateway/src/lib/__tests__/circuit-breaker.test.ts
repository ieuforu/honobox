import { describe, expect, it } from 'vitest'
import { CircuitBreaker } from '../circuit-breaker.js'

describe('CircuitBreaker', () => {
  it('opens after the failure threshold and recovers after a successful probe', () => {
    let now = 1_000
    const breaker = new CircuitBreaker(2, 500, () => now)

    breaker.recordFailure('model-a')
    expect(breaker.getState('model-a')).toBe('closed')
    expect(breaker.canAttempt('model-a')).toBe(true)

    breaker.recordFailure('model-a')
    expect(breaker.getState('model-a')).toBe('open')
    expect(breaker.canAttempt('model-a')).toBe(false)

    now += 500
    expect(breaker.getState('model-a')).toBe('half-open')
    expect(breaker.canAttempt('model-a')).toBe(true)
    expect(breaker.canAttempt('model-a')).toBe(false)

    breaker.recordSuccess('model-a')
    expect(breaker.getState('model-a')).toBe('closed')
  })

  it('reopens the circuit when the half-open probe fails', () => {
    let now = 0
    const breaker = new CircuitBreaker(1, 100, () => now)

    breaker.recordFailure('model-a')
    now = 100
    expect(breaker.canAttempt('model-a')).toBe(true)

    breaker.recordFailure('model-a')
    expect(breaker.getState('model-a')).toBe('open')
    expect(breaker.canAttempt('model-a')).toBe(false)
  })

  it('releases an unsettled half-open probe so a subsequent request is not locked out', () => {
    let now = 0
    const breaker = new CircuitBreaker(1, 100, () => now)

    breaker.recordFailure('model-a')
    expect(breaker.getState('model-a')).toBe('open')

    // Releasing while still open is a no-op
    breaker.releaseProbe('model-a')
    expect(breaker.canAttempt('model-a')).toBe(false)

    // Advance past cooldown -> half-open
    now = 100
    expect(breaker.getState('model-a')).toBe('half-open')
    expect(breaker.canAttempt('model-a')).toBe(true)
    // While probe is in flight, concurrent attempts are rejected
    expect(breaker.canAttempt('model-a')).toBe(false)

    // Probe aborts before settling -> releaseProbe unblocks the next caller
    breaker.releaseProbe('model-a')
    expect(breaker.getState('model-a')).toBe('half-open')
    expect(breaker.canAttempt('model-a')).toBe(true)

    // Next probe succeeds -> circuit closes
    breaker.recordSuccess('model-a')
    expect(breaker.getState('model-a')).toBe('closed')
    breaker.releaseProbe('model-a')
    expect(breaker.canAttempt('model-a')).toBe(true)
  })

  it('ignores stale completions, cancels, and failures from pre-open stragglers while protecting an active half-open probe', () => {
    let now = 0
    const breaker = new CircuitBreaker(2, 500, () => now)

    // Five concurrent requests enter while the circuit is closed
    const reqA = breaker.beginAttempt('model-a')
    const reqB = breaker.beginAttempt('model-a')
    const stragglerSuccess = breaker.beginAttempt('model-a')
    const stragglerAbort = breaker.beginAttempt('model-a')
    const stragglerFail = breaker.beginAttempt('model-a')

    expect(reqA.allowed && reqB.allowed && stragglerSuccess.allowed).toBe(true)

    // Requests A and B fail and trip the circuit open
    breaker.recordFailure('model-a', reqA)
    breaker.recordFailure('model-a', reqB)
    expect(breaker.getState('model-a')).toBe('open')

    // Pre-open straggler succeeding after circuit opened must NOT close the open circuit
    breaker.recordSuccess('model-a', stragglerSuccess)
    expect(breaker.getState('model-a')).toBe('open')
    expect(breaker.beginAttempt('model-a').allowed).toBe(false)

    // Advance past cooldown -> half-open, and acquire the single probe
    now = 500
    expect(breaker.getState('model-a')).toBe('half-open')
    const probe = breaker.beginAttempt('model-a')
    expect(probe.allowed).toBe(true)
    expect(breaker.beginAttempt('model-a').allowed).toBe(false)

    // Pre-open stragglers aborting or failing must NOT unlock or clobber the active half-open probe
    breaker.releaseProbe('model-a', stragglerAbort)
    expect(breaker.beginAttempt('model-a').allowed).toBe(false)
    breaker.recordFailure('model-a', stragglerFail)
    expect(breaker.getState('model-a')).toBe('half-open')
    expect(breaker.beginAttempt('model-a').allowed).toBe(false)

    // The active half-open probe succeeds -> circuit closes
    breaker.recordSuccess('model-a', probe)
    expect(breaker.getState('model-a')).toBe('closed')

    // Late pre-recovery stragglers failing must not re-trip the freshly recovered circuit
    breaker.recordFailure('model-a', stragglerAbort)
    breaker.recordFailure('model-a', stragglerSuccess)
    expect(breaker.getState('model-a')).toBe('closed')
    expect(breaker.beginAttempt('model-a').allowed).toBe(true)
  })
})
