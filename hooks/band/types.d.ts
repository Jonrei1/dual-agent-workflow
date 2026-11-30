export type BgItem = { id: string; kind: 'task' | 'agent'; label: string; startedAt: number }
export type Bg = { items: BgItem[]; hidden: boolean; autopilot: string | null; failedQueries: string[] }

declare module 'claude-code' {
  interface PluginState {
    'dual-agent-workflow': { bg: Bg }
  }
}
