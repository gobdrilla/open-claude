// CodeMirror vom Host unter den gewohnten Namen (Wert und Typ): ein eigenes Buendel waere eine zweite Instanz.
import type * as lspClient from "@codemirror/lsp-client";
import type * as state from "@codemirror/state";
import type * as view from "@codemirror/view";
import { ctx } from "./host.ts";

export const { LSPClient, LSPPlugin, Workspace, serverCompletionSource, serverDiagnostics, signatureHelp } = ctx.cm.lspClient;
export type LSPClient = lspClient.LSPClient;
export type LSPPlugin = lspClient.LSPPlugin;
export type LSPClientExtension = lspClient.LSPClientExtension;
export type Transport = lspClient.Transport;
export type WorkspaceFile = lspClient.WorkspaceFile;

export const { autocompletion, insertCompletionText } = ctx.cm.autocomplete;

export const { ChangeSet, EditorState, Text } = ctx.cm.state;
export type ChangeDesc = state.ChangeDesc;
export type ChangeSet = state.ChangeSet;
export type Extension = state.Extension;
export type Text = state.Text;

export const { EditorView, ViewPlugin, hoverTooltip, showPanel } = ctx.cm.view;
export type EditorView = view.EditorView;
export type ViewUpdate = view.ViewUpdate;

// 6.6a: Anzeige-Funktionen (semantic, docHighlight, linked, inlay, expandSel, lspFold).
export const { Prec, RangeSetBuilder, StateEffect, StateField, EditorSelection } = ctx.cm.state;
export type ChangeSpec = state.ChangeSpec;
export type StateEffectType<T> = state.StateEffectType<T>;
export type EditorSelection = state.EditorSelection;
export type Range<T extends state.RangeValue> = state.Range<T>;
export type Transaction = state.Transaction;
export const { Decoration, WidgetType, keymap } = ctx.cm.view;
export type Decoration = view.Decoration;
export type DecorationSet = view.DecorationSet;
export const { selectParentSyntax } = ctx.cm.commands;
// Navigation, Vorschau, Breadcrumbs, Code Vision
export const { jumpToDefinition, jumpToDefinitionKeymap } = ctx.cm.lspClient;
export type WorkspaceMapping = lspClient.WorkspaceMapping;
export const { Compartment } = ctx.cm.state;
export type EditorState = state.EditorState;
export const { lineNumbers, showDialog, showTooltip } = ctx.cm.view;
export type Command = view.Command;
export type Panel = view.Panel;
export type PanelConstructor = view.PanelConstructor;
// 6.7a: Formatieren.
export const { getIndentUnit, indentUnit } = ctx.cm.language;
export const { formatKeymap } = ctx.cm.lspClient;
