const escapes: Record<string, string> = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };

/**
 * Reads the top-level `text` string of a JSON object as the object arrives in pieces, so an answer that comes inside a
 * structured reply can stream. feed() returns the characters of that string the piece completed. The whole object is
 * parsed and checked elsewhere: this reader only decodes what is shown early.
 */
export function createTextReader() {
  const open: string[] = [];
  let inString = false,
    isKey = false,
    capturing = false,
    expectKey = false,
    escaped = false,
    hex: string | null = null,
    key = "",
    held = "";
  return {
    feed(piece: string): string {
      let out = held;
      held = "";
      const add = (char: string) => {
        if (isKey) key += char;
        else if (capturing) out += char;
      };
      for (const char of piece) {
        if (inString) {
          if (hex !== null) {
            hex += char;
            if (hex.length === 4) {
              add(String.fromCharCode(Number.parseInt(hex, 16)));
              hex = null;
            }
          } else if (escaped) {
            escaped = false;
            if (char === "u") hex = "";
            else add(escapes[char] ?? char);
          } else if (char === "\\") escaped = true;
          else if (char === '"') inString = capturing = isKey = false;
          else add(char);
        } else if (char === '"') {
          inString = true;
          isKey = expectKey;
          capturing = !isKey && open.length === 1 && key === "text";
          if (isKey) key = "";
        } else if (char === "{" || char === "[") {
          open.push(char);
          expectKey = char === "{";
        } else if (char === "}" || char === "]") {
          open.pop();
          expectKey = false;
        } else if (char === ":") expectKey = false;
        else if (char === ",") expectKey = open.at(-1) === "{";
      }
      // A character written as two escapes is shown only once both halves are here.
      if (/[\uD800-\uDBFF]$/.test(out)) {
        held = out.slice(-1);
        out = out.slice(0, -1);
      }
      return out;
    },
  };
}
