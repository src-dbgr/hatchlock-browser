// Every test renders with the English catalog unless it switches to another (test/catalog.ts). Text queries skip
// the screen-reader-only live regions, which repeat visible text; the tests of the announcements read them directly.
import { configure } from '@testing-library/dom';
import { beforeEach } from 'vitest';
import { useMessages } from '../src/shared/i18n';
import { getMessage } from './catalog';

configure({ defaultIgnore: 'script, style, .sr-only' });

beforeEach(() => {
  useMessages(getMessage('en'));
});
