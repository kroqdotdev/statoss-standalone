// Real globalThis._sentryDebugIds entries, captured on 8 October 2026.
// sentry-cli 2.58.6 (`sourcemaps inject`) gave two bundles debug ids:
// vendor.min.js and app.min.js, which throws as it loads (`thrown` is that
// error's stack). Browsers loaded a page from http://localhost:5173 with
// /static/js/vendor.min.js and then /static/js/app.min.js?v=3. Node required
// /tmp/dbgid/dist/*.js and imported /tmp/dbgid/esm/*.mjs.

export const VENDOR_ID = "43939351-3a33-5433-875c-b4adeb36a638";
export const APP_ID = "2aa8acfc-aacb-5133-b0ea-8d1f5542758e";

export interface Capture {
  ids: Record<string, string>;
  thrown: string;
}

// Chromium 153.0.8010.12 (V8), via Playwright.
export const chromium: Capture = {
  ids: {
    "Error\n    at http://localhost:5173/static/js/vendor.min.js:2:169\n    at http://localhost:5173/static/js/vendor.min.js:2:304":
      VENDOR_ID,
    "Error\n    at http://localhost:5173/static/js/app.min.js?v=3:2:169\n    at http://localhost:5173/static/js/app.min.js?v=3:2:304":
      APP_ID,
  },
  thrown:
    "TypeError: Cannot read properties of undefined (reading 'missing')\n    at n (http://localhost:5173/static/js/app.min.js?v=3:3:44)\n    at t (http://localhost:5173/static/js/app.min.js?v=3:3:76)\n    at http://localhost:5173/static/js/app.min.js?v=3:3:89\n    at http://localhost:5173/static/js/app.min.js?v=3:3:95",
};

// Firefox 155.0 (SpiderMonkey), via Playwright.
export const firefox: Capture = {
  ids: {
    "@http://localhost:5173/static/js/vendor.min.js:2:169\n@http://localhost:5173/static/js/vendor.min.js:2:304\n":
      VENDOR_ID,
    "@http://localhost:5173/static/js/app.min.js?v=3:2:169\n@http://localhost:5173/static/js/app.min.js?v=3:2:304\n":
      APP_ID,
  },
  thrown:
    "n@http://localhost:5173/static/js/app.min.js?v=3:3:21\nt@http://localhost:5173/static/js/app.min.js?v=3:3:76\n@http://localhost:5173/static/js/app.min.js?v=3:3:89\n@http://localhost:5173/static/js/app.min.js?v=3:3:95\n",
};

// WebKit 26.6 (JavaScriptCore, as in Safari), via Playwright.
export const webkit: Capture = {
  ids: {
    "@http://localhost:5173/static/js/vendor.min.js:2:169\nglobal code@http://localhost:5173/static/js/vendor.min.js:2:304":
      VENDOR_ID,
    "@http://localhost:5173/static/js/app.min.js:2:169\nglobal code@http://localhost:5173/static/js/app.min.js:2:304":
      APP_ID,
  },
  thrown:
    "n@http://localhost:5173/static/js/app.min.js:3:44\nt@http://localhost:5173/static/js/app.min.js:3:77\n@http://localhost:5173/static/js/app.min.js:3:90\nglobal code@http://localhost:5173/static/js/app.min.js:3:95",
};

// Node 24.21.0 (V8), required as CommonJS.
export const nodeCjs: Capture = {
  ids: {
    "Error\n    at /tmp/dbgid/dist/vendor.min.js:2:169\n    at Object.<anonymous> (/tmp/dbgid/dist/vendor.min.js:2:304)\n    at Module._compile (node:internal/modules/cjs/loader:1929:14)\n    at Object..js (node:internal/modules/cjs/loader:2060:10)\n    at Module.load (node:internal/modules/cjs/loader:1651:32)\n    at Module._load (node:internal/modules/cjs/loader:1443:12)\n    at wrapModuleLoad (node:internal/modules/cjs/loader:261:19)\n    at Module.require (node:internal/modules/cjs/loader:1674:12)\n    at require (node:internal/modules/helpers:157:16)\n    at file:///tmp/dbgid/capture-node.mjs:7:1":
      VENDOR_ID,
    "Error\n    at /tmp/dbgid/dist/app.min.js:2:169\n    at Object.<anonymous> (/tmp/dbgid/dist/app.min.js:2:304)\n    at Module._compile (node:internal/modules/cjs/loader:1929:14)\n    at Object..js (node:internal/modules/cjs/loader:2060:10)\n    at Module.load (node:internal/modules/cjs/loader:1651:32)\n    at Module._load (node:internal/modules/cjs/loader:1443:12)\n    at wrapModuleLoad (node:internal/modules/cjs/loader:261:19)\n    at Module.require (node:internal/modules/cjs/loader:1674:12)\n    at require (node:internal/modules/helpers:157:16)\n    at file:///tmp/dbgid/capture-node.mjs:9:3":
      APP_ID,
  },
  thrown:
    "TypeError: Cannot read properties of undefined (reading 'missing')\n    at n (/tmp/dbgid/dist/app.min.js:3:44)\n    at t (/tmp/dbgid/dist/app.min.js:3:76)\n    at /tmp/dbgid/dist/app.min.js:3:89\n    at Object.<anonymous> (/tmp/dbgid/dist/app.min.js:3:95)\n    at Module._compile (node:internal/modules/cjs/loader:1929:14)\n    at Object..js (node:internal/modules/cjs/loader:2060:10)\n    at Module.load (node:internal/modules/cjs/loader:1651:32)\n    at Module._load (node:internal/modules/cjs/loader:1443:12)\n    at wrapModuleLoad (node:internal/modules/cjs/loader:261:19)\n    at Module.require (node:internal/modules/cjs/loader:1674:12)",
};

// Node 24.21.0 (V8), imported as ES modules.
export const nodeEsm: Capture = {
  ids: {
    "Error\n    at file:///tmp/dbgid/esm/vendor.min.mjs:2:169\n    at file:///tmp/dbgid/esm/vendor.min.mjs:2:304\n    at ModuleJob.run (node:internal/modules/esm/module_job:561:25)\n    at async node:internal/modules/esm/loader:647:26\n    at async file:///tmp/dbgid/capture-node.mjs:17:1":
      VENDOR_ID,
    "Error\n    at file:///tmp/dbgid/esm/app.min.mjs:2:169\n    at file:///tmp/dbgid/esm/app.min.mjs:2:304\n    at ModuleJob.run (node:internal/modules/esm/module_job:561:25)\n    at async node:internal/modules/esm/loader:647:26\n    at async file:///tmp/dbgid/capture-node.mjs:19:3":
      APP_ID,
  },
  thrown:
    "TypeError: Cannot read properties of undefined (reading 'missing')\n    at n (file:///tmp/dbgid/esm/app.min.mjs:3:44)\n    at t (file:///tmp/dbgid/esm/app.min.mjs:3:76)\n    at file:///tmp/dbgid/esm/app.min.mjs:3:89\n    at file:///tmp/dbgid/esm/app.min.mjs:3:95\n    at ModuleJob.run (node:internal/modules/esm/module_job:561:25)\n    at async node:internal/modules/esm/loader:647:26\n    at async file:///tmp/dbgid/capture-node.mjs:19:3",
};
