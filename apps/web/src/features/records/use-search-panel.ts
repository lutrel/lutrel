import { type SearchOption, useSearchOptions, useSortedRecords } from "@repo/client";
import type { ComboboxInputOptions } from "@repo/ui/components/Combobox";
import {
  type KeyboardEvent,
  type PointerEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useLocation, useRoute } from "wouter";
import { recordPaths } from "@/app/route-paths";

export const PREVIEW_DELAY_MS = 150;

/** Widens the search past the vault, category and tags (`searchAllItems`). */
export const SEARCH_ALL_KEY = "$mod+Shift+f";

type Options = ReturnType<typeof useSearchOptions>["options"];

/**
 * The record open before the search, kept while previews replace it, so Esc can go back to
 * it and Back returns there from a chosen one.
 */
function usePreviewNavigation() {
  const [, navigate] = useLocation();
  const [, params] = useRoute(recordPaths.detailAny);
  const routeRecordId = useRef(params?.recordId);
  routeRecordId.current = params?.recordId;
  const originRecordId = useRef<string | undefined>(undefined);
  const previewed = useRef(false);

  return useMemo(() => {
    const previewedAway = (from: string | undefined) => {
      const origin = originRecordId.current;
      return previewed.current && origin !== undefined && origin !== from ? origin : undefined;
    };
    return {
      begin() {
        originRecordId.current = routeRecordId.current;
        previewed.current = false;
      },
      isOpen: (recordId: string) => recordId === routeRecordId.current,
      preview(recordId: string) {
        previewed.current = true;
        navigate(recordPaths.record(recordId), { replace: true });
      },
      restoreOrigin() {
        const origin = previewedAway(routeRecordId.current);
        if (origin) navigate(recordPaths.record(origin), { replace: true });
      },
      open(recordId: string) {
        const origin = previewedAway(recordId);
        // Previews replaced the entry of the record open before: restore it so Back returns there.
        if (origin) {
          navigate(recordPaths.record(origin), { replace: true });
          navigate(recordPaths.record(recordId));
        } else if (recordId !== routeRecordId.current) navigate(recordPaths.record(recordId));
      },
    };
  }, [navigate]);
}

type PreviewNavigation = ReturnType<typeof usePreviewNavigation>;

/** Debounced: opening a record decrypts and renders it, so holding ↓ would stall on every row. */
function useDebouncedPreview(previewId: string | undefined, nav: PreviewNavigation) {
  useEffect(() => {
    if (!previewId || nav.isOpen(previewId)) return;
    const timer = setTimeout(() => nav.preview(previewId), PREVIEW_DELAY_MS);
    return () => clearTimeout(timer);
  }, [previewId, nav]);
}

/** The highlighted option. Set by the pointer, it only highlights: sweeping across the rows opens nothing. */
function useHighlight() {
  const [activeId, setActiveId] = useState<string>();
  const [pointed, setPointed] = useState(false);
  const pointer = useRef<{ x: number; y: number }>(undefined);

  const highlight = useCallback((id: string | undefined) => {
    setActiveId(id);
    setPointed(false);
  }, []);

  // Scrolling the results under a still pointer fires moves too: only a real move counts.
  const point = useCallback((option: SearchOption, e: PointerEvent) => {
    const last = pointer.current;
    pointer.current = { x: e.clientX, y: e.clientY };
    if (last && last.x === e.clientX && last.y === e.clientY) return;
    setActiveId(option.id);
    setPointed(true);
  }, []);

  const forgetPointer = () => {
    pointer.current = undefined;
  };

  return { activeId, setActiveId, pointed, highlight, point, forgetPointer };
}

/** A typed query highlights its first record, not the tags above it. */
function activeOption(options: Options, activeId: string | undefined, typed: boolean) {
  return (
    options.find((option) => option.id === activeId) ??
    (typed ? options.find((option) => option.kind === "record") : undefined) ??
    options[0]
  );
}

/** Only what the user asked for previews: focusing alone must not swap the open record. */
function previewIdOf(active: SearchOption | undefined, asked: boolean, pointed: boolean) {
  if (!asked || pointed || active?.kind !== "record") return undefined;
  return active.record.recordId;
}

