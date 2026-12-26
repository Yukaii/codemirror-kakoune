// Kakoune's text is UTF-8 in C strings, which can't hold two things that a
// JavaScript string can: a NUL character ends the text, and half of a surrogate
// pair becomes U+FFFD, three times. A host would then lose text it never
// touched, so Kakoune gets another character for each of them.
//
// The stand-ins are U+FDD0 to U+FDEF, which Unicode sets aside for a program's
// internal use. They are as long as what they stand for (one UTF-16 code unit),
// so columns stay the same. One in the text itself has a stand-in too, if it is
// taken, so that every character is itself again on the way back.

const FIRST = 0xfdd0;
const COUNT = 32;
const NUL = String.fromCharCode(0);

/** What needs a stand-in. With the `u` flag, a surrogate that is part of a pair does not match. */
const special = new RegExp(`[${NUL}\\p{Cs}\\ufdd0-\\ufdef]`, "gu");
const standIns = /[\ufdd0-\ufdef]/g;

/** One table for an engine, since its sessions share registers. */
export class CharacterTable {
  private readonly standInOf = new Map([[NUL, String.fromCharCode(FIRST)]]);
  private readonly original = new Map([[String.fromCharCode(FIRST), NUL]]);

  /** `text` for Kakoune. */
  encode(text: string): string {
    return text.replace(special, (ch) => this.standInOf.get(ch) ?? this.add(ch));
  }

  /** `text` from Kakoune. */
  decode(text: string): string {
    return text.replace(standIns, (ch) => this.original.get(ch) ?? ch);
  }

  private add(ch: string): string {
    const isFree = (standIn: string) => !this.original.has(standIn);
    const all = Array.from({ length: COUNT }, (_, i) => String.fromCharCode(FIRST + COUNT - 1 - i));
    // More than 31 different ones: text that Kakoune does not change is still kept.
    const standIn = all.includes(ch) && isFree(ch) ? ch : all.find(isFree);
    if (standIn === undefined) return "\ufffd";
    this.standInOf.set(ch, standIn);
    this.original.set(standIn, ch);
    return standIn;
  }
}
