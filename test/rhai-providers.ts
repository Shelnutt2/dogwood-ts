/**
 * Runs a corpus case's providers, which the corpus ships as Rhai scripts,
 * through the package's public provider interface. Test harness only.
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, normalize, sep } from 'node:path';
import type { ProviderData, ProviderImplementation } from '../src/index.ts';
import { Dec, RhaiError, RhaiScript, RhaiUnsupported, type RhaiValue } from './rhai.ts';

export interface CorpusProviders {
  implementations: Record<string, ProviderImplementation>;
  /**
   * Everything that could not be run faithfully: a script outside the
   * interpreter's subset, or a value the TypeScript boundary cannot carry.
   * A case with an entry here has not been checked, whatever its verdicts.
   */
  unsupported: string[];
  /**
   * Script errors: a script failing as it would under the reference, which
   * denies the request. Kept so that a harness can show them: a deny that
   * comes from an error the reference would not have had must not pass unseen.
   */
  scriptErrors: string[];
  /** How many script calls ran to a value. */
  calls: number;
}

function toRhai(x: ProviderData): RhaiValue {
  if (x === null || typeof x === 'boolean' || typeof x === 'string' || typeof x === 'bigint') return x;
  if (typeof x === 'number') return BigInt(x);
  if (Array.isArray(x)) return x.map(toRhai);
  const o = x as { readonly [key: string]: ProviderData };
  // A Cedar decimal has one to four fractional digits; the script sees it at the shortest such scale.
  if (Object.keys(o).length === 2 && o['k'] === 'decimal' && typeof o['v'] === 'bigint') {
    let m = o['v'], scale = 4;
    while (scale > 1 && m % 10n === 0n) { m /= 10n; scale--; }
    return new Dec(m, scale);
  }
  return new Map(Object.keys(o).map((k) => [k, toRhai(o[k]!)]));
}

function fromRhai(v: RhaiValue): ProviderData {
  if (v === null || typeof v === 'boolean' || typeof v === 'string' || typeof v === 'bigint') return v;
  if (v instanceof Dec) {
    // The reference carries a script's decimal as its text, and Cedar reads only one to four
    // fractional digits; any other scale has no counterpart on this side of the boundary.
    if (v.scale < 1 || v.scale > 4) throw new RhaiUnsupported(`a decimal with ${v.scale} fractional digit(s) cannot cross the TypeScript provider boundary`);
    return { k: 'decimal', v: v.m * 10n ** BigInt(4 - v.scale) };
  }
  if (Array.isArray(v)) return v.map(fromRhai);
  const out = Object.create(null) as Record<string, ProviderData>;
  for (const [k, x] of v) out[k] = fromRhai(x);
  return out;
}

/**
 * Implementations for the providers a `providers.json` declares, from the
 * Rhai script each names (inline, or a file beside it in `dir`).
 *
 * With `stubs`, every declared provider and method gets a placeholder
 * instead: for cases that must be rejected at load, where nothing runs and
 * a missing implementation must not be what rejects them.
 */
export function corpusProviders(dir: string, json: string, stubs = false): CorpusProviders {
  const out: CorpusProviders = { implementations: Object.create(null) as Record<string, ProviderImplementation>, unsupported: [], scriptErrors: [], calls: 0 };
  let doc: unknown;
  try { doc = JSON.parse(json); } catch { return out; } // The engine reports a file that does not parse.
  const available = (doc as { availableProviders?: unknown } | null)?.availableProviders;
  if (typeof available !== 'object' || available === null) return out;
  for (const [name, decl] of Object.entries(available as Record<string, unknown>)) {
    const d = (typeof decl === 'object' && decl !== null ? decl : {}) as { availableMethods?: unknown; implementation?: { kind?: unknown; script?: unknown; scriptFile?: unknown } };
    const methods = typeof d.availableMethods === 'object' && d.availableMethods !== null ? Object.keys(d.availableMethods) : [];
    const never = (why: string) => (): never => { throw new Error(why); };
    const all = (f: (method?: string) => ProviderImplementation['evaluate']): ProviderImplementation =>
      ({ evaluate: f(), methods: Object.fromEntries(methods.map((m) => [m, (input: ProviderData, args: readonly ProviderData[], info) => f(m)([input, ...args], info)])) });
    if (stubs) { out.implementations[name] = all(() => never('a stub: this case must not get as far as running a provider')); continue; }

    const impl = d.implementation;
    let source: string | undefined;
    if (typeof impl?.script === 'string') source = impl.script;
    else if (typeof impl?.scriptFile === 'string') {
      // A script is read from the case's own directory and nowhere else.
      const file = normalize(impl.scriptFile);
      if (isAbsolute(file) || file.split(sep).includes('..')) { out.unsupported.push(`${name}: scriptFile \`${impl.scriptFile}\` is outside the case directory`); continue; }
      if (existsSync(join(dir, file))) {
        const real = realpathSync(join(dir, file));
        if (!real.startsWith(realpathSync(dir) + sep)) { out.unsupported.push(`${name}: scriptFile \`${impl.scriptFile}\` is outside the case directory`); continue; }
        source = readFileSync(real, 'utf8');
      }
    }
    if (source === undefined) {
      // Declared without a script: the reference fails each call of it, which denies.
      out.implementations[name] = all(() => never(`provider \`${name}\` has no \`implementation\`; cannot evaluate it at authorize time`));
      continue;
    }
    let script: RhaiScript;
    try { script = new RhaiScript(source); } catch (e) {
      if (!(e instanceof RhaiUnsupported)) throw e;
      out.unsupported.push(`${name}: ${e.message}`);
      out.implementations[name] = all(() => never(e.message));
      continue;
    }
    out.implementations[name] = all((method) => (args) => {
      try {
        const value = fromRhai(script.call(method ?? 'evaluate', args.map(toRhai)));
        out.calls++;
        return value;
      } catch (e) {
        const at = `${name}${method ? `.${method}` : ''}: ${(e as Error).message}`;
        if (e instanceof RhaiUnsupported) out.unsupported.push(at);
        else if (e instanceof RhaiError) out.scriptErrors.push(at);
        throw e;
      }
    });
  }
  return out;
}
