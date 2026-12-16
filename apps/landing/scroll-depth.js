// Rybbit has no scroll-depth metric: report each quarter of the page a visitor reaches as an event.
const marks = [25, 50, 75, 100];

function report() {
  if (!window.rybbit) return;
  const seen = ((scrollY + innerHeight) / document.documentElement.scrollHeight) * 100;
  // Half a percent of slack: the last pixel row is often a fraction short of 100.
  while (marks.length > 0 && seen >= marks[0] - 0.5) {
    window.rybbit.event("scroll_depth", { percent: marks.shift() });
  }
  if (marks.length === 0) removeEventListener("scroll", report);
}

addEventListener("scroll", report, { passive: true });
