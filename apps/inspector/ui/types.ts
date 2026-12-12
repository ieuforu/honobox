export interface TraceEvent {
  kind: string
  ms: number
  data?: string
}
export interface Trace {
  id: string
  startedAt: string
  model: string
  source: 'lab' | 'live'
  scenario?: string
  status: string
  httpStatus: number
  durationMs: number
  firstOutputMs: number | null
  request?: unknown
  response?: string
  error?: string
  events?: TraceEvent[]
  truncated: boolean
}

export function assembleOutput(events: TraceEvent[] = []) {
  let text = ''
  const tools = new Map<number, { name: string; arguments: string; id: string }>()
  for (const event of events) {
    if (event.kind !== 'tool_delta' && event.kind !== 'chunk') continue
    try {
      const chunk = JSON.parse(event.data ?? '{}')
      if (!Array.isArray(chunk?.choices)) continue
      for (const choice of chunk.choices) {
        if (!choice || typeof choice !== 'object' || (choice.index ?? 0) !== 0) continue
        if (typeof choice.delta?.content === 'string') {
          text += choice.delta.content
        }
        if (!Array.isArray(choice.delta?.tool_calls)) continue
        for (const call of choice.delta.tool_calls) {
          if (!call || typeof call !== 'object') continue
          const callIndex =
            typeof call.index === 'number' && Number.isInteger(call.index) && call.index >= 0
              ? call.index
              : 0
          const item = tools.get(callIndex) ?? { name: '', arguments: '', id: '' }
          if (typeof call.function?.name === 'string') {
            item.name += call.function.name
          }
          if (typeof call.function?.arguments === 'string') {
            item.arguments += call.function.arguments
          }
          if (typeof call.id === 'string' && call.id) item.id = call.id
          tools.set(callIndex, item)
        }
      }
    } catch {
      /* Raw events remain available if a provider sends an unknown shape. */
    }
  }
  return { text, tools: [...tools.values()] }
}
