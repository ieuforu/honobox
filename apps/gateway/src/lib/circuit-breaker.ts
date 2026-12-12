type CircuitState = 'closed' | 'open' | 'half-open'

interface CircuitEntry {
  failures: number
  openedAt?: number
  probeToken: symbol | null
  generation: number
}

export interface CircuitAttempt {
  allowed: boolean
  generation: number
  probeToken: symbol | null
}

const MAX_TRACKED_GENERATIONS = 1024

export class CircuitBreaker {
  private readonly circuits = new Map<string, CircuitEntry>()
  private readonly generations = new Map<string, number>()

  constructor(
    private readonly failureThreshold = 3,
    private readonly cooldownMs = 30_000,
    private readonly now = () => Date.now(),
  ) {}

  private currentGeneration(key: string): number {
    return this.generations.get(key) ?? 0
  }

  private bumpGeneration(key: string): number {
    const next = this.currentGeneration(key) + 1
    this.generations.delete(key)
    this.generations.set(key, next)
    if (this.generations.size > MAX_TRACKED_GENERATIONS) {
      for (const candidate of this.generations.keys()) {
        if (!this.circuits.has(candidate) && candidate !== key) {
          this.generations.delete(candidate)
          if (this.generations.size <= MAX_TRACKED_GENERATIONS) break
        }
      }
    }
    return next
  }

  beginAttempt(key: string): CircuitAttempt {
    const entry = this.circuits.get(key)
    const generation = entry?.generation ?? this.currentGeneration(key)
    if (entry?.openedAt === undefined) {
      return { allowed: true, generation, probeToken: null }
    }

    if (this.now() - entry.openedAt < this.cooldownMs) {
      return { allowed: false, generation, probeToken: null }
    }
    if (entry.probeToken !== null) {
      return { allowed: false, generation, probeToken: null }
    }

    const probeToken = Symbol('half-open-probe')
    entry.probeToken = probeToken
    return { allowed: true, generation, probeToken }
  }

  canAttempt(key: string): boolean {
    return this.beginAttempt(key).allowed
  }

  releaseProbe(key: string, attempt?: CircuitAttempt): void {
    const entry = this.circuits.get(key)
    if (!entry || this.getState(key) !== 'half-open') return
    if (attempt !== undefined && (!attempt.probeToken || entry.probeToken !== attempt.probeToken)) {
      return
    }
    entry.probeToken = null
  }

  recordSuccess(key: string, attempt?: CircuitAttempt): void {
    const entry = this.circuits.get(key)
    if (!entry) return

    if (entry.openedAt !== undefined) {
      if (
        attempt !== undefined &&
        (!attempt.probeToken ||
          entry.probeToken !== attempt.probeToken ||
          entry.generation !== attempt.generation)
      ) {
        return
      }
      this.bumpGeneration(key)
    }

    this.circuits.delete(key)
  }

  recordFailure(key: string, attempt?: CircuitAttempt): void {
    const currentGen = this.currentGeneration(key)
    if (attempt !== undefined && attempt.generation !== currentGen) {
      return
    }

    const entry = this.circuits.get(key) ?? {
      failures: 0,
      probeToken: null,
      generation: currentGen,
    }

    if (entry.openedAt !== undefined) {
      if (
        attempt !== undefined &&
        (!attempt.probeToken || entry.probeToken !== attempt.probeToken)
      ) {
        return
      }
      entry.openedAt = this.now()
      entry.probeToken = null
      entry.generation = this.bumpGeneration(key)
      this.circuits.set(key, entry)
      return
    }

    entry.failures += 1
    if (entry.failures >= this.failureThreshold) {
      entry.openedAt = this.now()
      entry.probeToken = null
      entry.generation = this.bumpGeneration(key)
    }
    this.circuits.set(key, entry)
  }

  getState(key: string): CircuitState {
    const entry = this.circuits.get(key)
    if (entry?.openedAt === undefined) return 'closed'
    return this.now() - entry.openedAt >= this.cooldownMs ? 'half-open' : 'open'
  }

  reset(): void {
    this.circuits.clear()
    this.generations.clear()
  }
}

export const modelCircuitBreaker = new CircuitBreaker()
