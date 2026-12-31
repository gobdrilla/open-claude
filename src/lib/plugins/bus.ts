// Haken vom Editor-Kern (editor.svelte.ts, CodePane) zum Plugin-Host (editorapi.svelte.ts, host.svelte.ts) ohne Importzyklus.
// Genau ein Empfaenger je Haken (der Host setzt sie in initPlugins); ohne Host sind alle Aufrufe wirkungslos. Handler muessen billig sein.
import type { ChangeSet } from "@codemirror/state";

export const hooks: {
  /** Datei erstmals geladen (Dokument offen). */
  open?: (repo: string, path: string) => void;
  /** Vor dem ersten Puffer eines Projekts: Versprechen, bis der Host bereit ist (Projektwerte), sonst undefined. */
  ready?: (repo: string) => Promise<void> | undefined;
  /** Vor dem Entfernen des Puffers (Tab zu, Umbenennen, Projekt zu). */
  close?: (repo: string, path: string) => void;
  /** Puffer wurde von der Platte ersetzt (ohne Editor-Transaktion). */
  reloaded?: (repo: string, path: string, old: string, text: string) => void;
  /** Tippen oder Edit im Editor. */
  change?: (repo: string, path: string, changes: ChangeSet) => void;
  save?: (repo: string, path: string) => void;
  /** Projekt-Editor verworfen. */
  drop?: (repo: string) => void;
  /** Vor dem Schreiben; wendet die Edits der Plugins an. Hoechstens ein paar Sekunden. */
  willSave?: (repo: string, path: string) => Promise<void>;
  /** Hat ein eingeschaltetes Plugin eine Ansicht fuer die Datei? Dann oeffnet sie als Viewer-Tab statt im Texteditor. */
  viewerFor?: (path: string) => boolean;
  /** Titel und Aufruf eines Befehls fuer einen Knopf; undefined, wenn die Erweiterung aus ist. */
  commandButton?: (plugin: string, command: string, repo: string) => { name: string; run: () => void } | undefined;
} = {};
