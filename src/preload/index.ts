import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type { ProviderId } from '../core/types.js'
import {
  IPC,
  type AppSnapshot,
  type CalibrationInput,
  type CharacterNamePayload,
  type FetchUsageResult,
  type CharacterPack,
  type DragMovePayload,
  type GainEvent,
  type Settings,
  type TokenTrainerApi,
} from '../shared/ipc.js'

/** Wraps a one-way main->renderer channel, returning an unsubscribe function
 *  so the renderer can tear listeners down without leaking them. */
function subscribe<T>(channel: string, cb: (payload: T) => void): () => void {
  const listener = (_event: IpcRendererEvent, payload: T) => cb(payload)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

const api: TokenTrainerApi = {
  onSnapshot: (cb) => subscribe<AppSnapshot>(IPC.snapshot, cb),
  onGain: (cb) => subscribe<GainEvent>(IPC.gain, cb),
  onSettings: (cb) => subscribe<Settings>(IPC.settings, cb),
  onCharacters: (cb) => subscribe<CharacterPack[]>(IPC.characters, cb),
  onAttention: (cb) => subscribe<void>(IPC.attention, () => cb()),

  ready: () => ipcRenderer.send(IPC.ready),
  setInteractive: (interactive: boolean) => ipcRenderer.send(IPC.setInteractive, interactive),
  dragStart: () => ipcRenderer.send(IPC.dragStart),
  dragMove: (payload: DragMovePayload) => ipcRenderer.send(IPC.dragMove, payload),
  dragEnd: () => ipcRenderer.send(IPC.dragEnd),
  setActiveProvider: (provider: ProviderId) => ipcRenderer.send(IPC.setActiveProvider, provider),
  setCharacter: (character: string) => ipcRenderer.send(IPC.setCharacter, character),
  setCharacterName: (payload: CharacterNamePayload) => ipcRenderer.send(IPC.setCharacterName, payload),
  setFocusable: (focusable: boolean) => ipcRenderer.send(IPC.setFocusable, focusable),
  dismissSession: (sessionId: string) => ipcRenderer.send(IPC.dismissSession, sessionId),
  showContextMenu: () => ipcRenderer.send(IPC.showContextMenu),
  requestSnapshot: () => ipcRenderer.send(IPC.requestSnapshot),
  applyCalibration: (input: CalibrationInput) => ipcRenderer.send(IPC.applyCalibration, input),
  // invoke, not send: this one has an answer worth waiting for.
  fetchUsage: () => ipcRenderer.invoke(IPC.fetchUsage) as Promise<FetchUsageResult>,
  quit: () => ipcRenderer.send(IPC.quit),
}

// contextIsolation is on, so this is the only surface the page can reach —
// no ipcRenderer, no Node built-ins.
contextBridge.exposeInMainWorld('tokenTrainer', api)
