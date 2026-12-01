import { ConfigError } from '../config.js';
import { createElasticPack } from './elastic.js';
import type { Pack, PackFactory } from './types.js';
import { createZabbixPack } from './zabbix.js';

/**
 * Pack registry. To add a new source: write src/packs/<name>.ts exporting a
 * PackFactory, add it here, and list it in the PACKS env var.
 */
const REGISTRY: Record<string, PackFactory> = {
  zabbix: createZabbixPack,
  elastic: createElasticPack,
};

export function availablePacks(): string[] {
  return Object.keys(REGISTRY);
}

export function loadPacks(names: string[]): Pack[] {
  if (names.length === 0) {
    throw new ConfigError(`PACKS is empty. Available packs: ${availablePacks().join(', ')}`);
  }
  const packs: Pack[] = [];
  const toolNames = new Set<string>();
  for (const name of names) {
    const factory = REGISTRY[name];
    if (!factory) {
      throw new ConfigError(`Unknown pack "${name}" in PACKS. Available packs: ${availablePacks().join(', ')}`);
    }
    const pack = factory();
    for (const tool of pack.tools) {
      if (toolNames.has(tool.name)) throw new ConfigError(`Duplicate tool name "${tool.name}" in pack "${name}"`);
      toolNames.add(tool.name);
    }
    packs.push(pack);
  }
  return packs;
}
