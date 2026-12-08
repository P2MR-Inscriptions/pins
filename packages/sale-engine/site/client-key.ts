// SPDX-License-Identifier: Apache-2.0

/**
 * The key a caller is limited by: an IPv4 address as is, or the /64 of an IPv6
 * address in one normal form (zeros expanded, lowercase, no leading zeros), so every spelling of one /64 is one key.
 * An IPv4-mapped IPv6 address (`::ffff:1.2.3.4`, or its hex form `::ffff:102:304`) and an IPv4-translated one
 * (`::ffff:0:1.2.3.4`) are the IPv4 address, so they never share the `0:0:0:0::/64` bucket with `::1`.
 */
/** The eight 16-bit groups of an IPv6 address (a dotted IPv4 tail becomes two groups), or null if malformed. */
function ipv6Groups(bare: string): number[] | null {
  let text = bare;
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (dotted) {
    const o = dotted.slice(1).map(Number);
    if (o.some((n) => n > 255)) return null;
    text = `${text.slice(0, dotted.index)}${((o[0] << 8) | o[1]).toString(16)}:${((o[2] << 8) | o[3]).toString(16)}`;
  }
  if ((text.match(/::/g) ?? []).length > 1) return null;
  const [left, right] = text.includes("::") ? text.split("::", 2) : [text, null];
  const part = (t: string): number[] | null => {
    if (t === "") return [];
    const out: number[] = [];
    for (const g of t.split(":")) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };
  const l = part(left);
  const r = right === null ? [] : part(right);
  if (l === null || r === null) return null;
  if (right === null) return l.length === 8 ? l : null;
  const fill = 8 - l.length - r.length;
  return fill >= 1 ? [...l, ...Array(fill).fill(0), ...r] : null;
}

const ipv4Of = (hi: number, lo: number): string => `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;

export function clientKey(ip: string): string {
  const bare = ip.trim().split("%")[0].replace(/^\[|\]$/g, "").toLowerCase();
  if (!bare.includes(":")) return bare;
  const g = ipv6Groups(bare);
  if (g === null) return "?::/64";
  const zeros = (n: number): boolean => g.slice(0, n).every((x) => x === 0);
  // IPv4-mapped (::ffff:0:0/96, dotted or hex) and IPv4-translated (::ffff:0:0:0/96): the IPv4 address itself.
  if (zeros(5) && g[5] === 0xffff) return ipv4Of(g[6], g[7]);
  if (zeros(4) && g[4] === 0xffff && g[5] === 0) return ipv4Of(g[6], g[7]);
  const head = g.slice(0, 4).map((x) => x.toString(16));
  return `${head.join(":")}::/64`;
}
