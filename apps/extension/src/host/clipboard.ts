/**
 * Empties the clipboard from a page without focus (Chrome's offscreen document, Firefox's event
 * page): `navigator.clipboard` needs focus there, a `copy` command only `clipboardWrite`. The
 * clipboard can't be read without another permission, so it is cleared unread, as on iOS.
 */
export function clearClipboard(doc: Document = document): boolean {
  const onCopy = (event: ClipboardEvent) => {
    event.clipboardData?.setData("text/plain", "");
    event.preventDefault();
  };
  doc.addEventListener("copy", onCopy);
  try {
    return doc.execCommand("copy");
  } finally {
    doc.removeEventListener("copy", onCopy);
  }
}
