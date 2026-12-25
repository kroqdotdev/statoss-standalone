// Real stack strings, captured on 7 October 2026 by throwing in each engine.
// Browsers loaded a page from http://localhost:5173 with two scripts,
// /node_modules/@acme/widget/index.js and /static/js/main.8f3a2b1c.js?v=3.
// The server runtimes ran /tmp/stackgen/srv/scenarios.mjs, which imports
// /tmp/stackgen/node_modules/@acme/widget/index.js and loads cjs.cjs.

// Chromium 153.0.8010.12 (V8), via Playwright.
export const chromium: Record<string, string> = {
  named:
    "Error: boom\n    at innerThrow (http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:10:9)\n    at outerCall (http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:13:3)\n    at namedScenario (http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:16:3)\n    at grab (http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:4:5)\n    at http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:15:1",
  method:
    "TypeError: Cannot read properties of null (reading 'total')\n    at Cart.checkout (http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:23:17)\n    at http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:26:38\n    at grab (http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:4:5)\n    at http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:26:1",
  ctor: "TypeError: bad cart\n    at new Cart (http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:20:21)\n    at http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:27:27\n    at grab (http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:4:5)\n    at http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:27:1",
  eval: "Error: in eval\n    at evalled (eval at <anonymous> (http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:28:20), <anonymous>:1:29)\n    at eval (eval at <anonymous> (http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:28:20), <anonymous>:1:53)\n    at http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:28:20\n    at grab (http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:4:5)\n    at http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:28:1",
  "function-ctor":
    "Error: in Function\n    at eval (eval at <anonymous> (http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:29:29), <anonymous>:3:7)\n    at http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:29:75\n    at grab (http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:4:5)\n    at http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:29:1",
  "native-map":
    "RangeError: in map\n    at mapper (http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:30:60)\n    at Array.map (<anonymous>)\n    at http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:30:30\n    at grab (http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:4:5)\n    at http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:30:1",
  library:
    "Error: from callback\n    at appCallback (http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:31:83)\n    at Object.render (http://localhost:5173/node_modules/@acme/widget/index.js:3:12)\n    at http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:31:45\n    at grab (http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:4:5)\n    at http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:31:1",
  async:
    "Error: async boom\n    at asyncInner (http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:34:9)\n    at async asyncOuter (http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:37:3)",
};

// Firefox 155.0 (SpiderMonkey), via Playwright.
export const firefox: Record<string, string> = {
  named:
    "innerThrow@http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:10:9\nouterCall@http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:13:3\nnamedScenario@http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:16:3\ngrab@http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:4:5\n@http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:15:5\n",
  method:
    "checkout@http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:23:5\n@http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:26:38\ngrab@http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:4:5\n@http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:26:5\n",
  ctor: "Cart@http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:20:21\n@http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:27:27\ngrab@http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:4:5\n@http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:27:5\n",
  eval: "evalled@http://localhost:5173/static/js/main.8f3a2b1c.js?v=3 line 28 > eval:1:29\n@http://localhost:5173/static/js/main.8f3a2b1c.js?v=3 line 28 > eval:1:53\n@http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:28:20\ngrab@http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:4:5\n@http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:28:5\n",
  "function-ctor":
    "anonymous@http://localhost:5173/static/js/main.8f3a2b1c.js?v=3 line 29 > Function:3:7\n@http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:29:75\ngrab@http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:4:5\n@http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:29:5\n",
  "native-map":
    "mapper@http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:30:60\n@http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:30:30\ngrab@http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:4:5\n@http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:30:5\n",
  library:
    "appCallback@http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:31:83\nrender@http://localhost:5173/node_modules/@acme/widget/index.js:3:12\n@http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:31:45\ngrab@http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:4:5\n@http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:31:5\n",
  async:
    "asyncInner@http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:34:9\nasync*asyncOuter@http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:37:9\n@http://localhost:5173/static/js/main.8f3a2b1c.js?v=3:39:26\n",
};

