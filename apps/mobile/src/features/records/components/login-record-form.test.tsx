import { recordFormDefaults } from "@repo/client";
import type { DecryptedRecord } from "@repo/schema";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createRef, type ReactNode } from "react";
import { type Control, useController } from "react-hook-form";
import { afterEach, describe, expect, it, vi } from "vitest";
import LoginRecordForm from "./LoginRecordForm";
import type { RecordFormHandle } from "./RecordFormSheet";

// The form and its website and extra field lists are real; native views are DOM stand-ins.
vi.mock("react-native", () => ({
  Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("uniwind", () => ({ useCSSVariable: () => "" }));
vi.mock("lucide-react-native", () => {
  const Icon = () => null;
  return {
    EarthIcon: Icon,
    LockIcon: Icon,
    MailIcon: Icon,
    NotebookPenIcon: Icon,
    PlusIcon: Icon,
    TagIcon: Icon,
    TextIcon: Icon,
    TrashIcon: Icon,
    UserIcon: Icon,
  };
});
vi.mock("./PasswordField", () => ({ default: () => null }));
vi.mock("./RecordTagsField", () => ({ RecordTagsField: () => null }));
vi.mock("@repo/ui-native", () => {
  const Box = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  const None = () => null;
  function Field({ control, name, label }: { control: Control; name: string; label: string }) {
    const { field } = useController({ control, name });
    return (
      <input
        aria-label={label}
        value={(field.value as string | undefined) ?? ""}
        onChange={(e) => field.onChange(e.target.value)}
      />
    );
  }
  return {
    BottomSheet: None,
    Button: None,
    ButtonGroup: Box,
    ControlledExtraField: (props: { control: Control; titleName: string; valueName: string }) => (
      <>
        <Field control={props.control} name={props.titleName} label="Field title" />
        <Field control={props.control} name={props.valueName} label="Field value" />
      </>
    ),
    ControlledInput: Field,
    ControlledTextarea: Field,
    FieldError: Box,
    FieldGroup: Box,
    FieldLegend: Box,
    FieldSeparator: None,
    FieldSet: Box,
    FormLock: Box,
    RemoveDialog: None,
  };
});

afterEach(cleanup);

describe("LoginRecordForm", () => {
  it("keeps what it doesn't know inside a website and an extra field through an edit", async () => {
    const record = {
      type: "login",
      title: "GitHub",
      websites: [{ value: "https://github.com", addedLater: "site" }],
      customFields: [{ type: "text", title: "Team", value: "core", addedLater: "item" }],
    } as unknown as Extract<DecryptedRecord, { type: "login" }>;
    const onSubmit = vi.fn();
    const ref = createRef<RecordFormHandle>();
    const defaultValues = recordFormDefaults(record);
    render(<LoginRecordForm ref={ref} onSubmit={onSubmit} defaultValues={defaultValues} />);

    fireEvent.change(screen.getByLabelText("Website 0"), { target: { value: "gitlab.com" } });
    fireEvent.change(screen.getByLabelText("Field value"), { target: { value: "platform" } });
    act(() => ref.current?.triggerSubmit());

    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(onSubmit.mock.calls[0]![0]).toMatchObject({
      websites: [{ value: expect.stringContaining("gitlab.com"), addedLater: "site" }],
      customFields: [{ type: "text", title: "Team", value: "platform", addedLater: "item" }],
    });
  });
});
