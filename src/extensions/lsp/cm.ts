// CodeMirror vom Host unter den gewohnten Namen (Wert und Typ): ein eigenes Buendel waere eine zweite Instanz.
import type * as lspClient from "@codemirror/lsp-client";
import { ctx } from "./host.ts";

export const { LSPClient } = ctx.cm.lspClient;
export type LSPClient = lspClient.LSPClient;
export type Transport = lspClient.Transport;
