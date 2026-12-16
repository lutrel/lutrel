/** Paths of the built entry points inside the extension package (manifest, offscreen URL). */
export const ENTRY = {
  background: "background.js",
  content: "content.js",
  popup: "popup/index.html",
  offscreen: "offscreen/index.html",
  /** The inline menu, framed into web pages (web_accessible_resources). */
  menu: "menu/index.html",
  /** The save prompt, framed into the top page of a tab after a login form was submitted. */
  save: "save/index.html",
  /** The passkey prompt, framed into the frame whose page asked to create a passkey. */
  passkey: "passkey/index.html",
  /** The page-world WebAuthn wrapper (content script in the MAIN world). */
  webauthn: "webauthn.js",
} as const;
