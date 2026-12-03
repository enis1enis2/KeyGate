# Accessibility statement

KeyGate is committed to making the gateway and its dashboard usable by as many people
as possible, including people using assistive technology.

## Supported environments

- Modern evergreen browsers (Chromium, Firefox, Safari) at current and previous major versions.
- Keyboard-only navigation for all primary flows.
- Screen readers (NVDA, JAWS, VoiceOver) for the dashboard's core workflows.

## Known limitations

- The admin dashboard is a data-dense SPA; some complex tables and charts may not be
  fully announced by every screen reader. We are improving semantic markup and
  ARIA labels incrementally.
- Color contrast in some status indicators relies on color alone in addition to text;
  a high-contrast mode is planned.
- Real-time streaming responses are not announced live; users should review the
  final rendered output.

## Reporting barriers

If you encounter an accessibility barrier, please open an issue using the
"Accessibility barrier" template, or email the maintainers. Include:

- What you were trying to do
- The assistive technology / browser / OS you used
- Steps to reproduce

We aim to acknowledge reports within 5 business days and to fix or provide a
workaround for confirmed barriers in a subsequent release.

## Standards

We target conformance with WCAG 2.2 Level AA for the dashboard's primary user flows.
Automated checks run in CI where feasible; manual testing with assistive technology
is performed periodically.
