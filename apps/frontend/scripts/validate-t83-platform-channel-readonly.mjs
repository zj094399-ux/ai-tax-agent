import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const component = fs.readFileSync(path.join(root, 'src/components/platform/platform-tenant-configuration-center.tsx'), 'utf8');
const platformApi = fs.readFileSync(path.join(root, 'src/lib/platform-api.ts'), 'utf8');
const backend = fs.readFileSync(path.join(root, '../backend/server/index.js'), 'utf8');

if (component.includes('upsertPlatformEntryMapping') || component.includes('saveMapping')) {
  throw new Error('T83: platform operations must not create or modify customer channel routes');
}
if (!component.includes('渠道状态（只读）')) {
  throw new Error('T83: platform operations must retain a read-only channel health projection');
}
if (platformApi.includes("'/api/platform/entry-mappings/upsert'") || backend.includes('"/api/platform/entry-mappings/upsert"')) {
  throw new Error('T83: platform entry-mapping write API must not remain exposed');
}

console.log('T83 platform channel read-only validation passed.');