const isSearchAllKey = (e: KeyboardEvent<HTMLInputElement>) =>
  (e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "f";

/** Enter on results still trailing the field: chosen once they're for what it holds. */
function useEnterWhenSettled(
  searchPending: boolean,
  active: SearchOption | undefined,
  choose: (option: SearchOption) => void,
) {
  const [enterPending, setEnterPending] = useState(false);
  useEffect(() => {
    if (!enterPending || searchPending) return;
    setEnterPending(false);
    if (active) choose(active);
  }, [enterPending, searchPending, active, choose]);
  return () => setEnterPending(true);
}

/**
 * The desktop list's search: open while the field has focus, when its results
 * replace the list. ↑↓ walk the options; the highlighted record previews on
 * the right once a query is typed or the highlight moved. Enter opens it (or
 * toggles a tag), Esc leaves and brings back the record open before (in tag
 * mode: shows the records the tags keep). A record opened past the filters
 * drops them, so the list shows it. The pointer highlights too, without
 * previewing. $mod+Shift+F searches past the filters.
 */
export function useSearchPanel(enabled: boolean) {
  const sorted = useSortedRecords();
  const { query, searchPending, setQuery, searchInputRef, searchAllItems } = sorted;
  const nav = usePreviewNavigation();
  const [focused, setFocused] = useState(false);
  const { activeId, setActiveId, pointed, highlight, point, forgetPointer } = useHighlight();
  const { search, sections, options } = useSearchOptions();
  const open = enabled && focused;
  const canSearchAll = !search.tagMode && sorted.canSearchAll;
  const typed = search.text !== "" && !search.tagMode;
  const active = activeOption(options, activeId, typed);
  const asked = open && !searchPending && (typed || activeId !== undefined);
  useDebouncedPreview(previewIdOf(active, asked, pointed), nav);

  const leave = useCallback(() => {
    setQuery("");
    highlight(undefined);
    setFocused(false);
    searchInputRef.current?.blur();
  }, [setQuery, searchInputRef, highlight]);
  const { cancel, choose } = useChoices(sorted, search.tagMode, nav, leave, setActiveId);
  const enterWhenSettled = useEnterWhenSettled(searchPending, active, choose);

  // ↑ / ↓, Enter and Esc go through `@repo/ui` `comboboxInputProps`; these keys come first.
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (isSearchAllKey(e)) {
      e.preventDefault();
      if (canSearchAll) searchAllItems();
    } else if (e.key === "Enter" && searchPending) {
      e.preventDefault();
      enterWhenSettled();
    } else if (e.key === "Backspace" && search.tagMode && e.currentTarget.value === "") {
      e.preventDefault();
      setQuery("");
    }
  };

  const combobox = {
    count: options.length,
    activeIndex: active ? options.indexOf(active) : -1,
    onActiveIndexChange: (index: number) => highlight(options[index]?.id ?? activeId),
    onSelect: (index: number) => {
      const option = options[index];
      if (option) choose(option);
    },
    onEscape: (e: KeyboardEvent<HTMLInputElement>) => {
      if (query) e.preventDefault();
      cancel();
    },
    onKeyDown,
  } satisfies Partial<ComboboxInputOptions>;

  return {
    open,
    search,
    sections,
    options,
    active,
    choose,
    point,
    /** Leaves the search (the ✕, Esc); in tag mode it shows the records the tags keep. */
    cancel,
    /** The category or tags narrow the search, and it isn't widened yet. */
    canSearchAll,
    searchAllItems,
    /** The field's keys and highlight, for `comboboxInputProps`. */
    combobox,
    onFocus: () => {
      forgetPointer();
      nav.begin();
      setFocused(true);
    },
    onBlur: () => setFocused(false),
  };
}

/**
 * Enter or a click on an option: a tag toggles, a record opens past the filters that hide it.
 * `cancel` leaves, back to the record open before the search.
 */
function useChoices(
  { toggleTag, noteOpened, revealRecord }: ReturnType<typeof useSortedRecords>,
  tagMode: boolean,
  nav: PreviewNavigation,
  close: () => void,
  setActiveId: (id: string) => void,
) {
  const cancel = useCallback(() => {
    nav.restoreOrigin();
    close();
  }, [nav, close]);

  const choose = useCallback(
    (option: SearchOption) => {
      setActiveId(option.id);
      if (option.kind === "tag") {
        toggleTag(option.tag);
        if (!tagMode) close();
        return;
      }
      noteOpened(option.record.recordId);
      revealRecord(option.record);
      nav.open(option.record.recordId);
      close();
    },
    [toggleTag, tagMode, close, noteOpened, revealRecord, nav, setActiveId],
  );
  return { cancel, choose };
}

export type SearchPanelState = ReturnType<typeof useSearchPanel>;