// WebKit 26.6 (JavaScriptCore, as in Safari), via Playwright.
export const webkit: Record<string, string> = {
  named:
    "innerThrow@http://localhost:5173/static/js/main.8f3a2b1c.js:10:18\nouterCall@http://localhost:5173/static/js/main.8f3a2b1c.js:13:13\nnamedScenario@http://localhost:5173/static/js/main.8f3a2b1c.js:16:12\ngrab@http://localhost:5173/static/js/main.8f3a2b1c.js:4:7\nglobal code@http://localhost:5173/static/js/main.8f3a2b1c.js:15:5",
  method:
    "checkout@http://localhost:5173/static/js/main.8f3a2b1c.js:23:16\n@http://localhost:5173/static/js/main.8f3a2b1c.js:26:46\ngrab@http://localhost:5173/static/js/main.8f3a2b1c.js:4:7\nglobal code@http://localhost:5173/static/js/main.8f3a2b1c.js:26:5",
  ctor: "Cart@http://localhost:5173/static/js/main.8f3a2b1c.js:20:34\n@http://localhost:5173/static/js/main.8f3a2b1c.js:27:35\ngrab@http://localhost:5173/static/js/main.8f3a2b1c.js:4:7\nglobal code@http://localhost:5173/static/js/main.8f3a2b1c.js:27:5",
  eval: "evalled@\neval code@\neval@[native code]\n@http://localhost:5173/static/js/main.8f3a2b1c.js:28:24\ngrab@http://localhost:5173/static/js/main.8f3a2b1c.js:4:7\nglobal code@http://localhost:5173/static/js/main.8f3a2b1c.js:28:5",
  "function-ctor":
    "anonymous@\n@http://localhost:5173/static/js/main.8f3a2b1c.js:29:75\ngrab@http://localhost:5173/static/js/main.8f3a2b1c.js:4:7\nglobal code@http://localhost:5173/static/js/main.8f3a2b1c.js:29:5",
  "native-map":
    "mapper@http://localhost:5173/static/js/main.8f3a2b1c.js:30:74\nmap@[native code]\n@http://localhost:5173/static/js/main.8f3a2b1c.js:30:33\ngrab@http://localhost:5173/static/js/main.8f3a2b1c.js:4:7\nglobal code@http://localhost:5173/static/js/main.8f3a2b1c.js:30:5",
  library:
    "appCallback@http://localhost:5173/static/js/main.8f3a2b1c.js:31:92\nrender@http://localhost:5173/node_modules/@acme/widget/index.js:3:20\n@http://localhost:5173/static/js/main.8f3a2b1c.js:31:51\ngrab@http://localhost:5173/static/js/main.8f3a2b1c.js:4:7\nglobal code@http://localhost:5173/static/js/main.8f3a2b1c.js:31:5",
  async:
    "asyncInner@http://localhost:5173/static/js/main.8f3a2b1c.js:34:18\nasync asyncOuter@http://localhost:5173/static/js/main.8f3a2b1c.js:37:19",
};

