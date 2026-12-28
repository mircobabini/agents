/** Joined text parts of a stored message's `parts` JSON; "" when unparseable. */
export function storedMessageText(partsJson: string): string {
  try {
    const parts = JSON.parse(partsJson) as Array<{ type?: string; text?: string }>;
    return parts
      .filter((part) => part.type === "text" && part.text)
      .map((part) => part.text)
      .join("\n")
      .trim();
  } catch {
    return "";
  }
}
