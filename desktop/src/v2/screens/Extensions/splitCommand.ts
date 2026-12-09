// Split argv without executing a shell or expanding variables and substitutions.
export function splitCommand(input: string): string[] {
  const words: string[] = [];
  let word = "";
  let started = false;
  let quote = "";
  for (let i = 0; i < input.length; i++) {
    const char = input[i];
    if (char === "\\" && quote !== "'") {
      const next = input[i + 1];
      if (next === undefined) throw new Error("Complete the escape at the end of the command.");
      if (!quote || ['"', "\\", "$", "`", "\n"].includes(next)) {
        if (next !== "\n") { word += next; started = true; }
        i++;
      } else { word += char; started = true; }
    } else if (quote) {
      if (char === quote) quote = "";
      else word += char;
    } else if (char === "'" || char === '"') {
      quote = char;
      started = true;
    } else if (/\s/.test(char)) {
      if (started) { words.push(word); word = ""; started = false; }
    } else { word += char; started = true; }
  }
  if (quote) throw new Error("Close the quote in the command.");
  if (started) words.push(word);
  if (!words[0]) throw new Error("Enter an executable command.");
  return words;
}