// Node 24.21.0 (V8).
export const node: Record<string, string> = {
  named:
    "Error: boom\n    at innerThrow (file:///tmp/stackgen/srv/scenarios.mjs:13:9)\n    at outerCall (file:///tmp/stackgen/srv/scenarios.mjs:16:3)\n    at namedScenario (file:///tmp/stackgen/srv/scenarios.mjs:19:3)\n    at grab (file:///tmp/stackgen/srv/scenarios.mjs:7:5)\n    at file:///tmp/stackgen/srv/scenarios.mjs:18:1\n    at ModuleJob.run (node:internal/modules/esm/module_job:561:25)\n    at async node:internal/modules/esm/loader:647:26\n    at async asyncRunEntryPointWithESMLoader (node:internal/modules/run_main:101:5)",
  method:
    "TypeError: Cannot read properties of null (reading 'total')\n    at Cart.checkout (file:///tmp/stackgen/srv/scenarios.mjs:26:17)\n    at file:///tmp/stackgen/srv/scenarios.mjs:29:38\n    at grab (file:///tmp/stackgen/srv/scenarios.mjs:7:5)\n    at file:///tmp/stackgen/srv/scenarios.mjs:29:1\n    at ModuleJob.run (node:internal/modules/esm/module_job:561:25)\n    at async node:internal/modules/esm/loader:647:26\n    at async asyncRunEntryPointWithESMLoader (node:internal/modules/run_main:101:5)",
  ctor: "TypeError: bad cart\n    at new Cart (file:///tmp/stackgen/srv/scenarios.mjs:23:21)\n    at file:///tmp/stackgen/srv/scenarios.mjs:30:27\n    at grab (file:///tmp/stackgen/srv/scenarios.mjs:7:5)\n    at file:///tmp/stackgen/srv/scenarios.mjs:30:1\n    at ModuleJob.run (node:internal/modules/esm/module_job:561:25)\n    at async node:internal/modules/esm/loader:647:26\n    at async asyncRunEntryPointWithESMLoader (node:internal/modules/run_main:101:5)",
  "native-map":
    "RangeError: in map\n    at mapper (file:///tmp/stackgen/srv/scenarios.mjs:31:60)\n    at Array.map (<anonymous>)\n    at file:///tmp/stackgen/srv/scenarios.mjs:31:30\n    at grab (file:///tmp/stackgen/srv/scenarios.mjs:7:5)\n    at file:///tmp/stackgen/srv/scenarios.mjs:31:1\n    at ModuleJob.run (node:internal/modules/esm/module_job:561:25)\n    at async node:internal/modules/esm/loader:647:26\n    at async asyncRunEntryPointWithESMLoader (node:internal/modules/run_main:101:5)",
  library:
    "Error: from callback\n    at appCallback (file:///tmp/stackgen/srv/scenarios.mjs:32:83)\n    at Object.render (/tmp/stackgen/node_modules/@acme/widget/index.js:3:12)\n    at file:///tmp/stackgen/srv/scenarios.mjs:32:45\n    at grab (file:///tmp/stackgen/srv/scenarios.mjs:7:5)\n    at file:///tmp/stackgen/srv/scenarios.mjs:32:1\n    at ModuleJob.run (node:internal/modules/esm/module_job:561:25)\n    at async node:internal/modules/esm/loader:647:26\n    at async asyncRunEntryPointWithESMLoader (node:internal/modules/run_main:101:5)",
  internal:
    "Error: ENOENT: no such file or directory, open '/nonexistent/statoss.json'\n    at Object.openSync (node:fs:621:18)\n    at Object.readFileSync (node:fs:487:35)\n    at file:///tmp/stackgen/srv/scenarios.mjs:33:27\n    at grab (file:///tmp/stackgen/srv/scenarios.mjs:7:5)\n    at file:///tmp/stackgen/srv/scenarios.mjs:33:1\n    at ModuleJob.run (node:internal/modules/esm/module_job:561:25)\n    at async node:internal/modules/esm/loader:647:26\n    at async asyncRunEntryPointWithESMLoader (node:internal/modules/run_main:101:5)",
  async:
    "Error: async boom\n    at asyncInner (file:///tmp/stackgen/srv/scenarios.mjs:36:9)\n    at async asyncOuter (file:///tmp/stackgen/srv/scenarios.mjs:39:3)\n    at async file:///tmp/stackgen/srv/scenarios.mjs:41:1",
  timer:
    "Error: boom\n    at innerThrow (file:///tmp/stackgen/srv/scenarios.mjs:13:9)\n    at file:///tmp/stackgen/srv/scenarios.mjs:46:25\n    at grab (file:///tmp/stackgen/srv/scenarios.mjs:7:5)\n    at Timeout.onTimer [as _onTimeout] (file:///tmp/stackgen/srv/scenarios.mjs:46:5)\n    at listOnTimeout (node:internal/timers:685:17)\n    at process.processTimers (node:internal/timers:618:7)",
  cjs: "SyntaxError: Expected property name or '}' in JSON at position 1 (line 1 column 2)\n    at JSON.parse (<anonymous>)\n    at loadConfig (/tmp/stackgen/srv/cjs.cjs:2:15)\n    at Object.<anonymous> (/tmp/stackgen/srv/cjs.cjs:6:3)\n    at Module._compile (node:internal/modules/cjs/loader:1929:14)\n    at Object..js (node:internal/modules/cjs/loader:2060:10)\n    at Module.load (node:internal/modules/cjs/loader:1651:32)\n    at Module._load (node:internal/modules/cjs/loader:1443:12)\n    at wrapModuleLoad (node:internal/modules/cjs/loader:261:19)\n    at loadCJSModuleWithModuleLoad (node:internal/modules/esm/translators:372:15)\n    at ModuleWrap.<anonymous> (node:internal/modules/esm/translators:244:9)",
};

