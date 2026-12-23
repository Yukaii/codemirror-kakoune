export type {
  KakouneMode,
  SelectionRange,
  LineInfo,
  WhichKeyItem,
  KakouneBinding,
  EditorHost
} from "./types.js";
export { isEmptyRange, rangeFrom, rangeTo } from "./types.js";
export {
  clamp,
  characterStart,
  characterEnd,
  cursorStart,
  lastCharacter,
  selectedTo,
  characterRange,
  extendTo,
  isWordChar,
  getCharClass,
  isAtWordEnd,
  isAtWordStart,
  moveWordForwardRange,
  moveWordBackwardRange,
  moveWordEndRange,
  lineColumnPos
} from "./document.js";
export { KakouneKeyProcessor } from "./processor.js";
export { normalizeKeyStroke, normalizeCm5Key, normalizeCm5Keys } from "./normalize.js";
export {
  portableCommands,
  setMode,
  moveLeft,
  moveRight,
  moveDown,
  moveUp,
  extendLeft,
  extendRight,
  extendDown,
  extendUp,
  selectWordForward,
  selectWordBackward,
  selectWordEnd,
  extendWordForward,
  extendWordBackward,
  extendWordEnd,
  moveLineStart,
  moveLineEnd,
  extendLineStart,
  extendLineEnd,
  extendToLine,
  extendDocumentStart,
  extendDocumentEnd,
  jumpDocumentStart,
  jumpDocumentEnd,
  selectAll,
  selectLine,
  joinLines,
  copySelectionsOnNextLines,
  toUpperCaseSelection,
  toLowerCaseSelection,
  swapCaseSelection,
  trimSelections,
  addEmptyLineBelow,
  addEmptyLineAbove,
  reduceToCursor,
  flipSelectionDirection,
  ensureForwardDirection,
  clearOtherSelections,
  clearMainSelection,
  deleteSelection,
  yankSelection,
  undoEdit,
  redoEdit,
  enterInsert,
  enterInsertLineStart,
  enterInsertLineEnd,
  openLineBelow,
  openLineAbove,
  changeSelection
} from "./commands.js";
export {
  KakounePromptController,
  selectRegexMatches,
  splitSelectionsByRegex,
  type KakounePromptKind,
  type KakounePromptState
} from "./prompt.js";
export {
  parseKakrc,
  tokenizeKakrcKeys,
  type KakrcConfig
} from "./kakrc.js";
