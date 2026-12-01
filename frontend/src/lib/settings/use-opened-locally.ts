'use client'

import { useSyncExternalStore } from 'react'

const LOCAL_HOSTS: readonly string[] = ['localhost', '127.0.0.1']

// The host cannot change without a page load, so there is nothing to subscribe to.
const subscribe = () => () => {}

/**
 * Whether this page is open on the computer running BlockFlow, so a dialog
 * opened by the backend appears in front of the user. False on the server and
 * while hydrating (the host is unknown there), then the real answer.
 */
export function useOpenedLocally(): boolean {
  return useSyncExternalStore(subscribe, () => LOCAL_HOSTS.includes(window.location.hostname), () => false)
}