// Bun 1.4.2 (JavaScriptCore with V8-style stacks).
export const bun: Record<string, string> = {
  named:
    "Error: boom\n    at innerThrow (/tmp/stackgen/srv/scenarios.mjs:13:13)\n    at outerCall (/tmp/stackgen/srv/scenarios.mjs:16:3)\n    at namedScenario (/tmp/stackgen/srv/scenarios.mjs:19:3)\n    at grab (/tmp/stackgen/srv/scenarios.mjs:7:5)\n    at /tmp/stackgen/srv/scenarios.mjs:18",
  method:
    "TypeError: null is not an object (evaluating 'null.total')\n    at checkout (/tmp/stackgen/srv/scenarios.mjs:26:12)\n    at grab (/tmp/stackgen/srv/scenarios.mjs:7:5)\n    at /tmp/stackgen/srv/scenarios.mjs:29",
  ctor: "TypeError: bad cart\n    at new Cart (/tmp/stackgen/srv/scenarios.mjs:23:25)\n    at <anonymous> (/tmp/stackgen/srv/scenarios.mjs:30:31)\n    at grab (/tmp/stackgen/srv/scenarios.mjs:7:5)\n    at /tmp/stackgen/srv/scenarios.mjs:30",
  "native-map":
    "RangeError: in map\n    at mapper (/tmp/stackgen/srv/scenarios.mjs:31:64)\n    at map (native:1:11)\n    at grab (/tmp/stackgen/srv/scenarios.mjs:7:5)\n    at /tmp/stackgen/srv/scenarios.mjs:31",
  library:
    "Error: from callback\n    at appCallback (/tmp/stackgen/srv/scenarios.mjs:32:87)\n    at grab (/tmp/stackgen/srv/scenarios.mjs:7:5)\n    at /tmp/stackgen/srv/scenarios.mjs:32",
  internal:
    "Error: ENOENT: no such file or directory, open '/nonexistent/statoss.json'\n    at readFileSync (unknown)\n    at grab (/tmp/stackgen/srv/scenarios.mjs:7:5)\n    at /tmp/stackgen/srv/scenarios.mjs:33",
  async:
    "Error: async boom\n    at asyncInner (/tmp/stackgen/srv/scenarios.mjs:36:13)\n    at async asyncOuter (/tmp/stackgen/srv/scenarios.mjs:39:9)",
  timer:
    "Error: boom\n    at innerThrow (/tmp/stackgen/srv/scenarios.mjs:13:13)\n    at grab (/tmp/stackgen/srv/scenarios.mjs:7:5)\n    at onTimer (/tmp/stackgen/srv/scenarios.mjs:46:5)",
  cjs: "SyntaxError: JSON Parse error: Expected '}'\n    at <parse> (:0)\n    at parse (unknown)\n    at loadConfig (/tmp/stackgen/srv/cjs.cjs:2:15)\n    at <anonymous> (/tmp/stackgen/srv/cjs.cjs:6:3)",
};

