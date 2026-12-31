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
