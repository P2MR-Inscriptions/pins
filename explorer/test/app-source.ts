// SPDX-License-Identifier: Apache-2.0
// The source of the page script: public/app.js and the modules it is split into (public/app-*.js).
import { readdirSync, readFileSync } from "node:fs";

const PUBLIC = new URL("../public/", import.meta.url);

export function appSource(): string {
  const modules = readdirSync(PUBLIC).filter((name) => /^app-[a-z]+\.js$/.test(name)).sort();
  return ["app.js", ...modules].map((name) => readFileSync(new URL(name, PUBLIC), "utf8")).join("\n");
}
