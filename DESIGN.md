# GraceDesk design system

## Direction

Make classroom work calm, practical, and readable. Use solid neutral surfaces,
one primary accent per theme, clear type hierarchy, and borders before shadows.
Avoid decorative gradients, glows, glass effects, and color-only status cues.

## Tokens

The primary portal tokens live at the start of `assets/portal.css`, which is
already served by both portal frontends. The separate Next.js interface maps the
same light and dark semantic roles in `app/globals.css` and follows the system
color preference. Its chart series retain distinct colors for identification.

- Type: 12, 14, 16, 20, 25, and 31 px; use the tight, heading, and body line
  heights for their intended roles. Prefer the system font stack.
- Spacing: 4, 8, 12, 16, 24, 32, 48, and 64 px; use fluid values only where
  the layout benefits.
- Corners: 4 px for controls, 8 px for surfaces, and a pill for badges or
  inherently round elements.
- Elevation: flat by default; raised for elements that need separation and
  overlay for dialogs and popovers.
- Color: use semantic background, surface, border, text, muted, accent, danger,
  and success tokens. Existing custom themes remain selectable; map them to the
  same roles rather than replacing their preference or state handling.

## Application rules

- Preserve existing class names, markup semantics, behavior, theme preferences,
  print layouts, and accessibility states.
- Use a visible keyboard focus ring and clear hover, active, disabled, and busy
  states. Do not rely on color alone for meaning.
- Prefer readable sentence case, balanced headings, and body text with a
  comfortable measure. Align figures with tabular numerals where useful.
- Respect reduced-motion and system color preferences, while retaining explicit
  user theme choices. Verify contrast in each theme before applying new colors.
- Check layout at 320, 768, 1024, and 1440 px, including long labels, tables,
  dialogs, empty states, and print views.
- Edit existing rules where possible; avoid adding competing overrides or
  `!important` except where an existing functional requirement needs it.
- Keep official report and worksheet layouts, user-authored banner previews,
  calendar status markings, and chart-series distinctions intact. The
  surrounding controls can use the shared system without recoloring documents.
- Preserve the existing sign-in branding and in-progress calendar changes when
  working around them; do not overwrite unrelated worktree edits.
