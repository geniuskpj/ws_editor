/** CM6 editor factory (plan.md D1). M0: minimal core extensions, no basicSetup.
 *  M1 will reuse ONE EditorView across tabs via view.setState() (plan §9 Q3). */
import { EditorState, type Extension } from "@codemirror/state";
import {
  EditorView,
  keymap,
  lineNumbers,
  highlightActiveLineGutter,
  highlightActiveLine,
  drawSelection,
} from "@codemirror/view";

// (user review B2/B6) the default CM6 light theme left the gutter white and
// the caret invisible on the dark background — an explicit dark theme
const darkTheme = EditorView.theme({
  "&": { color: "#d6dbe0", backgroundColor: "#14161a" },
  ".cm-content": { caretColor: "#4aa3ff" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "#4aa3ff" },
  ".cm-gutters": {
    backgroundColor: "#171a20",
    color: "#6b7280",
    border: "none",
  },
  ".cm-activeLine": { backgroundColor: "#1a1e26" },
  ".cm-activeLineGutter": { backgroundColor: "#1a1e26", color: "#9aa4b2" },
  ".cm-selectionBackground": { backgroundColor: "rgba(74,163,255,0.25)" },
  ".cm-focused .cm-selectionBackground": { backgroundColor: "rgba(74,163,255,0.35)" },
});
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";

export function makeState(doc: string, extra: readonly Extension[] = []): EditorState {
  return EditorState.create({
    doc,
    extensions: [
      darkTheme,
      lineNumbers(),
      highlightActiveLineGutter(),
      highlightActiveLine(),
      drawSelection(),
      history(),
      keymap.of([...defaultKeymap, ...historyKeymap, indentWithTab]),
      EditorView.lineWrapping,
      ...extra,
    ],
  });
}

export function createEditor(parent: HTMLElement, state: EditorState): EditorView {
  return new EditorView({ state, parent });
}
