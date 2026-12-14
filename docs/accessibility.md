# Accessibility

The popup (and the small Hatchlock window the inline menu opens and the side panel, which show the same page), the settings page
and the button inside web pages aim at **WCAG 2.2 level AA**, in English and in German.

## What is in place

* **Keyboard:** every action is a native `button`, checkbox, radio button or form field, in reading order. The
  inline menu's button is reached from the login field with `Alt+Down`; `Enter` or `Space` opens Hatchlock,
  `Escape` hides it and returns to the field. The keyboard command (`Alt+Shift+H` by default) opens the popup
  without it.
* **Focus:** visible on every control (`:focus-visible`, a 2 px ring with at least 3:1 contrast). When the popup or
  the settings page renders again, the focus stays on the same control; a confirmation that opens takes the
  focus, *Cancel* gives it back; if the focused control is gone, the focus goes to the heading, never to the
  document. The inline button's ring has two colours (dark inside, white outside), so it shows on any page.
* **Names, roles, states:** buttons are named by their text. *Fill*, *Fill code*, *Copy username*, *Copy password* and
  *Copy code* are also described by the login's title and username, a confirmation's button by its question. The buttons that wait
  600 ms before they take clicks (click-timing protection, see the README) are `aria-disabled` meanwhile: they
  stay focusable, are announced as unavailable, and are described by the reason; the description goes when
  they become available. A wrong pairing code marks the code field `aria-invalid` and describes it by the error.
  The inline button is named "Hatchlock: choose a login to fill" in the browser's language, with `lang` set,
  since the page's own language may differ; its icon is hidden from assistive technology.
* **Announcements:** the popup has two live regions that stay in the page (a region added together with its text
  is not reliably read): `role="status"` for the state (for example "Hatchlock is locked.", "2 logins for
  example.com.", the pairing step with the attempts left) and for notices such as "Code copied — cleared in 20 s." (with
  the seconds the copied code stays valid, once); the countdown under that notice changes in place every second
  outside every live region, and only its end ("The copied code has expired …") is announced, once;
  `role="alert"` for errors (a wrong code, a refused fill) and for the warning on a page that imitates a saved
  site. Each is said once, when it changes. The settings page announces "Saved.", a failed save, a refused
  permission and the result of disconnecting. A fill closes the popup, so there is nothing to announce there; the side panel stays open and announces "Login
  filled." politely.
* **Contrast:** text at least 4.5:1, borders, icons and the focus ring at least 3:1, in the light and the dark
  appearance (`test/contrast.test.ts` checks every pair of `static/theme.css`).
* **Target size:** every button is at least 24 by 24 CSS pixels; the inline button is 24 by 24. The checkboxes and
  radio buttons of the settings page are 16 px and meet the criterion through their spacing (each row is more
  than 24 px from the next) and their labels, which take the click too.
* **Motion:** nothing moves, fades or flashes. Under `prefers-reduced-motion: reduce` any motion a browser
  default might add is turned off.
* **Language:** `<html lang>` follows the catalog in use (`en` or `de`), as does the window title.

## What was found and fixed

| Finding | Criterion |
| --- | --- |
| The popup's whole content was one live region, replaced on every render: changes were read in full or not at all. Now two persistent regions announce only what changed. | 4.1.3 |
| A re-render dropped the keyboard focus to the document (popup and settings page). | 2.4.3 |
| The waiting buttons were `disabled`: out of the tab order, focus lost, no reason given. | 4.1.2, 2.4.3 |
| A wrong pairing code was not tied to the code field. | 3.3.1 |
| *Other addresses of this site* was an `h3` without an `h2` above it. | 1.3.1 |
| *Settings* and *Disconnect this browser* (text buttons) were about 20 px high; the inline button 22 px and next to the field. | 2.5.8 |
| The inline button's focus ring had 2.5:1 against a white page. | 1.4.11 |
| The pages were always `lang="en"`. | 3.1.1 |
| The settings page's status was re-created on every render and not reliably announced. | 4.1.3 |
| Several identical *Fill* buttons did not say which login they fill. | 2.4.6 (best practice) |

## How it is tested

* `test/a11y.test.ts`: axe-core (rules tagged WCAG 2.0, 2.1 and 2.2 A and AA, and best practice) on every
  state of the popup (connecting, not running, locked, pairing with a wrong code, the list, both kinds of
  lookalike, the confirmations, waiting buttons) and on the settings page, in English and in German; the live
  regions, the focus handling and the `aria-disabled` state. axe's contrast rule needs a layout, which jsdom does
  not have; contrast is checked from the style sheet instead.
* `test/i18n.test.ts` and the German rendering tests: the same keys and placeholders in every language.

## Not yet tested in a real browser

The checks above run in jsdom. Still to be tried by hand in Chrome and Firefox: the announcements with a screen
reader (NVDA, VoiceOver) in the toolbar popup, in the Hatchlock window and in the side panel (Chrome) and sidebar (Firefox); the focus handling in the real popup;
the inline button's focus ring and keyboard use on real pages; Windows High Contrast (forced colours); zoom to
200 % and text spacing.
