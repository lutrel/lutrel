/** Size and corner radius per avatar size; `after` rounds the Avatar's ring overlay. */
export const AVATAR_SIZES = {
  default: { box: "size-9 rounded-[10px]", after: "after:rounded-[10px]" },
  md: { box: "size-[2.625rem] rounded-xl", after: "after:rounded-xl" },
  ml: { box: "size-12 rounded-[13px]", after: "after:rounded-[13px]" },
  header: { box: "size-13 rounded-[14px]", after: "after:rounded-[14px]" },
  lg: { box: "size-14 rounded-2xl", after: "after:rounded-2xl" },
  xl: { box: "size-16 rounded-[1.125rem]", after: "after:rounded-[1.125rem]" },
} as const;

export type AvatarSize = keyof typeof AVATAR_SIZES;