// Deno 2.9.6 (V8).
export const deno: Record<string, string> = {
  named:
    "Error: boom\n    at innerThrow (file:///tmp/stackgen/srv/scenarios.mjs:13:9)\n    at outerCall (file:///tmp/stackgen/srv/scenarios.mjs:16:3)\n    at namedScenario (file:///tmp/stackgen/srv/scenarios.mjs:19:3)\n    at grab (file:///tmp/stackgen/srv/scenarios.mjs:7:5)\n    at file:///tmp/stackgen/srv/scenarios.mjs:18:1",
  method:
    "TypeError: Cannot read properties of null (reading 'total')\n    at Cart.checkout (file:///tmp/stackgen/srv/scenarios.mjs:26:17)\n    at file:///tmp/stackgen/srv/scenarios.mjs:29:38\n    at grab (file:///tmp/stackgen/srv/scenarios.mjs:7:5)\n    at file:///tmp/stackgen/srv/scenarios.mjs:29:1",
  ctor: "TypeError: bad cart\n    at new Cart (file:///tmp/stackgen/srv/scenarios.mjs:23:21)\n    at file:///tmp/stackgen/srv/scenarios.mjs:30:27\n    at grab (file:///tmp/stackgen/srv/scenarios.mjs:7:5)\n    at file:///tmp/stackgen/srv/scenarios.mjs:30:1",
  "native-map":
    "RangeError: in map\n    at mapper (file:///tmp/stackgen/srv/scenarios.mjs:31:60)\n    at Array.map (<anonymous>)\n    at file:///tmp/stackgen/srv/scenarios.mjs:31:30\n    at grab (file:///tmp/stackgen/srv/scenarios.mjs:7:5)\n    at file:///tmp/stackgen/srv/scenarios.mjs:31:1",
  library:
    "Error: from callback\n    at appCallback (file:///tmp/stackgen/srv/scenarios.mjs:32:83)\n    at Object.render (file:///tmp/stackgen/node_modules/@acme/widget/index.js:3:12)\n    at file:///tmp/stackgen/srv/scenarios.mjs:32:45\n    at grab (file:///tmp/stackgen/srv/scenarios.mjs:7:5)\n    at file:///tmp/stackgen/srv/scenarios.mjs:32:1",
  internal:
    "Error: ENOENT: no such file or directory, open '/nonexistent/statoss.json'\n    at __node_internal_uvException (ext:deno_node/internal/errors.ts:1:3450)\n    at __node_internal_uvException (ext:deno_node/internal/hide_stack_frames.ts:1:238)\n    at denoErrorToNodeError (ext:deno_node/internal/errors.ts:6:751)\n    at Object.readFileSync (ext:deno_node/fs.ts:1:10305)\n    at file:///tmp/stackgen/srv/scenarios.mjs:33:27\n    at grab (file:///tmp/stackgen/srv/scenarios.mjs:7:5)\n    at file:///tmp/stackgen/srv/scenarios.mjs:33:1",
  async:
    "Error: async boom\n    at asyncInner (file:///tmp/stackgen/srv/scenarios.mjs:36:9)\n    at async asyncOuter (file:///tmp/stackgen/srv/scenarios.mjs:39:3)\n    at async file:///tmp/stackgen/srv/scenarios.mjs:41:1",
  timer:
    "Error: boom\n    at innerThrow (file:///tmp/stackgen/srv/scenarios.mjs:13:9)\n    at file:///tmp/stackgen/srv/scenarios.mjs:46:25\n    at grab (file:///tmp/stackgen/srv/scenarios.mjs:7:5)\n    at Timeout.onTimer [as _onTimeout] (file:///tmp/stackgen/srv/scenarios.mjs:46:5)\n    at invokeCallback (ext:deno_node/internal/timers.mjs:4:810)\n    at Object.cb [as _onTimeout] (ext:deno_node/internal/timers.mjs:4:1174)\n    at listOnTimeout (ext:core/02_timers.js:307:17)\n    at Object.processTimers (ext:core/02_timers.js:250:7)\n    at __processTimers (ext:core/01_core.js:448:21)",
  cjs: "SyntaxError: Expected property name or '}' in JSON at position 1 (line 1 column 2)\n    at JSON.parse (<anonymous>)\n    at loadConfig (file:///tmp/stackgen/srv/cjs.cjs:2:15)\n    at Object.<anonymous> (file:///tmp/stackgen/srv/cjs.cjs:6:3)\n    at Module._compile (node:module:5:1422)\n    at Object.loadCjs [as .cjs] (node:module:5:1957)\n    at Module.load (node:module:4:1568)\n    at Module._load (node:module:1:24918)\n    at Module.require (node:module:4:1989)\n    at require (node:module:5:3530)\n    at file:///tmp/stackgen/srv/cjs.cjs:7:9",
};

export const userAgents = {
  chromium:
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/153.0.8010.12 Safari/537.36",
  firefox:
    "Mozilla/5.0 (X11; Linux x86_64; rv:155.0) Gecko/20100101 Firefox/155.0",
  webkit:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.6 Safari/605.1.15",
};
