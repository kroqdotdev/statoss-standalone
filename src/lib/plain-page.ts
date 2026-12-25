/**
 * A one-message page on the app's own host, in the product's type and
 * colours, light and dark: what a link from an email lands on. With a
 * token it carries a button that POSTs it back, since mail scanners follow
 * links and must not act on them.
 */
export function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
}

/**
 * The page around any body: the product's type and colours, light and
 * dark, a narrow column. `main` is trusted markup; escape what goes in it.
 */
export function htmlPage(
  title: string,
  main: string,
  status: number,
): Response {
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta name="robots" content="noindex"><title>${escapeHtml(title)}</title>
<style>
@font-face{font-family:Barlow;font-weight:400;font-display:swap;src:url(/fonts/barlow-400.woff2) format("woff2")}
@font-face{font-family:Barlow;font-weight:600;font-display:swap;src:url(/fonts/barlow-600.woff2) format("woff2")}
:root{color-scheme:light dark;--bg:#f5f5f2;--ink:#161715;--muted:#5c5f59;--rule:#b3b6ae}
@media (prefers-color-scheme:dark){:root{--bg:#161715;--ink:#ecebe5;--muted:#a4a6a0;--rule:#43463f}}
body{margin:0;font:16px/1.55 Barlow,system-ui,sans-serif;color:var(--ink);background:var(--bg)}
main{max-width:30rem;margin:18vh auto;padding:0 1.5rem}
h1{font-size:1.5rem;font-weight:600;letter-spacing:-.01em;margin:0 0 .5rem}
h2{font-size:1rem;font-weight:600;margin:1.25rem 0 .4rem}
p{color:var(--muted);margin:0 0 1.25rem}
a{color:inherit;text-underline-offset:3px}
label{display:flex;gap:.6rem;align-items:flex-start;padding:.3rem 0}
input[type=checkbox]{width:1rem;height:1rem;margin:.3rem 0 0;accent-color:var(--ink)}
.note{border:1px solid var(--rule);border-radius:.5rem;padding:.6rem .9rem;color:var(--ink)}
button{font:inherit;font-weight:500;padding:.6rem 1.1rem;border-radius:.5rem;border:1px solid var(--ink);background:var(--ink);color:var(--bg);cursor:pointer;margin-top:1rem}
button:focus-visible,a:focus-visible,input:focus-visible{outline:2px solid var(--ink);outline-offset:3px}
</style>
<main>${main}</main></html>`,
    {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      },
    },
  );
}

export function plainPage(
  view: {
    title: string;
    body: string;
    token: string | null;
    /** The button's label, when there is a token. */
    button?: string;
    /** A link under the message: where to go next. */
    link?: { href: string; text: string };
  },
  status: number,
): Response {
  return htmlPage(
    view.title,
    `<h1>${escapeHtml(view.title)}</h1><p>${escapeHtml(view.body)}</p>${
      view.link
        ? `<p><a href="${escapeHtml(view.link.href)}">${escapeHtml(view.link.text)}</a></p>`
        : ""
    }${
      view.token === null
        ? ""
        : `<form method="post"><input type="hidden" name="token" value="${escapeHtml(view.token)}"><button type="submit">${escapeHtml(view.button ?? "Confirm")}</button></form>`
    }`,
    status,
  );
}
