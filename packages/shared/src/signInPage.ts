/**
 * The look of the small sign-in pages Threadlines shows in a browser: the
 * relay's assistant sign-in (apps/relay-worker/src/v2/assistants/page.ts), an
 * outside agent's sign-in on this computer
 * (apps/server/src/outsideAgents/signInPage.ts) and the page `threadlines
 * connect` lands on (apps/server/src/cli/connectSignIn.ts). One stylesheet and
 * one mark, so the three can't drift. Pure strings: no Node or browser
 * imports, since the relay runs on Cloudflare.
 *
 * These are security pages, served under a strict policy (style and script by
 * nonce, nothing else loads). So the look is plain CSS in the page's own
 * nonced <style>: no fonts, no images, no `url()`, no `style=""`. The mark is
 * inline SVG.
 *
 * A page is a column with the mark at the top and a thread (`.tl-thread`)
 * under it, as on the site's inner pages (apps/marketing/src/styles/kit.css):
 * a ring node in the gutter level with the heading, and an ink line down from
 * it, drawn by each element beside it (`.tl-run > *`, and the children of a
 * form in the run). The line ends one of two ways:
 *
 * - `.tl-control`: a quarter-round turn into the page's main control (the
 *   code field's row, or a box holding `.tl-code`, the code to compare).
 *   Elements after a shown control (`.tl-tail`) draw no line, and `.tl-end`
 *   hides. A page that waits with its control shown puts the words under it
 *   after the run (still in `.tl-thread`), so the pulse stops at the turn.
 * - `.tl-end`: a small node after the words, for a state that is only words.
 *
 * How the page stands shows at the end: `data-end` on the thread (`wait`,
 * `ok`, `stop`, `fail`), or selectors a page passes for states its script
 * sets elsewhere. While waiting, one dot runs down the line every 2.4
 * seconds, each run in the next of the nine thread colors; with reduced motion
 * it doesn't run.
 */

/** Selectors for a state that a page's script sets on an ancestor of the thread (`body[data-state="done"]`). */
export interface SignInPageEnds {
  readonly wait?: ReadonlyArray<string>;
  readonly ok?: ReadonlyArray<string>;
  readonly stop?: ReadonlyArray<string>;
  readonly fail?: ReadonlyArray<string>;
}

/**
 * The colors: the marketing site's tokens (apps/marketing/src/styles/tokens.css),
 * copied as plain values for light and dark (`light-dark()` is too new for
 * every browser a sign-in opens in). The error red is the relay page's own.
 */
const LIGHT = `--bg:#f7f8fa;--fg:#0d1017;--muted:#555b66;--faint:#9ba1ab;--hairline:rgba(13,16,23,.12);--fill:rgba(13,16,23,.05);--ink:#161a22;--accent:oklch(.5 .2 264);--accent-bright:oklch(.52 .19 264);--ok:oklch(.5 .13 150);--error:#b42318;--btn-bg:#0d1017;--btn-bg-hover:#262b36;--btn-fg:#fff;--line-strong:rgba(13,16,23,.42);--node-strong:rgba(13,16,23,.55);--t0:oklch(.585 .15 248);--t1:oklch(.585 .15 288);--t2:oklch(.585 .15 328);--t3:oklch(.585 .15 8);--t4:oklch(.585 .15 48);--t5:oklch(.585 .13 88);--t6:oklch(.585 .14 136);--t7:oklch(.585 .13 172);--t8:oklch(.585 .13 208)`;
const DARK = `--bg:#0b0d10;--fg:#f2f3f5;--muted:#9aa1ad;--faint:#5a606b;--hairline:rgba(255,255,255,.1);--fill:rgba(255,255,255,.045);--ink:#e8eaee;--accent:oklch(.7 .16 264);--accent-bright:oklch(.72 .15 264);--ok:oklch(.74 .15 150);--error:#f07a6e;--btn-bg:#f2f3f5;--btn-bg-hover:#fff;--btn-fg:#0d1017;--line-strong:rgba(255,255,255,.34);--node-strong:rgba(255,255,255,.5);--t0:oklch(.765 .125 248);--t1:oklch(.765 .125 288);--t2:oklch(.765 .125 328);--t3:oklch(.765 .125 8);--t4:oklch(.765 .125 48);--t5:oklch(.765 .125 88);--t6:oklch(.765 .125 136);--t7:oklch(.765 .115 172);--t8:oklch(.765 .115 208)`;

