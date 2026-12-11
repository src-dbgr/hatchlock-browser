/**
 * Which focused field the inline menu offers itself for (concept 7.4): the field rules of the fill script
 * (`fillPage` in inject.ts), which has to stay self-contained because the browser serialises it, so it carries its
 * own copy. test/inline.test.ts checks that both agree.
 *
 * As in the fill script, only accessors and methods taken from the prototypes are used (DOM clobbering): never a
 * named property of a form or of the document.
 */

const proto = (target: object, name: string): PropertyDescriptor => {
  let o: object | null = target;
  while (o !== null) {
    const d = Object.getOwnPropertyDescriptor(o, name);
    if (d !== undefined) {
      return d;
    }
    o = Object.getPrototypeOf(o) as object | null;
  }
  throw new Error('missing ' + name);
};

const getter = (target: object, name: string): (this: unknown) => unknown => {
  const g = proto(target, name).get;
  if (g === undefined) {
    throw new Error('no getter ' + name);
  }
  return g;
};

const I = HTMLInputElement.prototype;
const getAttribute = Element.prototype.getAttribute;
const compare = Node.prototype.compareDocumentPosition;
const qsa = Document.prototype.querySelectorAll;
const typeOf = getter(I, 'type');
const formOf = getter(I, 'form');
const disabledOf = getter(I, 'disabled');
const readOnlyOf = getter(I, 'readOnly');
const nameOf = getter(I, 'name');
const idOf = getter(Element.prototype, 'id');

const type = (el: HTMLInputElement): string => String(typeOf.call(el)).toLowerCase();
const tokens = (el: HTMLInputElement): string[] =>
  String(getAttribute.call(el, 'autocomplete') ?? '').toLowerCase().split(/\s+/);

export const isCodeField = (el: HTMLInputElement): boolean => tokens(el).includes('one-time-code')
  && ['text', 'tel', 'number', 'password'].includes(type(el));
const isNewPassword = (el: HTMLInputElement): boolean => tokens(el).includes('new-password');
export const isPassword = (el: HTMLInputElement): boolean => type(el) === 'password' && !isCodeField(el)
  && !isNewPassword(el);
export const isUsername = (el: HTMLInputElement): boolean => ['text', 'email', 'tel'].includes(type(el))
  && !isCodeField(el);
/** A text field that says it takes a login name (for a focused field without a password field after it). */
export const looksLikeUsername = (el: HTMLInputElement): boolean => {
  const t = tokens(el);
  return type(el) === 'email' || t.includes('username') || t.includes('email')
    || /user|login|e-?mail|account|ident/i.test(`${String(nameOf.call(el))} ${String(idOf.call(el))}`);
};

export type LoginField = 'username' | 'password';

/**
 * The kind of login field a focused input is, or null: a password field of a login (not `new-password`, not a
 * code field), or a text field followed by its form's password field or naming a login. A form with a
 * `new-password` field is a sign-up or a change, never a login; a disabled or read-only field is never offered.
 */
export function loginFieldOf(el: HTMLInputElement, doc: Document): LoginField | null {
  if (disabledOf.call(el) === true || readOnlyOf.call(el) === true) {
    return null;
  }
  let kind: LoginField | null = null;
  const form = formOf.call(el) as HTMLFormElement | null;
  const inputs = Array.from(qsa.call(doc, 'input') as NodeListOf<HTMLInputElement>);
  const inScope = inputs.filter((other) => formOf.call(other) === form);
  if (isPassword(el)) {
    kind = 'password';
  } else if (isUsername(el)) {
    const followed = inScope.some((other) => isPassword(other)
      && (compare.call(el, other) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0);
    kind = followed || looksLikeUsername(el) ? 'username' : null;
  }
  if (kind === null) {
    return null;
  }
  return inScope.some((other) => type(other) === 'password' && isNewPassword(other)) ? null : kind;
}
