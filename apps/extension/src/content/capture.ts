import type { CapturedLogin } from "../shared/protocol";
import { autocomplete, inputs, usernameField } from "./fields";

/**
 * The login a submitted form holds: the password typed (a sign-up's or a change's new one, else
 * the last filled one) and the username next to the first. `remembered`: the username an earlier
 * step of a multi-step sign-in asked for. Undefined without a filled password field.
 */
export function capturedLogin(scope: ParentNode, remembered?: string): CapturedLogin | undefined {
  const passwords = inputs(scope).filter(
    (input) => input.type === "password" && input.value !== "",
  );
  const first = passwords[0];
  if (!first) return undefined;
  const fresh = passwords.find((input) => autocomplete(input).includes("new-password"));
  const password = (fresh ?? passwords.at(-1) ?? first).value;
  const username = usernameField(scope, first)?.value.trim() || remembered || "";
  return { username, password };
}

const SUBMIT_CONTROL = 'button, input[type="submit"], input[type="image"], [role="button"]';

export type Capture = { stop(): void };

const trusted = (event: Event) => event.isTrusted;

/**
 * Reports each login form the user submits (a submit, a click on a button, Enter in a field), once
 * per distinct login. Only the user's own events count (`isTrusted`): a page script's synthetic
 * ones are ignored.
 */
export function startCapture(
  doc: Document,
  send: (login: CapturedLogin) => void,
  isTrusted: (event: Event) => boolean = trusted,
): Capture {
  let remembered: string | undefined;
  let last: string | undefined;

  function capture(scope: ParentNode) {
    const login = capturedLogin(scope, remembered);
    if (!login) {
      // A step that asks for the username first: the password follows on a later step.
      const username = usernameField(scope, undefined)?.value.trim();
      if (username) remembered = username;
      return;
    }
    // A click and the submit it starts report the same login.
    const key = JSON.stringify(login);
    if (key === last) return;
    last = key;
    send(login);
  }

  const elementOf = (event: Event) => event.composedPath()[0] as Partial<Element> | undefined;

  function onSubmit(event: Event) {
    const form = elementOf(event);
    if (isTrusted(event) && form?.localName === "form") capture(form as HTMLFormElement);
  }

  // A page's script may cancel the click's submit, or sign in without a form at all.
  function onClick(event: Event) {
    const target = elementOf(event);
    if (!isTrusted(event) || typeof target?.closest !== "function") return;
    const control = target.closest(SUBMIT_CONTROL);
    if (!control) return;
    const form = control.closest("form");
    const submits =
      control.localName === "input" || (control as HTMLButtonElement).type === "submit";
    // In a form only its submit controls: a "show password" button there is no sign-in.
    if (!form || submits) capture(form ?? doc);
  }

  function onKey(event: KeyboardEvent) {
    const target = elementOf(event);
    if (!isTrusted(event) || event.key !== "Enter" || target?.localName !== "input") return;
    capture((target as HTMLInputElement).form ?? doc);
  }

  doc.addEventListener("submit", onSubmit, true);
  doc.addEventListener("click", onClick, true);
  doc.addEventListener("keydown", onKey, true);
  return {
    stop() {
      doc.removeEventListener("submit", onSubmit, true);
      doc.removeEventListener("click", onClick, true);
      doc.removeEventListener("keydown", onKey, true);
    },
  };
}
