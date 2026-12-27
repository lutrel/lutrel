export const PRODUCT_NAME = "Lutrel";

/** The tagline as the mobile hero breaks it: the middle line is the highlighted one. */
export const TAGLINE_LINES = ["An open-source", "password manager", "that works offline"] as const;
export const TAGLINE = TAGLINE_LINES.join(" ");

/** Page titles and link previews. */
export const PRODUCT_LINE = `${PRODUCT_NAME}: ${TAGLINE.charAt(0).toLowerCase()}${TAGLINE.slice(1)}`;

export const PRODUCT_DESCRIPTION = `${PRODUCT_NAME} encrypts your passwords on your device, so they stay yours.`;
export const SECURITY_CLAIM = "The server holds your data but can't read it.";
export const PRODUCT_SUMMARY = `${PRODUCT_DESCRIPTION} ${SECURITY_CLAIM}`;
