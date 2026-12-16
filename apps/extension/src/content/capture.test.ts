// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CapturedLogin } from "../shared/protocol";
import { type Capture, capturedLogin, startCapture } from "./capture";

function page(html: string) {
  document.body.innerHTML = html;
}

function type(selector: string, value: string) {
  document.querySelector<HTMLInputElement>(selector)!.value = value;
}

describe("capturedLogin", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });

  it("takes the password and the username before it", () => {
    page(
      `<form><input name="q" type="search"><input name="user"><input name="pass" type="password"></form>`,
    );
    type("[name=user]", " me@example.com ");
    type("[name=pass]", "s3cret");
    expect(capturedLogin(document)).toEqual({ username: "me@example.com", password: "s3cret" });
  });

  it("takes a sign-up's or a change's new password", () => {
    page(`<form>
      <input name="user" autocomplete="username">
      <input name="old" type="password" autocomplete="current-password">
      <input name="new" type="password" autocomplete="new-password">
      <input name="again" type="password" autocomplete="new-password">
    </form>`);
    type("[name=user]", "me");
    type("[name=old]", "old-pw");
    type("[name=new]", "new-pw");
    type("[name=again]", "new-pw");
    expect(capturedLogin(document)).toEqual({ username: "me", password: "new-pw" });
  });

  it("takes the last filled password without hints (sign-up and confirm)", () => {
    page(
      `<form><input name="user"><input name="a" type="password"><input name="b" type="password"></form>`,
    );
    type("[name=user]", "me");
    type("[name=a]", "pw");
    type("[name=b]", "pw");
    expect(capturedLogin(document)?.password).toBe("pw");
  });

  it("falls back to the username an earlier step asked for", () => {
    page(`<form><input name="pass" type="password"></form>`);
    type("[name=pass]", "s3cret");
    expect(capturedLogin(document, "me")).toEqual({ username: "me", password: "s3cret" });
    expect(capturedLogin(document)).toEqual({ username: "", password: "s3cret" });
  });

  it("captures nothing without a filled password", () => {
    page(`<form><input name="user"><input name="pass" type="password"></form>`);
    type("[name=user]", "me");
    expect(capturedLogin(document)).toBeUndefined();
  });
});

describe("startCapture", () => {
  let capture: Capture;
  let sent: CapturedLogin[];
  let trusted: boolean;

  const noNavigation = (event: Event) => event.preventDefault();

  beforeEach(() => {
    document.addEventListener("submit", noNavigation);
    sent = [];
    trusted = true;
    capture = startCapture(
      document,
      (login) => sent.push(login),
      () => trusted,
    );
  });

  afterEach(() => {
    capture.stop();
    document.removeEventListener("submit", noNavigation);
  });

  function signInForm() {
    page(`<form>
      <input name="user"><input name="pass" type="password">
      <button type="button" name="show">Show</button>
      <button name="go">Sign in</button>
    </form>`);
    type("[name=user]", "me");
    type("[name=pass]", "s3cret");
  }

  const submit = () =>
    document.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true }));

  it("reports a submitted login once, for the click and the submit it starts", () => {
    signInForm();
    document.querySelector<HTMLButtonElement>("[name=go]")!.click();
    submit();
    expect(sent).toEqual([{ username: "me", password: "s3cret" }]);
  });

  it("reports nothing for a form's other buttons", () => {
    signInForm();
    document.querySelector<HTMLButtonElement>("[name=show]")!.click();
    expect(sent).toEqual([]);
  });

  it("ignores a page script's synthetic events", () => {
    signInForm();
    trusted = false;
    submit();
    expect(sent).toEqual([]);
  });

  it("reports a sign-in without a form, on its button or Enter", () => {
    page(`<input name="user"><input name="pass" type="password"><div role="button">Go</div>`);
    type("[name=user]", "me");
    type("[name=pass]", "s3cret");
    document.querySelector<HTMLElement>("[role=button]")!.click();
    type("[name=pass]", "other");
    document
      .querySelector("[name=pass]")!
      .dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(sent).toEqual([
      { username: "me", password: "s3cret" },
      { username: "me", password: "other" },
    ]);
  });

  it("remembers the username of a step that asks for it first", () => {
    page(`<form><input name="email" type="email"></form>`);
    type("[name=email]", "me@example.com");
    submit();
    expect(sent).toEqual([]);

    page(`<form><input name="pass" type="password"></form>`);
    type("[name=pass]", "s3cret");
    submit();
    expect(sent).toEqual([{ username: "me@example.com", password: "s3cret" }]);
  });

  it("stops listening", () => {
    capture.stop();
    signInForm();
    submit();
    expect(sent).toEqual([]);
  });
});