/** The thread's measures: the gutter, the line's x in it, the gap between items, the turn's radius. */
const BASE = `
:root{color-scheme:light dark;${LIGHT};--gutter:30px;--line-x:8px;--gap:12px;--turn:12px;--code-h:56px}
@media (prefers-color-scheme:dark){:root{${DARK}}}
*{box-sizing:border-box}
[hidden]{display:none!important}
html{background:var(--bg)}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;-webkit-font-smoothing:antialiased}
main{max-width:440px;margin:0 auto;padding:14vh 20px 48px;overflow-wrap:break-word}
.tl-brand{display:flex;align-items:center;gap:9px;margin:0 0 28px;font-size:15px;font-weight:650;letter-spacing:-.01em;color:var(--fg)}
.tl-brand svg{flex:none;width:auto;height:17px}
h1{margin:0;font-size:22px;line-height:28px;font-weight:600;letter-spacing:-.015em;text-wrap:balance}
p{margin:0;text-wrap:pretty}
.tl-muted{color:var(--muted)}
[data-tone=error]{color:var(--error)}
a{color:var(--fg);text-decoration:underline;text-decoration-color:var(--faint);text-underline-offset:3px}
a:hover{color:var(--accent);text-decoration-color:currentColor}
a:focus-visible{outline:2px solid var(--accent);outline-offset:2px;border-radius:3px}
.tl-foot{font-size:13.5px;line-height:1.5}
label{display:block;font-size:13px;font-weight:600}
.tl-row{display:flex;gap:8px;height:44px}
input{flex:1;min-width:0;height:44px;padding:0 12px;border:1px solid var(--hairline);border-radius:8px;background:var(--fill);color:var(--fg);font:16px/1 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;letter-spacing:.08em;text-transform:uppercase}
input::placeholder{color:var(--muted);opacity:1}
input:focus{outline:2px solid var(--accent);outline-offset:1px}
button{height:44px;padding:0 18px;border:0;border-radius:8px;background:var(--btn-bg);color:var(--btn-fg);font-family:inherit;font-size:15px;font-weight:600;line-height:1;cursor:pointer}
button:hover{background:var(--btn-bg-hover)}
button:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
button:disabled,input:disabled{opacity:.55;cursor:default}
.tl-code{display:flex;align-items:center;width:fit-content;height:var(--code-h);padding:0 18px;border-radius:8px;background:var(--fill);font:600 26px/1 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;letter-spacing:.08em;color:var(--fg)}
.tl-thread{position:relative;padding-left:var(--gutter)}
.tl-thread>:not(.tl-run){margin:0;padding-top:var(--gap)}
.tl-run{position:relative;--stop:5px}
.tl-run>form{display:contents}
.tl-run>form::before{content:none}
.tl-run>*,.tl-run>form>*{position:relative;margin:0;padding-top:var(--gap)}
.tl-run>:first-child{padding-top:0}
.tl-run>*::before,.tl-run>form>*::before{content:"";position:absolute;left:calc(var(--line-x) - var(--gutter));top:0;bottom:0;border-left:2px solid var(--ink)}
.tl-run>h1::before{top:8px;bottom:auto;left:calc(var(--line-x) - var(--gutter) - 5px);width:12px;height:12px;border:2px solid var(--ink);border-radius:50%;background:var(--bg)}
.tl-run>h1::after{content:"";position:absolute;left:calc(var(--line-x) - var(--gutter));top:20px;bottom:0;border-left:2px solid var(--ink)}
.tl-control{--h:44px}
.tl-control:has(>.tl-code){--h:var(--code-h)}
.tl-run .tl-control{box-sizing:content-box}
.tl-run .tl-control::before{bottom:auto;height:calc(var(--gap) + var(--h) / 2 - var(--turn))}
.tl-run .tl-control::after{content:"";position:absolute;left:calc(var(--line-x) - var(--gutter));top:calc(var(--gap) + var(--h) / 2 - var(--turn));width:calc(var(--gutter) - var(--line-x));height:var(--turn);border-left:2px solid var(--ink);border-bottom:2px solid var(--ink);border-bottom-left-radius:var(--turn);pointer-events:none}
.tl-run:has(>.tl-control,>form:not([hidden])>.tl-control)>.tl-tail::before{content:none}
.tl-run:has(>.tl-control,>form:not([hidden])>.tl-control)>.tl-end{display:none}
.tl-end{display:block;height:calc(var(--gap) + 10px)}
.tl-run>.tl-end::before{bottom:auto;height:var(--gap)}
.tl-end::after{content:"";position:absolute;left:calc(var(--line-x) - var(--gutter) - 4px);top:var(--gap);width:10px;height:10px;border:2px solid var(--ink);border-radius:50%;background:var(--bg)}
.tl-run::after{content:none;position:absolute;z-index:1;left:calc(var(--line-x) - var(--gutter) - 3px);top:10px;width:8px;height:8px;border-radius:50%;background:var(--t0);opacity:0}
.tl-run:has(>.tl-control){--stop:calc(var(--code-h) / 2 + var(--turn))}
@keyframes tl-pulse{0%{top:10px;opacity:0}8%{opacity:1}86%{opacity:1}100%{top:calc(100% - var(--stop) - 4px);opacity:0}}
@keyframes tl-hue{0%{background:var(--t0)}11.111%{background:var(--t1)}22.222%{background:var(--t2)}33.333%{background:var(--t3)}44.444%{background:var(--t4)}55.556%{background:var(--t5)}66.667%{background:var(--t6)}77.778%{background:var(--t7)}88.889%{background:var(--t8)}}
@media (prefers-reduced-motion:reduce){.tl-run::after{display:none}}
`;

