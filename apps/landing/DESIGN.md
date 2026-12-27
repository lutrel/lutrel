---
name: Lutrel
description: An open-source password manager that works offline. A sunset sky above the waves, then a dive into night.
colors:
  peach: "#fdba74"
  rose: "#f9a3a0"
  pink: "#f472b6"
  violet: "#7c3aed"
  wave-deep: "#4c1d95"
  lagoon: "#6d5bd0"
  deep: "#2e2560"
  night: "#1a1440"
  plum: "#2b1b3a"
  foam: "#fbefe3"
  moon: "#fde68a"
  sun: "#ffe1b8"
  otter-paper: "#fcd9b6"
  white: "#ffffff"
typography:
  display:
    fontFamily: "Bricolage Grotesque, system-ui, sans-serif"
    fontSize: "clamp(3.2rem, 7vw, 6rem)"
    fontWeight: 800
    lineHeight: 0.9
    letterSpacing: "-0.035em"
  display-numeral:
    fontFamily: "Bricolage Grotesque, system-ui, sans-serif"
    fontSize: "clamp(5.5rem, 16vw, 13rem)"
    fontWeight: 800
    lineHeight: 0.8
    letterSpacing: "-0.04em"
  headline:
    fontFamily: "Bricolage Grotesque, system-ui, sans-serif"
    fontSize: "clamp(2.6rem, 6vw, 5rem)"
    fontWeight: 800
    lineHeight: 0.92
    letterSpacing: "-0.035em"
  title:
    fontFamily: "Bricolage Grotesque, system-ui, sans-serif"
    fontSize: "clamp(2rem, 3.6vw, 3.2rem)"
    fontWeight: 800
    lineHeight: 1
    letterSpacing: "-0.035em"
  lede:
    fontFamily: "Bricolage Grotesque, system-ui, sans-serif"
    fontSize: "clamp(1.15rem, 1.6vw, 1.4rem)"
    fontWeight: 400
    lineHeight: 1.45
  body:
    fontFamily: "Bricolage Grotesque, system-ui, sans-serif"
    fontSize: "1.0625rem"
    fontWeight: 400
    lineHeight: 1.6
  label:
    fontFamily: "Bricolage Grotesque, system-ui, sans-serif"
    fontSize: "1.15rem"
    fontWeight: 700
    lineHeight: 1.3
  wordmark:
    fontFamily: "Bricolage Grotesque, system-ui, sans-serif"
    fontSize: "1.85rem"
    fontWeight: 800
    lineHeight: 1
    letterSpacing: "-0.03em"
rounded:
  focus: "4px"
  window: "18px"
  pill: "999px"
spacing:
  gutter: "clamp(1.25rem, 5vw, 4rem)"
  section: "clamp(4rem, 8vw, 7rem)"
  section-tall: "clamp(5rem, 10vw, 9rem)"
  stack: "2rem"
  container: "1280px"
components:
  button-primary:
    backgroundColor: "{colors.plum}"
    textColor: "{colors.foam}"
    typography: "{typography.label}"
    rounded: "{rounded.pill}"
    padding: "1.05rem 1.7rem"
  button-moon:
    backgroundColor: "{colors.moon}"
    textColor: "{colors.plum}"
    typography: "{typography.label}"
    rounded: "{rounded.pill}"
    padding: "1.05rem 1.7rem"
  status-strip:
    backgroundColor: "{colors.wave-deep}"
    textColor: "{colors.foam}"
    padding: "1.1rem {spacing.gutter} 1.3rem"
  footer:
    backgroundColor: "{colors.lagoon}"
    textColor: "{colors.white}"
    padding: "1.25rem {spacing.gutter} 2.5rem"
  screenshot-window:
    rounded: "{rounded.window}"
---

# Design System: Lutrel

## Overview

**Creative North Star: "The Evening Sky"**

The page is a sunset above the waterline and night water below it. The hero is the sky: peach, rose and pink falling to
magenta at the horizon. Below the waves the page dives: it starts at the deep wave violet of the status strip and sinks
through indigo to night, with pixel stars glinting in the lower half. The sun sinks with the scroll and comes back as
the moon. Two flat cut-shape otters frame the story: the peek otter on the sunset horizon, the float otter on the night
lagoon. Your passwords stay yours and sleep safe.

Copy is short and large, set in one grotesque at heavy weight, laid straight onto the sky. Nothing sits in a card or a
panel. Below the waterline, sections are horizontal bands of one continuous water gradient, split by hairlines and white
space. The system rejects the category default of a dark navy page with a glowing shield and a feature-card grid.

