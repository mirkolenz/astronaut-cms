/** The few pages the API answers a navigation with itself, without scripts or anything loaded. */
import { hash } from "node:crypto";
import { client } from "virtual:astronaut-cms/server";

const STYLE =
  "body{max-width:32rem;margin:15vh auto;padding:0 1.5rem;font:1rem/1.5 system-ui,sans-serif;color-scheme:light dark}form{display:flex;gap:1.5rem;align-items:center;margin-top:2rem}button{padding:.5rem 1rem;font:inherit}";

const CONTENT_SECURITY_POLICY = `default-src 'none'; style-src 'sha256-${hash("sha256", STYLE, "base64")}'; base-uri 'none'; frame-ancestors 'none'`;

const escaped = (value: string): string =>
  value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/** Markup, which only {@link html} makes, so no page holds a value that was not escaped. */
class Html {
  readonly #markup: string;

  private constructor(markup: string) {
    this.#markup = markup;
  }

  static of(this: void, strings: TemplateStringsArray, ...values: string[]): Html {
    return new Html(String.raw({ raw: strings }, ...values.map(escaped)));
  }

  toString(): string {
    return this.#markup;
  }
}

/** Markup whose every value is escaped as text. */
export const html = Html.of;

export const htmlPage = (body: Html, status: number, headers?: Record<string, string>): Response =>
  new Response(
    `<!doctype html><html lang="${client.locale}"><meta name="viewport" content="width=device-width"><title>Astronaut CMS</title><style>${STYLE}</style>${body.toString()}</html>`,
    {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": CONTENT_SECURITY_POLICY,
        ...headers,
      },
    },
  );