const endRule = (
  kind: keyof SignInPageEnds,
  extra: ReadonlyArray<string> | undefined,
  rules: (thread: string) => string,
) => {
  const threads = [
    `.tl-thread[data-end="${kind}"]`,
    ...(extra ?? []).map((s) => `${s} .tl-thread`),
  ];
  return rules(`:is(${threads.join(",")})`);
};

/**
 * The stylesheet for a sign-in page. `ends` names the page's own state
 * selectors for each ending, for a thread whose state its script sets.
 */
export function signInPageStyle(ends: SignInPageEnds = {}): string {
  return (
    BASE +
    endRule(
      "wait",
      ends.wait,
      (t) =>
        `${t} .tl-run::after{content:"";animation:tl-pulse 2.4s cubic-bezier(.45,0,.55,1) infinite,tl-hue 21.6s step-end infinite}\n`,
    ) +
    endRule(
      "ok",
      ends.ok,
      (t) => `${t} .tl-end::after{border-color:var(--ok);background:var(--ok)}\n`,
    ) +
    endRule("stop", ends.stop, (t) => `${t} .tl-end::after{border-color:var(--faint)}\n`) +
    endRule(
      "fail",
      ends.fail,
      (t) => `${t} .tl-end::after{border-color:var(--error);background:var(--error)}\n`,
    )
  );
}

/**
 * The Threadlines mark and name, for the top of the page: the site's glyph
 * (apps/marketing/src/components/ThreadlinesGlyph.astro) as inline SVG.
 */
export const SIGN_IN_PAGE_BRAND = `<p class="tl-brand"><svg viewBox="36 86 184 100" fill="none" aria-hidden="true" focusable="false"><g stroke-linecap="round" stroke-width="10"><path d="M 44 98 L 212 98" stroke="var(--line-strong)"/><path d="M 108 98 C 134 98 134 162 160 162 L 188 162" stroke="var(--accent-bright)" stroke-opacity=".75"/></g><g fill="var(--node-strong)"><circle cx="70" cy="98" r="7"/><circle cx="108" cy="98" r="8.5"/><circle cx="178" cy="98" r="7"/></g><circle cx="194" cy="162" r="21" fill="var(--accent-bright)" opacity=".16"/><circle cx="194" cy="162" r="12.5" fill="var(--accent-bright)"/></svg>Threadlines</p>`;