**Key Characteristics:**
- Two grounds meeting at the waves: a sunset sky in the hero, one continuous water gradient behind everything after it;
  sections are transparent.
- The ink flips at the waterline: plum on the sunset sky, white and foam in the water.
- Moon yellow is the single highlight in the water.
- Flat brand illustration: otters, layered violet waves, a plain disc sun and moon.
- Pill buttons, hairline dividers, no cards.

## Colors

A sunset ramp from warm peach to night indigo, with one cool yellow highlight and one dark plum ink.

### Primary
- **Wave Violet** (violet): the brand wave, the front wave under the peek otter.
- **Deep Wave Violet** (wave-deep): the back wave, the status strip under it, and the first stop of the water gradient,
  so the strip, the waves and the water below are one surface.

### Secondary
- **Moon Yellow** (moon): the moon, the night CTA, the "Free" numeral, the strong word in the status strip, the progress
  reached in the platform track, and the focus ring in the water. One meaning per section.
- **Lagoon Periwinkle** (lagoon): the night lagoon wave and the footer band, which continues that water.

### Tertiary
- **Sunset Peach, Afterglow Rose, Dusk Pink** (peach, rose, pink): the hero sunset gradient (with a magenta #c45ad6 end
  stop at the horizon) and the favicon tile. They are sky only, never text or fills.
- **Pale Sun** (sun): the setting-sun disc. It warms toward peach as it sets.
- **Otter Paper** (otter-paper): the eye, nose and muzzle cut-outs in the plum otter.

### Neutral
- **Otter Plum** (plum): body text and headings on the sunset sky, the otter silhouette, the primary pill, the selection
  background.
