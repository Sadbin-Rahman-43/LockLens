/** Thin API client for the LockLens backend. */

import type {
  Comparison,
  Policy,
  RunResponse,
  VersionDetail,
  VersionSummary,
} from './types'

const BASE = '/api'

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${BASE}${path}`, {
    headers: { 'Content-Type': 'application/json' },
    ...init,
  })
  if (!response.ok) {
    const detail = await response.text()
    throw new Error(`${response.status} ${response.statusText}: ${detail}`)
  }
  return response.json() as Promise<T>
}

export function listVersions(): Promise<VersionSummary[]> {
  return request<VersionSummary[]>('/versions')
}

export function getVersion(versionId: string): Promise<VersionDetail> {
  return request<VersionDetail>(`/versions/${versionId}`)
}

export function runWorkload(versionId: string, policy: Policy): Promise<RunResponse> {
  return request<RunResponse>('/runs', {
    method: 'POST',
    body: JSON.stringify({ version_id: versionId, policy }),
  })
}

/**
 * Replay a workload under every policy and return the comparison.
 *
 * This replays the runs rather than only reading what is already stored, so
 * the comparison always reflects the current workload.
 */
export function comparePolicies(versionId: string): Promise<Comparison> {
  return request<Comparison>('/compare', {
    method: 'POST',
    body: JSON.stringify({ version_id: versionId }),
  })
}
