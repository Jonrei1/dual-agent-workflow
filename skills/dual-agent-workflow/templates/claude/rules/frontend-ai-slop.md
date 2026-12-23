---
paths:
  - "**/*.{tsx,jsx,vue,svelte,astro,html,css,scss}"
---

# Frontend: no AI slop

Applies to every page, component and style Claude writes or changes. It wins over any design
skill's suggestion. Source: https://www.paralect.com/blog/signs-of-ai-slop-in-design

## Before building a component
1. Reuse the project's components, tokens, fonts, icons and spacing. Read neighbouring screens first.
2. Start from the real content and the user's task on that screen, then pick the layout. Never
   start from a template shape (hero, three cards, testimonials, CTA).
3. Use real data or a truthful empty/loading/error state. No placeholder numbers.

## Never ship (unless an exception below applies)
- Default purple/blue/indigo gradients, gradient-filled headline words, neon accents outside the palette.
- Decorative glows, blurred blobs, dot or grid backgrounds, floating ornaments, noise textures.
- Glassmorphism on ordinary cards; heavy drop shadows; the same large radius on everything.
- Every section wrapped in a card, cards inside cards, the generic three-column icon feature grid.
- Dashboard stat cards with invented numbers, arrows or trend colours.
- Fake LIVE/ONLINE badges, invented logos, testimonials, ratings, user counts or partners.
- An all-caps eyebrow label above every heading; buzzword copy ("seamless", "supercharge",
  "unlock", "next-level", "AI-powered" without a fact behind it).
- Decorative coloured accent stripes (thick one-sided borders or inset shadows) on cards, callouts, list items or alerts. Use spacing, weight or the existing alert component.
- Emoji used as icons or bullets; use the project's icon set. Skip badges, pills, dividers and sparkles that carry no information.
- Fade-in/slide-up on every element, staggered reveals, pulsing dots, hover lift on static cards.
  Motion only for feedback or state change, and always behind `prefers-reduced-motion`.
- Tiny grey text, contrast under WCAG AA, crowded or uniform spacing with no hierarchy.
- Inert controls: links to `#`, buttons without handlers, hover-only actions, fake tabs or toggles.
- Mobile layouts that only stack the desktop columns, clip, or scroll sideways.
- Looks that drop focus rings, labels, semantics or error messages.

## Exceptions
Keep a flagged style only when the user's request, a reference design or the existing brand
tokens call for it, and record the reason in the UI audit. Fake facts, controls that pretend to
work and inaccessible UI are never exceptions.

## Screen audit checklist
Review the screen's captures and JSON at every planned viewport. Return PASS or findings with
the element, viewport and evidence. Fix every JSON finding or record an exception with its reason. Never PASS a screen with an unaddressed finding. Ignore development badges such as the Next.js button, but report an error overlay. Check for:

- Text overlap (`overlap`), clipped text or text smaller than 12 px (`unreadableText`), and stray scrollbars or page-level horizontal overflow (`scrollbars`).
- Contrast below WCAG AA (`contrast`, 4.5:1 for regular text and 3:1 for large text), plus missing control labels or focus indicators.
- Neon accents, glow or generic or saturated gradients (`glow`), decorative solid line bars (`solidBars`) and accent stripes (`accentBorders`).
- Cards inside cards (`nestedCards`), emoji used as icons or bullets (`emojiIcons`), repeated uppercase eyebrow labels (`eyebrows`) and filler copy.
- Console errors (`consoleErrors`) and failed requests (`failedRequests`).

## Done means
The rendered page was inspected at the plan's viewports (375 and 1280 px wide without a plan),
after the last edit, and no item above remains without a recorded exception.