- **Deep Indigo, Night Ink** (deep, night): the lower water stops (after an in-between #3d1f84, ending at #120d30).
  Night Ink is also the page background. Deep Indigo is the float otter's line and feature ink.
- **Sea Foam Cream** (foam): text on dark fills, the float otter's body, the pixel stars.
- **White** (white): headings and body text in the water.

### Named Rules
**The Two Grounds Rule.** The hero owns the sunset gradient; everything after it shares one water gradient that begins
exactly at the status strip's deep wave violet, so passing the waves reads as diving in. Never give a later section its
own background, and never restart the sky below the waterline; the only solid bands are the water-colored status strip
and footer.

**The Ink Flips at the Waterline Rule.** Text in the sunset hero is plum; text below the waves is white or foam. Never
put plum in the water or white on the peach sky.

**The One Moon Rule.** In the water, moon yellow carries one meaning per section: the single most important thing, or,
in the progress track, how far each platform has got. Yellow used for a second, different meaning in the same section is
a mistake.

## Typography

**Display Font:** Bricolage Grotesque (with system-ui, sans-serif), self-hosted variable woff2, weights 200 to 800.
**Body Font:** Bricolage Grotesque, the same family.

**Character:** One soft, slightly quirky grotesque does everything. The 800 weight at tight tracking carries the playful
voice; 400 body keeps it plain.

### Hierarchy
- **Display** (800, clamp 3.2 to 6rem, 0.9): the hero hook only, at most 8.5ch wide so it breaks into three short lines.
- **Display Numeral** (800, clamp 5.5 to 13rem, 0.8, -0.04em): one oversized word that is the whole message of a section
  ("Free"), in moon yellow.
- **Headline** (800, clamp 2.6 to 5rem, 0.92): the closing line in the night water, at most 14ch.
- **Title** (800, clamp 2 to 3.2rem, 1): section headings, at most 20ch.
- **Lede** (400, clamp 1.15 to 1.4rem, 1.45): the one sentence under the hook, at most 34ch, pretty wrapping.
- **Body** (400, 1.0625rem, 1.6): short paragraphs, at most 40ch. Feature descriptions run at 1.05rem, 1.45, in white at
  88%.
- **Label** (600 to 700, about 0.95 to 1.2rem): nav links, button text, feature titles, platform names, stage headers
  (0.95rem, 600, white at 80%).

### Named Rules
**The One Face Rule.** Bricolage Grotesque only. Hierarchy comes from size and weight, never from a second family.

**The Tight Display Rule.** Every heading is 800 weight at -0.035em with balanced wrapping and line height of 1 or less.

## Layout

Content sits in a 1280px column with a fluid gutter (clamp 1.25 to 4rem). Sections stack vertically with generous fluid
padding; the hero fills one small viewport height and pins the horizon, waves and status strip to its bottom.

Layout is asymmetric where it can be: hero copy on the left with the sun on the right, the closing line centered under
the moon at the top right. Lists sit in even columns: features in three; the platform track is a name column (1.3fr)
plus four equal stage columns.

At 900px and below, features collapse to one column, the platform name moves above its four bars, the sun and moon
shrink, and the nav keeps only the GitHub link.

## Elevation & Depth

The sky is flat. Depth comes from the two gradients and from layered shapes (sun behind copy, otter behind waves, two
wave layers). Soft drop shadows exist only on the pill buttons and on the app screenshot.

### Shadow Vocabulary
- **Pill lift** (`0 14px 28px -14px rgb(0 0 0 / .35)`, `.4` and 18px/30px on hover; `.6` on the moon pill in the water):
  a neutral black shadow that grounds a CTA on either ground.
- **Window float** (`0 40px 80px -30px rgb(0 0 0 / .55)`): lifts the product screenshot off the water.

### Named Rules
**The Flat Sky Rule.** Text, lists and illustrations never cast shadows. Only something you can press or the real
product gets lift.

## Shapes

Round and flat. Buttons are full pills, the sun and moon are plain circles, the screenshot has gently curved corners
(18px). Dividers are 1.5 to 2px hairlines in translucent white or foam. Waves are smooth sine curves in two or three
layers. Otters are single-color cut shapes with cut-out features, no outlines and no gradients.

## Components

### Buttons
Confident pills that lift a little on hover.
- **Shape:** full pill (999px).
- **Primary:** plum fill, foam text, bold label, trailing arrow icon.
- **Moon:** the night variant, moon fill with plum text, used below the waterline.
- **Hover / Focus:** rises 2px with a deeper shadow; the arrow slides right 0.25rem; 0.3s on cubic-bezier(.16, 1, .3,
  1). Focus is a 3px currentColor outline, 3px offset.
- **Quiet link:** the secondary action, bold text with a leading GitHub icon, no fill.

### Navigation
- Wordmark "Lutrel" at the left in 800, links at the right in 600 without underline, underline on hover. Absolute over
  the hero. Two links only (Features, GitHub). Under 900px only GitHub stays.

### Status Strip
- Deep wave violet band directly under the waves, foam text, the leading phrase in moon yellow. Carries the
  honest-status line.

### Feature Grid
- Its own section title at title size, then a three-column grid, one column under 900px. Each item has a 1.5px top
  hairline in white at 30%, a bold white title (1.2rem) and a one-line description in white at 88%. No fill, no border
  box.

### Progress Track
A table of platforms against four stages (In progress, Demo, Beta, Ready), read like a progress bar.
- **Structure:** a header row of stage names, then one row per platform: bold name (1.2rem) and four 8px pill bars. Rows
  are split by 1.5px hairlines in white at 20%.
- **Bars:** finished stages are solid moon; the current stage is a dim bar (white at 16%) filled with moon to 75%,
  rounded on the right; later stages stay dim.
- **Mobile:** the name spans the row above the bars, and the "Platform" header cell hides.
- **Semantics:** role=table with row and column headers; each bar carries an aria-label (done, current stage, not yet).

### Otter Marks
- **Peek otter:** plum head over the horizon, otter-paper features, bobs 5px over 6s.
- **Float otter:** foam otter on its back on the lagoon wave, deep indigo features, drifts 5px and -1deg over 7s.
- Both are inline SVG, aria-hidden, and stop moving under reduced motion. The favicon is the peek otter on a
  peach-to-pink tile with the two violet waves.

### Sun and Moon
- A pale sun disc sits behind the hero copy and sets 62svh on scroll (scroll-driven animation, static without support or
  under reduced motion). A moon disc sits top right in the closing section.

## Do's and Don'ts

### Do:
- **Do** add a section below the hero as a new band of the existing water gradient.
- **Do** switch text to white or foam once a section sits below the waves.
- **Do** spend moon yellow once per section in the water.
- **Do** set every heading in Bricolage Grotesque 800 at -0.035em.
- **Do** separate content with hairlines and space.
- **Do** keep motion slow and gentle, and turn it off under prefers-reduced-motion.

### Don't:
- **Don't** use cards, panels or boxed feature grids; a feature grid is columns under hairlines.
- **Don't** use a dark navy page with a glowing shield or lock imagery.
- **Don't** give the otters outlines, gradients or 3D shading; they are flat cut shapes.
- **Don't** add a second typeface.
- **Don't** shadow text, lists or illustrations.
- **Don't** fill a stage bar further than the platform has really got; a full moon bar means that stage is done.
