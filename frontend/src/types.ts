/** Shared types mirroring the backend domain models (data-center cluster). */

export type Policy = 'unrestricted' | 'prevention' | 'detect_recover' | 'preemption'

export type JobState = 'READY' | 'RUNNING' | 'BLOCKED' | 'DONE' | 'CANCELLED'

export type RunStatus = 'completed' | 'deadlock' | 'rejected'

export type ResourceKind = 'disk' | 'log_segment' | 'replication_lock'

export type JobRole = 'replica' | 'compactor' | 'backup' | 'monitor'

export type InstructionKind = 'compute' | 'acquire' | 'stage' | 'release'

export interface JobSnapshot {
  job_id: string
  name: string
  state: JobState
  step_index: number
  holding: string[]
  waiting_for: string | null
  priority: number
  role: JobRole
}

export interface WaitEdge {
  requester: string
  holder: string
  resource_id: string
  tick: number
}

export interface TickSnapshot {
  tick: number
  policy: Policy
  jobs: JobSnapshot[]
  ownership: Record<string, string | null>
  wait_edges: WaitEdge[]
  events: string[]
}

export interface RunMetrics {
  run_id: string
  version_id: string
  policy: Policy
  status: RunStatus
  frozen: boolean
  steps_executed: number
  ticks: number
  total_cost: number
  discarded_bytes: number
  recomputation_cost: number
  victims: number
  incidents: number
}

export interface RunResponse extends RunMetrics {
  snapshots: TickSnapshot[]
}

export interface VersionSummary {
  id: string
  name: string
  description: string
  created_at: string
  source: string
}

export interface VersionDetail {
  version: VersionSummary
  jobs: VersionJob[]
  resources: VersionResource[]
}

export interface VersionJob {
  id: string
  name: string
  priority: number
  role: JobRole
  steps: VersionStep[]
}

export interface VersionStep {
  step_index: number
  kind: InstructionKind
  resource_id: string | null
  duration: number
  cost: number
  bytes: number
  label: string
}

export interface VersionResource {
  id: string
  name: string
  kind: ResourceKind
  order_key: number
}

export interface ComparisonRun {
  run_id: string
  version_id: string
  policy: Policy
  status: RunStatus
  frozen: number | boolean
  steps_executed: number
  ticks: number
  total_cost: number
  discarded_bytes: number
  recomputation_cost: number
  victims: number
  incidents: number
}

export interface Comparison {
  version_id: string
  runs: ComparisonRun[]
  answer: {
    policy: Policy
    recomputation_cost: number
    discarded_bytes: number
    steps_executed: number
  } | null
}

export interface Incident {
  id: string
  run_id: string
  detected_tick: number
  cycle: string
  cycle_resources: string
  characterization: string
  resolved: number
}

export interface RecoveryAction {
  id: number
  incident_id: string
  run_id: string
  tick: number
  victim_job_id: string
  cost: number
  released_resources: string
  discarded_artifacts: string
  discarded_bytes: number
  recomputation_cost: number
  kind: 'recovery' | 'preemption'
  reason: string
}

export interface RunEvidence {
  run: Record<string, unknown>
  metrics: Record<string, number | string>
  events: {
    tick: number
    job_id: string | null
    event_type: string
    detail: string
  }[]
  ownership_changes: Record<string, unknown>[]
  wait_edges: WaitEdge[]
  incidents: Incident[]
  recovery_actions: RecoveryAction[]
}
