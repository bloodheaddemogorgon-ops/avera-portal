# GraceDesk Changelog

## v1.0.79

### Parent Portal
- Show the class code and count of generated parent passwords when checking local records.
- Warn after publishing when students still need a parent password and the class must be republished.
- Verify parent sign-in matches the published LRN, class code, and learner-specific password.

## v1.0.78

### Highlights
- Added explicit publishing and removal of parent-visible class records while keeping the teacher's working records in local SQLite.
- Added learner-specific parent access to published grades, reading progress, and attendance.
- Improved grading-sheet exports with term, final, and general averages.

### Privacy
- Publishing requires an approved online teacher account and confirmation; clearing the online copy does not delete local records.

## v1.0.77

### Highlights
- Fixed "Could not load the selected week's competency" in the lesson plan: the curriculum database is now bundled with the installed app, and the lesson form falls back to manual entry if it is unavailable.

## v1.0.76

### Highlights
- Tarpapel Maker: added common banner size presets, drag-and-drop pictures, remembered settings, a Reset button, and a pinned Download PDF bar.
- E-Class: added automatic score filling from a Term Grade for Grade 5 blank cells, and provisional Initial Grade / Term Grade for incomplete rows.
- Student details now show saved PHIL-IRI reading history, and the page layout CSS was consolidated.

### Reliability and stability
- Fixed the provisional E-Class grade calculation so it reuses the computed initial grade.

## v1.0.75

### Highlights
- Added separate BOSY and EOSY nutritional measurements, saved assessment dates, and cycle-specific SF8 exports.
- Added school-year absence summaries to student details, with monthly filtering and saved reasons.
- Added an A4 PDF download for the MPS summary and refreshed portal navigation, sign-in, and report controls.

### Reliability and stability
- Added regression coverage for separate assessment cycles, attendance-summary ownership and date filtering, and responsive navigation.
- Updated the production PDF dependency tree to a patched DOMPurify version.
- Limited Windows release packaging to x64 because Electron 45 no longer provides a Windows ia32 runtime.

---

## v1.0.74

### Highlights
- Restored Windows automatic updates with published installer metadata and matching setup files.
- Added the blank export templates required for SF8, E-Class, RMA, and class/teacher programs.
- Removed preset staff details and photos from program templates, and excluded local source documents from the Windows installer.

---

## v1.0.73

### Highlights
- Added separate Music and Arts and PE and Health MPS rows, with MAPEH MPS averaging both components.
- Normalized EPP and TLE aliases so E-Class records remain available across grade-level naming differences.
- Right-aligned and italicized MAPEH component labels for clearer hierarchy.
- Renamed the Teacher Profile tab to School Profile and reordered its school information fields.

---

## v1.0.71

### Highlights
- Added an editable Class Program in Teacher Profile with downloadable class and teacher programs.
- Added a curriculum-aware weekly Class Schedule with lesson planning and calendar synchronization.
- Added portable single-file data backup and restore, including portal records, calendar data, profile images, appearance preferences, and browser storage.

### Reliability and privacy
- Validate portable backup archives before restoring and require teacher authentication for transfer operations.
- Clarified that portable backups contain private school records and should be kept secure.

---

## v1.0.69

### Highlights
- Introduced the refreshed, centered GraceDesk G mark across the web and Windows app icons.
- Added soft rounded edges and consistent cropping for compact logo displays.

---

## v1.0.68

### Highlights
- Added recovery for SQLite files confirmed to be malformed, while preserving databases when an open or lock error may be transient.
- Respects the device's reduced-motion preference unless a user has explicitly selected a performance-mode setting.
- Improved the teacher calendar's sticky period heading and date-range label.
- Refreshed GraceDesk branding and app icons across the portal.

### Bug fixes and stability improvements
- Avoids moving healthy portal data when SQLite reports an unavailable path or a temporary lock.
- Kept a backup of a malformed database before rebuilding portal state from the migration workbook.

---

## v1.0.66

### Highlights
- Added and refined the nutritional status views with BOSY and EOSY support.
- Improved the dashboard layout and page spacing for a cleaner, more readable experience.
- Made the tarpaulin controls section collapsible to maximize preview area.
- Improved the Teacher Profile tabs for stronger visibility without clutter.
- Added a new vibrant default theme option and integrated theme refinements.
- Removed the Inventory navigation item without disrupting the rest of the app.
- Improved school logo handling with a cleaner circular transparent preview while preserving the original upload.
- Updated the brand contact area with clearer support and feedback messaging.
- Renamed the Students navigation label to “Students' Roster”.
- Fixed a real UI performance issue affecting rapid input by reducing unnecessary re-renders and preserving responsiveness.
- Built and validated the app before publishing the new release.

### Bug fixes and stability improvements
- Reduced unnecessary re-rendering during rapid PHIL-IRI class search input.
- Preserved original uploaded school logos while generating a clean preview-only version.
- Kept the app layout consistent and stable while updating visual design elements.
- Updated the relevant validation checks to reflect the latest stable UI behavior.

### Release details
- Version: v1.0.66
- Published on GitHub: https://github.com/bloodheaddemogorgon-ops/avera-portal/releases/tag/v1.0.66
- Build artifacts included Windows installer packages and release metadata.

---

## User-facing announcement post

GraceDesk v1.0.66 is now live!

This update brings a cleaner portal layout, improved nutritional status tracking with BOSY and EOSY support, a more polished dashboard experience, and a refreshed visual theme. We also improved app responsiveness, refined the school logo preview, and added better support/contact messaging.

Thank you for your feedback and suggestions. We continue improving the app to make it more useful, stable, and easier to work with.

---

## Next update ideas for v1.0.70

1. Add more detailed teacher/student analytics widgets to the dashboard.
2. Improve report export options for printable summaries and teacher records.
3. Introduce a more compact mobile-friendly navigation mode.
4. Add a quick settings panel for theme, layout density, and display preferences.
5. Improve the logo upload workflow with optional crop and fit controls.
6. Add a lightweight activity log for recent updates and edits.
7. Expand nutrition status filters and reporting for BOSY/EOSY comparison views.
8. Improve onboarding for first-time users and new school profile setup.
9. Add toast notifications for successful uploads, saves, and system actions.
10. Review and improve accessibility for keyboard navigation and color contrast.

---

## Notes
This changelog is intended as a concise release summary for maintainers and end users. It captures the improvements shipped in v1.0.66 and creates a clear direction for the next iteration.
