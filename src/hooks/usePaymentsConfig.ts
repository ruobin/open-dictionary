import { useEffect, useSyncExternalStore } from 'react'
import { fetchPaymentsConfig, type PaymentsConfig } from '../api/payments'

interface PaymentsSnapshot {
  config: PaymentsConfig | null
  loaded: boolean
}

let snapshot: PaymentsSnapshot = { config: null, loaded: false }
let modalOpen = false
let inflight: Promise<void> | null = null
let lastLoadedAt = 0

const configListeners = new Set<() => void>()
const modalListeners = new Set<() => void>()

function publishConfig(next: PaymentsSnapshot): void {
  snapshot = next
  for (const fn of configListeners) fn()
}

function subscribeConfig(fn: () => void): () => void {
  configListeners.add(fn)
  return () => configListeners.delete(fn)
}

function subscribeModal(fn: () => void): () => void {
  modalListeners.add(fn)
  return () => modalListeners.delete(fn)
}

function loadConfig(force = false): void {
  if (inflight) return
  if (!force && lastLoadedAt > 0 && Date.now() - lastLoadedAt < 60_000) return
  inflight = fetchPaymentsConfig()
    .then((config) => {
      lastLoadedAt = Date.now()
      publishConfig({ config, loaded: true })
    })
    .finally(() => {
      inflight = null
    })
}

export function openSupportModal(): void {
  if (modalOpen) return
  modalOpen = true
  for (const fn of modalListeners) fn()
}

export function closeSupportModal(): void {
  if (!modalOpen) return
  modalOpen = false
  for (const fn of modalListeners) fn()
}

export function usePaymentsConfig(): PaymentsSnapshot {
  const state = useSyncExternalStore(subscribeConfig, () => snapshot)
  useEffect(() => {
    loadConfig(false)
  }, [])
  return state
}

export function useSupportModalState(): { open: boolean; openModal: () => void; closeModal: () => void } {
  const open = useSyncExternalStore(subscribeModal, () => modalOpen)
  return { open, openModal: openSupportModal, closeModal: closeSupportModal }
}

/** Test hook: resets module-level cache between jsdom tests. */
export function resetPaymentsStateForTests(): void {
  snapshot = { config: null, loaded: false }
  modalOpen = false
  inflight = null
  lastLoadedAt = 0
}
